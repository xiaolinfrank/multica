// @vitest-environment node
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";

import { prepareOpenClawUpgrade, readOpenClawHost } from "./star-openclaw-state";
import { canRollbackStarRuntime, readStarRuntimeCurrent, rollbackStarRuntime } from "./star-runtime-installer";

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function put(path: string, value = "") {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, value);
}

async function host(root: string, version: string, openclawVersion: string, state: number, agent: number) {
  const dir = join(root, "releases", version);
  const entry = { node: "node/bin/node", gateway: "bin/gateway.mjs", workbench: "bin/workbench.mjs" };
  await put(join(dir, "runtime-manifest.json"), JSON.stringify({ schemaVersion: 1, version, openclawVersion, entry }));
  for (const path of Object.values(entry)) await put(join(dir, path));
  await put(join(dir, "openclaw/package.json"), JSON.stringify({ version: "1.0.0" }));
  const pkg = join(dir, "openclaw/node_modules/openclaw");
  await put(join(pkg, "openclaw.mjs"));
  await put(join(pkg, "package.json"), JSON.stringify({
    name: "openclaw", version: openclawVersion, openclaw: { schemaVersions: { state, agent } },
  }));
  return dir;
}

async function fixture(previousState = 22, previousAgent = 27) {
  const root = await mkdtemp(join(tmpdir(), "star-upgrade-"));
  roots.push(root);
  const dataDir = join(root, "profile");
  const state = join(dataDir, "openclaw");
  const runtime = join(root, "custom-runtime");
  const previous = await host(runtime, "1.0.0", "2026.11.1", previousState, previousAgent);
  const current = await host(runtime, "1.1.0", "2026.12.10", 42, 47);
  await put(join(runtime, "current.json"), JSON.stringify({
    schemaVersion: 1, version: "1.1.0", runtimeDir: current, previousVersion: "1.0.0", previousRuntimeDir: previous,
    sha256: "b".repeat(64), previousSha256: "a".repeat(64), installedAt: new Date().toISOString(),
  }));
  return { state, runtime, current, previous, dataDir };
}

