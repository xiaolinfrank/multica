import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { openClawConfigPath } from "./managed-capabilities";

const HELIXHELM = "helixhelm-computer-control";
const CUA = "cua-computer";

interface ComputerControlConfigIo {
  lstat: typeof lstat;
  readFile(path: string): Promise<string>;
  writeFile: typeof writeFile;
  rename: typeof rename;
  unlink: typeof unlink;
}

const defaultIo: ComputerControlConfigIo = {
  lstat,
  async readFile(path) {
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      return await file.readFile("utf8");
    } finally {
      await file.close();
    }
  },
  writeFile,
  rename,
  unlink,
};

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === undefined) return {};
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export async function syncStarComputerControlConfig(options: {
  dataDir: string;
  platform?: NodeJS.Platform;
  permissionsReady: boolean;
  io?: Partial<ComputerControlConfigIo>;
}): Promise<{ changed: boolean; enabled: boolean; reason: string }> {
  const platform = options.platform ?? process.platform;
  const skipped = { changed: false, enabled: false };
  if (platform !== "darwin" && platform !== "win32" && platform !== "linux") {
    return { ...skipped, reason: "unsupported_platform" };
  }

  const io = { ...defaultIo, ...options.io };
  const path = openClawConfigPath(options.dataDir);
  const readConfig = async (): Promise<string | null> => {
    try {
      if (!(await io.lstat(options.dataDir)).isDirectory() || !(await io.lstat(dirname(path))).isDirectory()) {
        return null;
      }
      const file = await io.lstat(path);
      if (file.isFile() && !file.isSymbolicLink()) {
        return await io.readFile(path);
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "ELOOP") throw error;
    }
    return null;
  };
  const raw = await readConfig();
  if (raw === null) return { ...skipped, reason: "config_unavailable" };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ...skipped, reason: "invalid_config" };
  }
  const config = asRecord(parsed);
  const plugins = asRecord(config?.plugins);
  const entries = asRecord(plugins?.entries);
  const helixhelm = asRecord(entries?.[HELIXHELM]);
  const preferenceConfig = asRecord(helixhelm?.config);
  const preference = preferenceConfig?.preference;
  if (preference === "disabled") return { ...skipped, reason: "user_disabled" };

  const cua = asRecord(entries?.[CUA]);
  if (!config || !plugins || !entries || !helixhelm || !preferenceConfig || !cua) {
    return { ...skipped, reason: "invalid_config" };
  }
  const before = JSON.stringify(config);
  const enabled = preference === "enabled" || options.permissionsReady;
  const tools = asRecord(config.tools);
  if (enabled && (tools?.profile === "coding" || tools?.profile === "minimal" || tools?.profile === "messaging")) {
    const alsoAllow = tools.alsoAllow ?? [];
    if (!Array.isArray(alsoAllow)) return { ...skipped, reason: "invalid_config" };
    if (!alsoAllow.includes("computer")) tools.alsoAllow = [...alsoAllow, "computer"];
  }

  preferenceConfig.preference = preference === "enabled" ? "enabled" : "auto";
  helixhelm.config = preferenceConfig;
  helixhelm.enabled = enabled && platform === "darwin";
  cua.enabled = enabled && platform !== "darwin";
  entries[HELIXHELM] = helixhelm;
  entries[CUA] = cua;
  plugins.entries = entries;
  config.plugins = plugins;

  const reason = enabled ? "enabled" : "permissions_required";
  if (JSON.stringify(config) === before) return { changed: false, enabled, reason };

  const tempPath = `${path}.${randomUUID()}.tmp`;
  try {
    await io.writeFile(tempPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    // Avoid replacing a config that was removed or edited while the update was prepared.
    if (await readConfig() !== raw) return { ...skipped, reason: "config_changed" };
    await io.rename(tempPath, path);
  } finally {
    await io.unlink(tempPath).catch(() => undefined);
  }
  return { changed: true, enabled, reason };
}
