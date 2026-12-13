import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import type { StarInstallerFs } from "./star-runtime-installer";

type PackageReader = Pick<StarInstallerFs, "lstat" | "readFile">;
const localFiles: PackageReader = { lstat, readFile };

interface SchemaVersions {
  state: number;
  agent: number;
}

interface OpenClawHost {
  version: string;
  schemas?: SchemaVersions;
}

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function isVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

// Follow the launcher's entry resolution, including flat releases. The npm
// wrapper's own version is unrelated to the OpenClaw code that will run.
export async function readOpenClawHost(
  release: string, io: PackageReader = localFiles,
): Promise<OpenClawHost | null> {
  for (const root of [join(release, "openclaw", "node_modules", "openclaw"), join(release, "openclaw")]) {
    if (!await regularFile(join(root, "openclaw.mjs"), io)) continue;
    const pkgPath = join(root, "package.json");
    if (!await regularFile(pkgPath, io)) throw new Error("Invalid bundled OpenClaw package");
    const pkg = JSON.parse(await io.readFile(pkgPath, "utf8"));
    if (pkg?.name !== "openclaw" || typeof pkg.version !== "string" || !pkg.version) {
      throw new Error("Invalid bundled OpenClaw package");
    }
    const schemas = pkg.openclaw?.schemaVersions;
    if (schemas === undefined) return { version: pkg.version };
    if (!isVersion(schemas?.state) || !isVersion(schemas?.agent)) {
      throw new Error("Invalid OpenClaw database schema versions");
    }
    return { version: pkg.version, schemas: { state: schemas.state, agent: schemas.agent } };
  }
  return null;
}

async function regularFile(path: string, io: PackageReader = localFiles): Promise<boolean> {
  const info = await io.lstat(path).catch((error: unknown) => {
    if (missing(error)) return null;
    throw error;
  });
  if (!info) return false;
  if (!info.isFile()) throw new Error("Expected a regular file in the managed OpenClaw installation");
  return true;
}

async function directoryExists(path: string): Promise<boolean> {
  try {
    if (!(await lstat(path)).isDirectory()) throw new Error("Expected a managed OpenClaw directory");
    return true;
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}

interface Store {
  path: string;
  family: keyof SchemaVersions;
  version: number;
}

async function inspectStores(root: string, registryRoot = root) {
  const stores: Store[] = [];
  const agentPaths = new Map<string, string>();
  const caseInsensitive = process.platform === "win32" || process.platform === "darwin";
  const agentKey = (path: string) => (caseInsensitive ? path.toLowerCase() : path);
  let hasExternalAgentStores = false;
  async function inspect(path: string, family: Store["family"]) {
    const file = join(root, path);
    if (!await regularFile(file)) return;
    // SQLite can access sidecars when opening the database.
    await regularFile(file + "-wal");
    await regularFile(file + "-shm");
    await regularFile(file + "-journal");
    // A header-only read can miss a migration committed in the WAL.
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const version = db.prepare("PRAGMA user_version").get()?.user_version;
      if (!isVersion(version)) throw new Error("Unrecognized OpenClaw database schema");
      if (family === "state" && db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'agent_databases'").get()) {
        for (const row of db.prepare("SELECT path FROM agent_databases").all()) {
          if (typeof row.path !== "string") throw new Error("Invalid OpenClaw agent database path");
          const local = relative(registryRoot, resolve(registryRoot, row.path));
          // External stores belong to their own backup owner. Never follow an
          // arbitrary path from a registry into a different user's profile.
          if (isAbsolute(local) || local === ".." || local.startsWith(".." + sep)) {
            hasExternalAgentStores = true;
          } else if (local.split(sep).at(-1) === "openclaw-agent.sqlite") {
            const key = agentKey(local);
            if (!agentPaths.has(key)) agentPaths.set(key, local);
          }
        }
      }
      stores.push({ path, family, version });
    } finally {
      db.close();
    }
  }
  if (!await directoryExists(root)) return { stores, hasExternalAgentStores };
  if (await directoryExists(join(root, "state"))) await inspect(join("state", "openclaw.sqlite"), "state");
  const agents = join(root, "agents");
  if (await directoryExists(agents)) {
    for (const entry of await readdir(agents, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) throw new Error("Refusing to follow an OpenClaw agent symlink");
      if (entry.isDirectory()) {
        const path = join("agents", entry.name, "agent", "openclaw-agent.sqlite");
        // Prefer the on-disk directory casing when a registry entry differs only by case.
        agentPaths.set(agentKey(path), path);
      }
    }
  }
  inspectAgent: for (const path of agentPaths.values()) {
    let dir = root;
    for (const component of path.split(sep).slice(0, -1)) {
      dir = join(dir, component);
      if (!await directoryExists(dir)) continue inspectAgent;
    }
    await inspect(path, "agent");
  }
  return { stores, hasExternalAgentStores };
}