async function database(path: string, version: number) {
  await mkdir(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA user_version = ${version}; CREATE TABLE IF NOT EXISTS messages (body TEXT);`);
  } finally {
    db.close();
  }
}

describe("managed OpenClaw upgrades", () => {
  it.each([266, 14])("reopens a Windows store after a transient read error (%i)", async (errcode) => {
    const { state, dataDir, current } = await fixture();
    const file = join(state, "state/openclaw.sqlite");
    await database(file, 22);
    const original = await readFile(file);
    vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
    const read = vi.spyOn(DatabaseSync.prototype, "prepare");
    const fail = () => { throw Object.assign(new Error("Read failed"), { code: "ERR_SQLITE_ERROR", errcode }); };
    read.mockImplementationOnce(fail).mockImplementationOnce(fail);
    const backup = await prepareOpenClawUpgrade(dataDir, current);
    expect(backup).toBeTruthy();
    expect(await readFile(file)).toEqual(original);
    expect(await readFile(join(backup!, "state/openclaw.sqlite"))).toEqual(original);
    expect(await readdir(join(dataDir, "openclaw-backups"))).toHaveLength(1);
  });

  it.each([
    { platform: "win32", errcode: 266, attempts: 3 },
    { platform: "win32", errcode: 11, attempts: 1 },
    { platform: "darwin", errcode: 266, attempts: 1 },
  ])("keeps an unreadable store blocked on $platform ($errcode)", async ({ platform, errcode, attempts }) => {
    const { state, dataDir, current } = await fixture();
    const file = join(state, "state/openclaw.sqlite");
    await database(file, 22);
    const original = await readFile(file);
    vi.stubGlobal("process", Object.create(process, { platform: { value: platform } }));
    const failure = Object.assign(new Error("Read failed"), { code: "ERR_SQLITE_ERROR", errcode });
    const read = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(() => { throw failure; });
    await expect(prepareOpenClawUpgrade(dataDir, current)).rejects.toBe(failure);
    expect(read).toHaveBeenCalledTimes(attempts);
    expect(await readFile(file)).toEqual(original);
    expect(await readdir(dataDir)).toEqual(["openclaw"]);
  });

  it("rejects a source change during a retried Windows backup verification", async () => {
    const { state, dataDir, current } = await fixture();
    const config = join(state, "openclaw.json");
    await database(join(state, "state/openclaw.sqlite"), 22);
    await put(config, "{}");
    vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
    let checks = 0;
    const prepare = DatabaseSync.prototype.prepare;
    vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql) {
      if (sql === "PRAGMA user_version" && ++checks === 2) {
        writeFileSync(config, '{"changed":true}');
        throw Object.assign(new Error("Read failed"), { code: "ERR_SQLITE_ERROR", errcode: 266 });
      }
      return prepare.call(this, sql);
    });
    await expect(prepareOpenClawUpgrade(dataDir, current)).rejects.toThrow("state changed");
    expect(checks).toBe(3);
    expect(await readdir(join(dataDir, "openclaw-backups"))).toEqual([]);
    expect(await readFile(config, "utf8")).toBe('{"changed":true}');
  });

  it.each([266, 14])("retries transient Windows read errors during rollback inspection (%i)", async (errcode) => {
    const { runtime, previous, state, dataDir } = await fixture();
    await database(join(state, "state/openclaw.sqlite"), 22);
    vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
    const fail = () => { throw Object.assign(new Error("Read failed"), { code: "ERR_SQLITE_ERROR", errcode }); };
    vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementationOnce(fail).mockImplementationOnce(fail);
    expect(await rollbackStarRuntime(runtime, { dataDir })).toMatchObject({ ok: true, pointer: { runtimeDir: previous } });
  });

  it("reads the nested host, skips fresh installs and does not snapshot unchanged stores", async () => {
    const { current, state, dataDir } = await fixture();
    expect(await readOpenClawHost(current)).toEqual({ version: "2026.12.10", schemas: { state: 42, agent: 47 } });
    expect(await prepareOpenClawUpgrade(dataDir, current)).toBeNull();
    await database(join(state, "state/openclaw.sqlite"), 42);
    await database(join(state, "agents/main/agent/openclaw-agent.sqlite"), 47);
    expect(await prepareOpenClawUpgrade(dataDir, current)).toBeNull();
    expect(await readdir(dataDir)).toEqual(["openclaw"]);
  });

  it.each(["openclaw.json", "client/credentials.sqlite"])("backs up an existing %s before the first database appears", async (name) => {
    const { current, state, dataDir } = await fixture();
    const source = join(state, name);
    if (name.endsWith(".sqlite")) await database(source, 1);
    else await put(source, JSON.stringify({ skills: { workshop: { autonomous: { mode: "off" } } } }));
    const original = await readFile(source);
    const dir = await prepareOpenClawUpgrade(dataDir, current);
    if (!dir) throw Error("Missing profile backup");
    const receipt = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
    expect(receipt.stores).toEqual([]);
    expect(receipt.files[join(...name.split("/"))]).toBe(createHash("sha256").update(original).digest("hex"));
    expect(await readFile(join(dir, name))).toEqual(original);
    expect(await readFile(source)).toEqual(original);
  });

  it("preserves the old config, seals, multiple agents and uncheckpointed messages before migration", async () => {
    const { current, state, dataDir } = await fixture();
    const main = "agents/main/agent/openclaw-agent.sqlite";
    const second = "agents/research/agent/openclaw-agent.sqlite";
    await database(join(state, "state/openclaw.sqlite"), 22);
    await database(join(state, main), 27);
    await database(join(state, second), 27);
    await put(join(state, "openclaw.json"), '{"ui":{"prefs":{"custom":true}}}');
    await put(join(state, main + ".seal"), "native seal");
    const live = new DatabaseSync(join(state, main));
    try {
      live.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; INSERT INTO messages VALUES ('before upgrade');");
      const dir = await prepareOpenClawUpgrade(dataDir, current);
      if (!dir) throw Error("Missing migration backup");
      const receipt = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
      expect(receipt.stores).toHaveLength(3);
      for (const path of ["openclaw.json", "state/openclaw.sqlite", main, main + ".seal", main + "-wal", second]) {
        const bytes = await readFile(join(dir, path));
        expect(createHash("sha256").update(bytes).digest("hex")).toBe(receipt.files[path]);
        if (process.platform !== "win32") expect((await lstat(join(dir, path))).mode & 0o077).toBe(0);
      }
      live.exec("INSERT INTO messages VALUES ('after upgrade');");
      const copy = new DatabaseSync(join(dir, main), { readOnly: true });
      try {
        expect(copy.prepare("SELECT body FROM messages").all()).toEqual([{ body: "before upgrade" }]);
      } finally {
        copy.close();
      }
      expect(live.prepare("SELECT count(*) AS n FROM messages").get()?.n).toBe(2);
    } finally {
      live.close();
    }
  });

  it("includes registered custom agent directories and leaves paths outside this profile alone", async () => {
    const { current, dataDir, state } = await fixture();
    const shared = join(state, "state/openclaw.sqlite");
    const agent = join("custom", "agent-data", "openclaw-agent.sqlite");
    await database(shared, 22);
    await database(join(state, agent), 27);
    await put(join(dataDir, "foreign", "openclaw-agent.sqlite"), "not a managed database");
    const registry = new DatabaseSync(shared);
    try {
      registry.exec("CREATE TABLE agent_databases (path TEXT)");
      const register = registry.prepare("INSERT INTO agent_databases VALUES (?)");
      register.run(join(state, agent));
      register.run(join(dataDir, "foreign", "openclaw-agent.sqlite"));
    } finally {
      registry.close();
    }
    const dir = await prepareOpenClawUpgrade(dataDir, current);
    if (!dir) throw Error("Missing backup");
    expect(await readFile(join(dir, agent))).toEqual(await readFile(join(state, agent)));
    expect(JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")).stores).toHaveLength(2);
  });

  it("deduplicates registered agent paths that differ only by case on case-insensitive filesystems", async () => {
    const { current, dataDir, state } = await fixture();
    const shared = join(state, "state/openclaw.sqlite");
    const canonical = join("agents", "main", "agent", "openclaw-agent.sqlite");
    await database(shared, 22);
    await database(join(state, canonical), 27);
    const registry = new DatabaseSync(shared);
    try {
      registry.exec("CREATE TABLE agent_databases (path TEXT)");
      registry.prepare("INSERT INTO agent_databases VALUES (?)").run(
        join(state, "Agents", "Main", "agent", "openclaw-agent.sqlite"),
      );
    } finally {
      registry.close();
    }
    const dir = await prepareOpenClawUpgrade(dataDir, current);
    if (!dir) throw Error("Missing backup");
    const receipt = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
    expect(receipt.stores).toHaveLength(2);
    expect(receipt.stores.map((store: { path: string }) => store.path)).toContain(canonical);
    expect(await readFile(join(dir, canonical))).toEqual(await readFile(join(state, canonical)));
  });

  it("refuses a symlinked bundled OpenClaw package.json", async () => {
    const { current } = await fixture();
    const pkgDir = join(current, "openclaw", "node_modules", "openclaw");
    const realPkg = join(current, "real-package.json");
    await put(realPkg, await readFile(join(pkgDir, "package.json"), "utf8"));
    await rm(join(pkgDir, "package.json"));
    await symlink(realPkg, join(pkgDir, "package.json"));
    await expect(readOpenClawHost(current)).rejects.toThrow("regular file");
  });

  it.each(["state/openclaw.sqlite", "agents/another/agent/openclaw-agent.sqlite"])(
    "rechecks %s at rollback, protects newer writes and leaves the pointer unchanged", async (relative) => {
      const { runtime, current, previous, dataDir, state } = await fixture();
      await database(join(state, relative), 22);
      expect(await canRollbackStarRuntime(runtime, { dataDir })).toBe(true);
      await database(join(state, relative), 42);
      expect(await canRollbackStarRuntime(runtime, { dataDir })).toBe(false);
      expect(await rollbackStarRuntime(runtime, { dataDir })).toMatchObject({ ok: false, error: expect.stringContaining("cannot read") });
      expect((await readStarRuntimeCurrent(runtime))?.runtimeDir).toBe(current);
      await expect(prepareOpenClawUpgrade(dataDir, previous)).rejects.toThrow("too old");
    },
  );

  it("can switch back before migration starts and forward again", async () => {
    const { runtime, current, previous, dataDir, state } = await fixture();
    await database(join(state, "state/openclaw.sqlite"), 22);
    expect(await rollbackStarRuntime(runtime, { dataDir })).toMatchObject({ ok: true, pointer: { runtimeDir: previous } });
    expect(await rollbackStarRuntime(runtime, { dataDir })).toMatchObject({ ok: true, pointer: { runtimeDir: current } });
  });

  it.each([
    { path: "state/openclaw.sqlite", previousState: 42, previousAgent: 47, supported: 42 },
    { path: "agents/another/agent/openclaw-agent.sqlite", previousState: 42, previousAgent: 47, supported: 47 },
    { path: "state/openclaw.sqlite", previousState: 43, previousAgent: 48, supported: 43 },
  ])("checks the live schema of $path against $supported, including WAL commits", async ({
    path, previousState, previousAgent, supported,
  }) => {
    const { runtime, previous, state, dataDir } = await fixture(previousState, previousAgent);
    const file = join(state, path);
    await database(file, supported);
    const live = new DatabaseSync(file);
    try {
      live.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;");
      expect(await canRollbackStarRuntime(runtime, { dataDir })).toBe(true);
      const pointer = join(runtime, "current.json");
      const before = await readFile(pointer, "utf8");
      live.exec(`PRAGMA user_version = ${supported + 1}`);
      expect((await readFile(file)).readUInt32BE(60)).toBe(supported);
      expect(await canRollbackStarRuntime(runtime, { dataDir })).toBe(false);
      expect(await rollbackStarRuntime(runtime, { dataDir })).toMatchObject({ ok: false, error: expect.stringContaining("cannot read") });
      expect(await readFile(pointer, "utf8")).toBe(before);
      live.exec(`PRAGMA user_version = ${supported}`);
      expect(await rollbackStarRuntime(runtime, { dataDir })).toMatchObject({ ok: true, pointer: { runtimeDir: previous } });
    } finally {
      live.close();
    }
  });

  it("allows a legacy host with no stores and refuses it once a known store exists", async () => {
    const { runtime, previous, state, dataDir } = await fixture();
    await put(join(previous, "openclaw/node_modules/openclaw/package.json"), JSON.stringify({ name: "openclaw", version: "1.0.0" }));
    expect(await canRollbackStarRuntime(runtime, { dataDir })).toBe(true);
    await database(join(state, "state/openclaw.sqlite"), 42);
    expect(await canRollbackStarRuntime(runtime, { dataDir })).toBe(false);
    expect(await rollbackStarRuntime(runtime, { dataDir })).toMatchObject({ ok: false, error: expect.stringContaining("cannot read") });
  });

  it("requires separate verification of external registrations before lowering agent schema support", async () => {
    const { runtime, current, previous, state, dataDir } = await fixture(42, 27);
    const shared = join(state, "state/openclaw.sqlite");
    const foreign = join(dataDir, "foreign", "openclaw-agent.sqlite");
    await database(shared, 42);
    await put(foreign, "outside the managed profile");
    const registry = new DatabaseSync(shared);
    try {
      registry.exec("CREATE TABLE agent_databases (path TEXT)");
      registry.prepare("INSERT INTO agent_databases VALUES (?)").run(foreign);
    } finally {
      registry.close();
    }
    const pointer = join(runtime, "current.json");
    const before = await readFile(pointer, "utf8");
    expect(await canRollbackStarRuntime(runtime, { dataDir })).toBe(false);
    expect(await rollbackStarRuntime(runtime, { dataDir })).toMatchObject({ ok: false, error: expect.stringContaining("external OpenClaw agent databases separately") });
    expect(await readFile(pointer, "utf8")).toBe(before);
    expect(await prepareOpenClawUpgrade(dataDir, current)).toBeNull();
    await host(runtime, "1.0.0", "2026.11.1", 42, 47);
    expect(await canRollbackStarRuntime(runtime, { dataDir })).toBe(true);
    expect(await rollbackStarRuntime(runtime, { dataDir })).toMatchObject({ ok: true, pointer: { runtimeDir: previous } });
    expect(await readFile(foreign, "utf8")).toBe("outside the managed profile");
  });

  it("refuses an unreadable database or a redirected backup without starting a migration", async () => {
    const { dataDir, current, state } = await fixture();
    const db = join(state, "state/openclaw.sqlite");
    await put(db, "broken");
    await expect(prepareOpenClawUpgrade(dataDir, current)).rejects.toThrow();
    expect(await readFile(db, "utf8")).toBe("broken");
    await rm(db);
    await database(db, 22);
    await symlink(state, join(dataDir, "openclaw-backups"), "junction");
    await expect(prepareOpenClawUpgrade(dataDir, current)).rejects.toThrow("directory");
    expect(await readdir(state)).toEqual(["state"]);
  });
});
