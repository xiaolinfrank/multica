import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { isIP } from "node:net";
import type {
  HerdrConfig,
  ShellConfig,
  StarCapabilitiesConfig,
  StarCapabilityMode,
  StarConfig,
  StarLandingPreference,
  StarMode,
} from "../shared/types";
import { normalizeServerUrl } from "../shared/url-protocol";

/** Filesystem surface used by the loader/saver; injectable for tests. */
export interface ShellConfigIo {
  readFile(path: string): Promise<string>;
  mkdir(path: string, options: { recursive: boolean; mode?: number }): Promise<unknown>;
  writeFile(path: string, data: string, options: { mode?: number }): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  unlink(path: string): Promise<void>;
}

const defaultIo: ShellConfigIo = {
  readFile: (path) => readFile(path, "utf8"),
  mkdir: (path, options) => mkdir(path, options),
  writeFile: (path, data, options) => writeFile(path, data, options),
  rename: (oldPath, newPath) => rename(oldPath, newPath),
  unlink: (path) => unlink(path),
};

export interface LoadShellConfigOptions {
  /** `path.join(app.getPath("userData"), "shell-config.json")` */
  userConfigPath: string;
  /** Optional IT default shipped next to the app resources. */
  bundledDefaultsPath?: string | null;
  env?: Record<string, string | undefined>;
  argv?: readonly string[];
  io?: Partial<ShellConfigIo>;
}

export type ShellConfigSource = "cli" | "user" | "bundled" | "none";

export interface LoadedShellConfig {
  config: ShellConfig | null;
  source: ShellConfigSource;
}

const CONTROL_CHARACTERS = /\p{Cc}/u;
const MAX_HOST_LENGTH = 255;
const HOST_LABEL = /^[A-Za-z0-9_-]+$/;

const STAR_MODES: readonly StarMode[] = ["local", "attached", "remote"];
const STAR_LANDINGS: readonly StarLandingPreference[] = ["star", "bayclaw", "last"];
const STAR_CAPABILITY_MODES: readonly StarCapabilityMode[] = ["managed", "byok"];

function isStarMode(value: unknown): value is StarMode {
  return typeof value === "string" && STAR_MODES.includes(value as StarMode);
}

function isStarLanding(value: unknown): value is StarLandingPreference {
  return (
    typeof value === "string" &&
    STAR_LANDINGS.includes(value as StarLandingPreference)
  );
}

function isStarCapabilityMode(value: unknown): value is StarCapabilityMode {
  return (
    typeof value === "string" &&
    STAR_CAPABILITY_MODES.includes(value as StarCapabilityMode)
  );
}

/** Returns the default all-managed Star capability routing config. */
export function defaultStarCapabilities(): StarCapabilitiesConfig {
  return { llm: "managed", embedding: "managed", webSearch: "managed" };
}

/**
 * Normalizes a partial or untrusted capabilities object; any missing or
 * unrecognized entry falls back to `"managed"`.
 */