export async function assertOpenClawRollbackSafe(
  dataDir: string, currentRelease: string, previousRelease: string, io: PackageReader = localFiles,
): Promise<void> {
  const [current, previous] = await Promise.all([readOpenClawHost(currentRelease, io), readOpenClawHost(previousRelease, io)]);
  if (!current?.schemas && !previous?.schemas) return;
  const { stores, hasExternalAgentStores } = await inspectStoresWithRetry(join(dataDir, "openclaw"));
  if (hasExternalAgentStores && current?.schemas &&
      (!previous?.schemas || previous.schemas.agent < current.schemas.agent)) {
    throw new Error("Verify external OpenClaw agent databases separately before rolling back to the previous Star runtime.");
  }
  if (stores.some(({ family, version }) => !previous?.schemas || version > previous.schemas[family])) {
    throw new Error("The previous Star runtime cannot read the upgraded OpenClaw databases. Keep the current runtime and use a matching pre-upgrade backup for recovery.");
  }
}

async function digest(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

function isTransientWindowsRead(error: unknown): boolean {
  if (process.platform !== "win32" || !(error instanceof Error) ||
      !("code" in error) || error.code !== "ERR_SQLITE_ERROR" || !("errcode" in error)) return false;
  return error.errcode === 266 /* SQLITE_IOERR_READ */ || error.errcode === 14 /* SQLITE_CANTOPEN */;
}

// A closing Windows handle can briefly block the database or WAL. Only repeat
// read-only inspection. Never omit a store or retry the migration itself.
async function inspectStoresWithRetry(root: string, registryRoot = root) {
  const pauses = [200, 800];
  for (let attempt = 0; ; attempt++) {
    try {
      return await inspectStores(root, registryRoot);
    } catch (error) {
      const pause = pauses[attempt];
      if (pause === undefined || !isTransientWindowsRead(error)) throw error;
      await delay(pause);
    }
  }
}

// Called after the old gateway stops and before any managed configuration
// writes. Preserve native seals and WAL bytes alongside their databases.
// Restoring an older snapshot automatically could discard newer messages.
export async function prepareOpenClawUpgrade(dataDir: string, release: string): Promise<string | null> {
  const host = await readOpenClawHost(release);
  if (!host?.schemas) return null;
  const schemas = host.schemas;
  const root = join(dataDir, "openclaw");
  const { stores } = await inspectStoresWithRetry(root);
  if (stores.some(({ family, version }) => version > schemas[family])) {
    throw new Error("The installed Star runtime is too old to read the OpenClaw databases.");
  }
  if (stores.length && !stores.some(({ family, version }) => version < schemas[family])) return null;

  const paths = ["openclaw.json", "openclaw.json.last-good", "config-journal-fingerprint.key", "gateway-token"];
  if (await directoryExists(join(root, "client"))) {
    paths.push(join("client", "credentials.sqlite"), join("client", "credentials.sqlite-wal"));
  }
  // OpenClaw can migrate an existing configuration before it creates its first database.
  if (!stores.length && !(await Promise.all(paths.map(path => regularFile(join(root, path))))).some(Boolean)) return null;

  const backups = join(dataDir, "openclaw-backups");
  await mkdir(backups, { recursive: true, mode: 0o700 });
  await directoryExists(backups);
  const stage = await mkdtemp(join(backups, ".preparing-"));
  try {
    for (const store of stores) {
      paths.push(store.path, store.path + "-wal", store.path + ".seal");
    }
    const files: Record<string, string> = {};
    for (const path of paths) {
      const from = join(root, path);
      if (!await regularFile(from)) continue;
      const to = join(stage, path);
      await mkdir(dirname(to), { recursive: true, mode: 0o700 });
      await copyFile(from, to, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
      await chmod(to, 0o600);
      files[path] = await digest(to);
    }
    const { stores: verified } = await inspectStoresWithRetry(stage, root);
    if (stores.length !== verified.length || stores.some(store =>
      !verified.some(copy => copy.path === store.path && copy.version === store.version))) {
      throw new Error("The OpenClaw database backup could not be verified.");
    }
    // Check the source again after any wait for read access to the copy.
    for (const path of paths) {
      const from = join(root, path);
      if ((await regularFile(from) ? await digest(from) : undefined) !== files[path]) {
        throw new Error("OpenClaw state changed during backup. Stop the gateway before upgrading.");
      }
    }
    await writeFile(join(stage, "manifest.json"), JSON.stringify({ target: host, stores, files }, null, 2), { mode: 0o600 });
    const destination = join(backups, "before-" + Date.now() + "-" + stage.slice(-6));
    await rename(stage, destination);
    return destination;
  } catch (error) {
    await rm(stage, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}