export function coerceStarCapabilities(
  value: unknown,
): StarCapabilitiesConfig {
  if (!isPlainRecord(value)) return defaultStarCapabilities();
  return {
    llm: isStarCapabilityMode(value.llm) ? value.llm : "managed",
    embedding: isStarCapabilityMode(value.embedding) ? value.embedding : "managed",
    webSearch: isStarCapabilityMode(value.webSearch) ? value.webSearch : "managed",
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** A manifest path is root-relative and cannot escape upward. */
export function isValidRuntimeManifestPath(value: string): boolean {
  if (typeof value !== "string" || !value.startsWith("/")) return false;
  if (CONTROL_CHARACTERS.test(value)) return false;
  return !value.split("/").includes("..");
}

/**
 * Coerces untrusted Star config. Invalid enum values fall back to safe
 * defaults; an invalid remote URL is dropped so the supervisor reports the
 * missing URL instead of using a hostile one.
 */
export function coerceStarConfig(value: unknown): StarConfig | null {
  if (!isPlainRecord(value)) return null;
  const enabled = value.enabled === true;
  const mode = isStarMode(value.mode) ? value.mode : "local";
  const defaultLanding = isStarLanding(value.defaultLanding)
    ? value.defaultLanding
    : enabled
      ? "star"
      : "bayclaw";

  const star: StarConfig = { enabled, mode, defaultLanding };

  if (typeof value.instanceDir === "string") {
    const instanceDir = value.instanceDir.trim();
    if (instanceDir && !CONTROL_CHARACTERS.test(instanceDir)) {
      star.instanceDir = instanceDir;
    }
  }
  if (typeof value.runtimeManifestPath === "string") {
    const runtimeManifestPath = value.runtimeManifestPath.trim();
    if (isValidRuntimeManifestPath(runtimeManifestPath)) {
      star.runtimeManifestPath = runtimeManifestPath;
    }
  }
  if (typeof value.remoteUrl === "string") {
    const remoteUrl = normalizeServerUrl(value.remoteUrl);
    if (remoteUrl) star.remoteUrl = remoteUrl;
  }
  if (typeof value.autoUpdate === "boolean") {
    star.autoUpdate = value.autoUpdate;
  }
  if (isPlainRecord(value.capabilities)) {
    star.capabilities = coerceStarCapabilities(value.capabilities);
  }
  return star;
}

/** Coerces untrusted Herdr config. Both flags default to enabled. */
export function coerceHerdrConfig(value: unknown): HerdrConfig | null {
  if (!isPlainRecord(value)) return null;
  return {
    enabled: value.enabled === false ? false : true,
    autoDiscoverAgents: value.autoDiscoverAgents === false ? false : true,
  };
}

/**
 * A NAS host is a hostname or an IP literal. Anything else — a slash, a
 * whitespace, an `@`, a control character, or a URL fragment — is refused
 * before it can be interpolated into a mount command.
 */
export function isValidCollabHost(host: string): boolean {
  if (typeof host !== "string") return false;
  const value = host.trim();
  if (!value || value !== host) return false;
  if (value.length > MAX_HOST_LENGTH) return false;
  if (CONTROL_CHARACTERS.test(value)) return false;
  if (/[\s/@\\?#]/.test(value)) return false;

  if (value.startsWith("[") && value.endsWith("]")) {
    return isIP(value.slice(1, -1)) === 6;
  }
  if (isIP(value) !== 0) return true;

  if (value.startsWith(".") || value.endsWith(".") || value.includes("..")) {
    return false;
  }
  const labels = value.split(".");
  return labels.every((label) => label.length > 0 && label.length <= 63 && HOST_LABEL.test(label));
}

function isTruthyEnv(value: string | undefined): boolean {
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

function readCliUrl(argv: readonly string[]): string | null {
  if (!Array.isArray(argv)) return null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (typeof arg !== "string") continue;
    if (arg.startsWith("--url=")) {
      const value = arg.slice("--url=".length).trim();
      if (value) return value;
    }
    if (arg === "--url") {
      const next = argv[index + 1];
      if (typeof next === "string" && next.trim()) return next.trim();
    }
  }
  return null;
}

/** Coerces untrusted JSON into a config, or null when it is unusable. */
export function coerceShellConfig(value: unknown): ShellConfig | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const rawUrl = typeof record.serverUrl === "string" ? record.serverUrl : "";
  const serverUrl = normalizeServerUrl(rawUrl);
  if (!serverUrl) return null;

  const config: ShellConfig = {
    serverUrl,
    allowSelfSignedCert: record.allowSelfSignedCert === true,
  };
  const rawOverride =
    typeof record.collabSpaceHostOverride === "string"
      ? record.collabSpaceHostOverride.trim()
      : "";
  if (rawOverride && isValidCollabHost(rawOverride)) {
    config.collabSpaceHostOverride = rawOverride;
  }

  if (record.star !== undefined && record.star !== null) {
    const star = coerceStarConfig(record.star);
    if (star) {
      config.star = star;
      config.schemaVersion = 2;
    }
  }
  if (record.herdr !== undefined && record.herdr !== null) {
    const herdr = coerceHerdrConfig(record.herdr);
    if (herdr) {
      config.herdr = herdr;
      config.schemaVersion = 2;
    }
  }
  return config;
}

export type ValidateShellConfigResult =
  | { ok: true; config: ShellConfig }
  | { ok: false; error: string };

/**
 * Strictly validates a user- or IT-authored config payload. Unlike
 * `coerceShellConfig`, a malformed non-empty `collabSpaceHostOverride` is
 * reported as an explicit error instead of silently dropped.
 */
export function validateShellConfigPayload(
  payload: unknown,
): ValidateShellConfigResult {
  const rawPayload =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : null;
  const candidate = coerceShellConfig(payload);
  if (!candidate) {
    return {
      ok: false,
      error:
        "Enter an https:// server URL. http:// is allowed only for localhost.",
    };
  }
  if (
    rawPayload?.collabSpaceHostOverride !== undefined &&
    rawPayload.collabSpaceHostOverride !== null &&
    typeof rawPayload.collabSpaceHostOverride !== "string"
  ) {
    return {
      ok: false,
      error: "Invalid NAS host override: expected a hostname or IP literal.",
    };
  }
  if (
    typeof rawPayload?.collabSpaceHostOverride === "string" &&
    rawPayload.collabSpaceHostOverride.trim() !== "" &&
    !candidate.collabSpaceHostOverride
  ) {
    return {
      ok: false,
      error: "Invalid NAS host override: expected a hostname or IP literal.",
    };
  }

  const starResult = validateStarPayload(rawPayload?.star, candidate.star);
  if (!starResult.ok) return starResult;

  const herdrResult = validateHerdrPayload(rawPayload?.herdr);
  if (!herdrResult.ok) return herdrResult;

  return { ok: true, config: candidate };
}

type PayloadValidation = { ok: true } | { ok: false; error: string };

function validateStarPayload(
  rawStar: unknown,
  star: StarConfig | undefined,
): PayloadValidation {
  if (rawStar === undefined || rawStar === null) return { ok: true };
  if (!isPlainRecord(rawStar)) {
    return { ok: false, error: "Invalid Star configuration: expected an object." };
  }
  if (rawStar.enabled !== undefined && typeof rawStar.enabled !== "boolean") {
    return { ok: false, error: "Invalid Star configuration: enabled must be a boolean." };
  }
  if (rawStar.autoUpdate !== undefined && typeof rawStar.autoUpdate !== "boolean") {
    return {
      ok: false,
      error: "Invalid Star configuration: autoUpdate must be a boolean.",
    };
  }
  if (
    rawStar.instanceDir !== undefined &&
    rawStar.instanceDir !== null &&
    typeof rawStar.instanceDir !== "string"
  ) {
    return { ok: false, error: "Invalid Star configuration: instanceDir must be a string." };
  }
  if (
    rawStar.runtimeManifestPath !== undefined &&
    rawStar.runtimeManifestPath !== null &&
    typeof rawStar.runtimeManifestPath !== "string"
  ) {
    return {
      ok: false,
      error: "Invalid Star configuration: runtimeManifestPath must be a string.",
    };
  }
  if (
    rawStar.remoteUrl !== undefined &&
    rawStar.remoteUrl !== null &&
    typeof rawStar.remoteUrl !== "string"
  ) {
    return {
      ok: false,
      error: "Invalid Star remote URL: use https:// for a remote host, or http://localhost only.",
    };
  }

  if (
    rawStar.capabilities !== undefined &&
    rawStar.capabilities !== null
  ) {
    if (!isPlainRecord(rawStar.capabilities)) {
      return {
        ok: false,
        error: "Invalid Star configuration: capabilities must be an object.",
      };
    }
    for (const key of ["llm", "embedding", "webSearch"] as const) {
      const mode = rawStar.capabilities[key];
      if (mode !== undefined && !isStarCapabilityMode(mode)) {
        return {
          ok: false,
          error: `Invalid Star capability mode for ${key}: expected "managed" or "byok".`,
        };
      }
    }
  }

  const effective = star ?? coerceStarConfig(rawStar);
  if (!effective) {
    return { ok: false, error: "Invalid Star configuration: expected an object." };
  }

  if (
    typeof rawStar.runtimeManifestPath === "string" &&
    rawStar.runtimeManifestPath.trim() !== "" &&
    !effective.runtimeManifestPath
  ) {
    return {
      ok: false,
      error: "Invalid Star runtime manifest path: use a root-relative path without '..'.",
    };
  }

  if (effective.enabled && effective.mode === "remote") {
    const rawRemote =
      typeof rawStar.remoteUrl === "string" ? rawStar.remoteUrl.trim() : "";
    if (!rawRemote || !effective.remoteUrl) {
      return {
        ok: false,
        error:
          "Invalid Star remote URL: use https:// for a remote host, or http://localhost only.",
      };
    }
  }
  return { ok: true };
}

function validateHerdrPayload(rawHerdr: unknown): PayloadValidation {
  if (rawHerdr === undefined || rawHerdr === null) {
    return { ok: true };
  }
  if (!isPlainRecord(rawHerdr)) {
    return { ok: false, error: "Invalid Herdr configuration: expected an object." };
  }
  if (rawHerdr.enabled !== undefined && typeof rawHerdr.enabled !== "boolean") {
    return { ok: false, error: "Invalid Herdr configuration: enabled must be a boolean." };
  }
  if (
    rawHerdr.autoDiscoverAgents !== undefined &&
    typeof rawHerdr.autoDiscoverAgents !== "boolean"
  ) {
    return {
      ok: false,
      error: "Invalid Herdr configuration: autoDiscoverAgents must be a boolean.",
    };
  }
  return { ok: true };
}

async function readConfigFile(
  path: string,
  io: ShellConfigIo,
): Promise<ShellConfig | null> {
  let raw: string;
  try {
    raw = await io.readFile(path);
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  return coerceShellConfig(parsed);
}

function readCliStarConfig(
  env: Record<string, string | undefined>,
): StarConfig | undefined {
  if (!isTruthyEnv(env.BAYCLAW_STAR_ENABLED)) return undefined;
  const rawMode = (env.BAYCLAW_STAR_MODE ?? "").trim();
  const mode: StarMode = isStarMode(rawMode) ? rawMode : "attached";
  const star: StarConfig = { enabled: true, mode, defaultLanding: "star" };

  const instanceDir = (env.BAYCLAW_STAR_INSTANCE_DIR ?? "").trim();
  if (instanceDir && !CONTROL_CHARACTERS.test(instanceDir)) {
    star.instanceDir = instanceDir;
  }
  const remoteUrl = (env.BAYCLAW_STAR_REMOTE_URL ?? "").trim();
  if (remoteUrl) {
    const normalized = normalizeServerUrl(remoteUrl);
    if (normalized) star.remoteUrl = normalized;
  }
  return star;
}

/**
 * Resolution priority: CLI flag / environment, then the user's persisted
 * config, then an IT-provided bundled default, then first-run setup.
 */
export async function loadShellConfig(
  options: LoadShellConfigOptions,
): Promise<LoadedShellConfig> {
  const env = options.env ?? process.env;
  const argv = options.argv ?? process.argv;
  const io: ShellConfigIo = { ...defaultIo, ...options.io };

  const cliUrl = readCliUrl(argv);
  const envUrl =
    typeof env.BAYCLAW_SHELL_URL === "string" ? env.BAYCLAW_SHELL_URL : "";
  const rawUrl = cliUrl ?? envUrl;
  if (rawUrl) {
    const serverUrl = normalizeServerUrl(rawUrl);
    // An unusable override is ignored rather than fatal: the next source may
    // still be a correct persisted config.
    if (serverUrl) {
      const config: ShellConfig = {
        serverUrl,
        allowSelfSignedCert: isTruthyEnv(env.BAYCLAW_ALLOW_SELF_SIGNED_CERT),
      };
      const override = (env.BAYCLAW_COLLAB_SPACE_HOST ?? "").trim();
      if (override && isValidCollabHost(override)) {
        config.collabSpaceHostOverride = override;
      }
      const star = readCliStarConfig(env);
      if (star) config.star = star;
      return { config, source: "cli" };
    }
  }

  const userConfig = await readConfigFile(options.userConfigPath, io);
  if (userConfig) return { config: userConfig, source: "user" };

  if (options.bundledDefaultsPath) {
    const bundled = await readConfigFile(options.bundledDefaultsPath, io);
    if (bundled) return { config: bundled, source: "bundled" };
  }

  return { config: null, source: "none" };
}

/**
 * Validates and persists the config. The write is atomic: a sibling temp file
 * with 0600 permissions is renamed over the destination, so a crash never
 * leaves a half-written JSON file behind.
 */
export async function saveShellConfig(
  userConfigPath: string,
  config: ShellConfig,
  ioOverride?: Partial<ShellConfigIo>,
): Promise<ShellConfig> {
  const io: ShellConfigIo = { ...defaultIo, ...ioOverride };
  const serverUrl = normalizeServerUrl(
    typeof config?.serverUrl === "string" ? config.serverUrl : "",
  );
  if (!serverUrl) {
    throw new Error(
      "Invalid server URL: use https:// for a remote host, or http://localhost only for local development.",
    );
  }

  const override =
    typeof config.collabSpaceHostOverride === "string"
      ? config.collabSpaceHostOverride.trim()
      : "";
  if (override && !isValidCollabHost(override)) {
    throw new Error("Invalid NAS host override: expected a hostname or IP literal.");
  }

  const normalized: ShellConfig = {
    serverUrl,
    allowSelfSignedCert: config.allowSelfSignedCert === true,
  };
  if (override) normalized.collabSpaceHostOverride = override;

  if (config.star !== undefined) {
    const star = coerceStarConfig(config.star);
    if (star) {
      if (star.enabled && star.mode === "remote" && !star.remoteUrl) {
        throw new Error(
          "Invalid Star remote URL: use https:// for a remote host, or http://localhost only.",
        );
      }
      normalized.star = star;
      normalized.schemaVersion = 2;
    }
  }
  if (config.herdr !== undefined) {
    const herdr = coerceHerdrConfig(config.herdr);
    if (herdr) {
      normalized.herdr = herdr;
      normalized.schemaVersion = 2;
    }
  }

  await io.mkdir(dirname(userConfigPath), { recursive: true, mode: 0o700 });

  const tempPath = `${userConfigPath}.${process.pid}.${Date.now()}.tmp`;
  await io.writeFile(tempPath, `${JSON.stringify(normalized, null, 2)}\n`, {
    mode: 0o600,
  });

  try {
    await io.rename(tempPath, userConfigPath);
  } catch (error) {
    // Windows refuses to rename over an existing file. Falling back to a
    // replace is still safe: the temp file was fully written first.
    try {
      await io.unlink(userConfigPath);
      await io.rename(tempPath, userConfigPath);
    } catch {
      await io.unlink(tempPath).catch(() => undefined);
      throw error;
    }
  }

  return normalized;
}
