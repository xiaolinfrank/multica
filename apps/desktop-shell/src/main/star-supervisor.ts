import { execFile as nodeExecFile, spawn as nodeSpawn } from "node:child_process";
import { randomBytes as nodeRandomBytes } from "node:crypto";
import { lstat, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type {
  ShellConfig,
  StarConfig,
  StarMode,
  StarOwnerIdentity,
  StarRuntimeStatus,
} from "../shared/types";
import { isSameServerOrigin, normalizeServerUrl } from "../shared/url-protocol";
import { isSafeExternalUrl } from "./window-security";
import { validateStarRuntimeManifestFile } from "./star-runtime-installer";

export const STAR_HOST_TOKEN_FILE = "desktop-host-token";
export const DEFAULT_WORKBENCH_PORT = 4317;
export const DEFAULT_GATEWAY_PORT = 19889;
export const DEFAULT_PROBE_TIMEOUT_MS = 2500;
export const DEFAULT_HEALTH_TIMEOUT_MS = 20_000;
export const DEFAULT_WIN32_HEALTH_TIMEOUT_MS = 180_000;
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 5_000;
export const DEFAULT_WIN32_HANDSHAKE_TIMEOUT_MS = 65_000;
export const DEFAULT_HEALTH_POLL_INTERVAL_MS = 250;
export const DEFAULT_STOP_TIMEOUT_MS = 8_000;

const CONTROL_CHARACTERS = /\p{Cc}/u;

/* -------------------------------------------------------------------------- */
/* Filesystem and process adapters                                            */
/* -------------------------------------------------------------------------- */

export interface StarStatLike {
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

/** Minimal async filesystem surface so unit tests never touch the real disk. */
export interface StarSupervisorFs {
  readFile(path: string, encoding: "utf8"): Promise<string>;
  writeFile(path: string, data: string, options: { mode?: number }): Promise<void>;
  mkdir(path: string, options: { recursive: boolean; mode?: number }): Promise<unknown>;
  rename(oldPath: string, newPath: string): Promise<void>;
  unlink(path: string): Promise<void>;
  lstat(path: string): Promise<StarStatLike>;
}

const defaultFs: StarSupervisorFs = {
  readFile: (path, encoding) => readFile(path, encoding),
  writeFile: (path, data, options) => writeFile(path, data, options),
  mkdir: (path, options) => mkdir(path, options),
  rename: (oldPath, newPath) => rename(oldPath, newPath),
  unlink: (path) => unlink(path),
  lstat: (path) => lstat(path),
};

function resolveFs(override?: Partial<StarSupervisorFs>): StarSupervisorFs {
  return { ...defaultFs, ...override };
}

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException)?.code ?? "";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function safeLstat(
  io: StarSupervisorFs,
  target: string,
): Promise<StarStatLike | null> {
  try {
    return await io.lstat(target);
  } catch {
    return null;
  }
}

async function isFile(io: StarSupervisorFs, target: string): Promise<boolean> {
  const stats = await safeLstat(io, target);
  return stats?.isFile() === true;
}

async function isDirectory(
  io: StarSupervisorFs,
  target: string,
): Promise<boolean> {
  const stats = await safeLstat(io, target);
  return stats?.isDirectory() === true;
}

async function readJson(
  io: StarSupervisorFs,
  target: string,
): Promise<Record<string, unknown> | null> {
  let raw: string;
  try {
    raw = await io.readFile(target, "utf8");
  } catch {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/* HTTP adapter                                                               */
/* -------------------------------------------------------------------------- */

export interface StarFetchResponse {
  status: number;
  headers?: {
    get(name: string): string | null;
    getSetCookie?(): string[];
  };
  json?(): Promise<unknown>;
  text?(): Promise<string>;
}

export type StarFetch = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<StarFetchResponse>;

const defaultFetch: StarFetch = (url, init) =>
  fetch(url, init as RequestInit) as unknown as Promise<StarFetchResponse>;

/* -------------------------------------------------------------------------- */
/* Paths                                                                      */
/* -------------------------------------------------------------------------- */

export interface StarPathOptions {
  platform?: NodeJS.Platform;
  homeDir?: string;
  localAppDataDir?: string;
  instanceDir?: string;
}

function defaultLocalAppData(options: StarPathOptions): string {
  return (
    options.localAppDataDir ??
    join(options.homeDir ?? homedir(), "AppData", "Local")
  );
}

/**
 * Directory of an externally installed macOS HelixHelm instance. The manager's
 * own runtime lives under `BayClaw/star-runtime` instead, so the two never
 * overwrite each other.
 */
export function resolveExistingHelixHelmDir(options: StarPathOptions = {}): string {
  if (options.instanceDir) return options.instanceDir;
  const platform = options.platform ?? process.platform;
  const home = options.homeDir ?? homedir();
  if (platform === "win32") {
    return join(defaultLocalAppData(options), "BayClaw", "star-runtime");
  }
  return join(home, "Library", "Application Support", "HelixHelm");
}

/** Managed runtime root used when this shell owns the Star processes. */
export function resolveManagedStarDir(options: StarPathOptions = {}): string {
  if (options.instanceDir) return options.instanceDir;
  const platform = options.platform ?? process.platform;
  const home = options.homeDir ?? homedir();
  if (platform === "win32") {
    return join(defaultLocalAppData(options), "BayClaw", "star-runtime");
  }
  return join(home, "Library", "Application Support", "BayClaw", "star-runtime");
}

export function resolveManagedStarDataDir(options: StarPathOptions = {}): string {
  const platform = options.platform ?? process.platform;
  const home = options.homeDir ?? homedir();
  if (platform === "win32") {
    return join(defaultLocalAppData(options), "BayClaw", "star-data");
  }
  return join(home, "Library", "Application Support", "BayClaw", "star-data");
}

/* -------------------------------------------------------------------------- */
/* Existing HelixHelm detection                                               */
/* -------------------------------------------------------------------------- */

export interface DetectExistingHelixHelmOptions extends StarPathOptions {
  fs?: Partial<StarSupervisorFs>;
  fetchImpl?: StarFetch;
  timeoutMs?: number;
}

export interface ExistingHelixHelmInfo {
  found: boolean;
  instanceDir: string;
  instanceId: string | null;
  version: string | null;
  workbenchPort: number | null;
  gatewayPort: number | null;
  running: boolean;
  entryUrl: string | null;
}

function readString(
  record: Record<string, unknown> | null,
  ...keys: string[]
): string | null {
  for (const key of keys) {
    const value = record?.[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

function readPort(
  record: Record<string, unknown> | null,
  ...keys: string[]
): number | null {
  for (const key of keys) {
    const value = record?.[key];
    if (typeof value === "number" && Number.isInteger(value) && value > 0) {
      return value;
    }
    if (typeof value === "string" && /^\d+$/.test(value.trim())) {
      const parsed = Number.parseInt(value.trim(), 10);
      if (parsed > 0 && parsed < 65_536) return parsed;
    }
  }
  return null;
}

function nestedPorts(
  record: Record<string, unknown> | null,
): Record<string, unknown> | null {
  const ports = record?.ports;
  return ports && typeof ports === "object" && !Array.isArray(ports)
    ? (ports as Record<string, unknown>)
    : null;
}

async function probeStarUrl(
  url: string,
  fetchImpl: StarFetch,
  timeoutMs: number,
): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      signal: controller.signal,
    });
    return typeof response?.status === "number";
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Reads `current.json`, `install.json`, `config/instance.json`, and
 * `config/ports.json`, then probes loopback health. Real HelixHelm 0.1.9 keeps
 * the version in `current.json`, the id in `install.json`, and ports in
 * `config/instance.json`. Missing files, corrupt JSON, and unreachable ports
 * all resolve to a quiet "not running" result instead of throwing.
 */
export async function detectExistingHelixHelm(
  options: DetectExistingHelixHelmOptions = {},
): Promise<ExistingHelixHelmInfo> {
  const io = resolveFs(options.fs);
  const instanceDir = resolveExistingHelixHelmDir(options);
  const current = await readJson(io, join(instanceDir, "current.json"));
  const install = await readJson(io, join(instanceDir, "install.json"));
  const instance = await readJson(io, join(instanceDir, "config", "instance.json"));
  const portsFile = await readJson(io, join(instanceDir, "config", "ports.json"));
  const nested = nestedPorts(current);
  const instancePorts = nestedPorts(instance);

  const workbenchPort =
    readPort(portsFile, "workbench", "workbenchPort", "workbench_port") ??
    readPort(instancePorts, "workbench", "workbenchPort", "workbench_port") ??
    readPort(instance, "workbench", "workbenchPort", "workbench_port") ??
    readPort(current, "workbench", "workbenchPort", "workbench_port") ??
    readPort(nested, "workbench", "workbenchPort");
  const gatewayPort =
    readPort(portsFile, "gateway", "gatewayPort", "gateway_port") ??
    readPort(instancePorts, "gateway", "gatewayPort", "gateway_port") ??
    readPort(instance, "gateway", "gatewayPort", "gateway_port") ??
    readPort(current, "gateway", "gatewayPort", "gateway_port") ??
    readPort(nested, "gateway", "gatewayPort");

  const found =
    (await isDirectory(io, instanceDir)) ||
    current !== null ||
    install !== null ||
    instance !== null;

  let running = false;
  if (workbenchPort !== null) {
    const origin = `http://127.0.0.1:${workbenchPort}`;
    const timeoutMs =
      typeof options.timeoutMs === "number" && options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_PROBE_TIMEOUT_MS;
    const fetchImpl = options.fetchImpl ?? defaultFetch;
    running =
      (await probeStarUrl(`${origin}/api/native/navigation`, fetchImpl, timeoutMs)) ||
      (await probeStarUrl(`${origin}/login`, fetchImpl, timeoutMs));
  }

  const info: ExistingHelixHelmInfo = {
    found,
    instanceDir,
    instanceId:
      readString(install, "instanceId", "instance_id", "id") ??
      readString(instance, "instanceId", "instance_id", "id") ??
      readString(current, "instanceId", "instance_id", "id"),
    version:
      readString(current, "version", "appVersion", "app_version") ??
      readString(install, "version", "appVersion", "app_version") ??
      readString(instance, "version", "appVersion", "app_version"),
    workbenchPort,
    gatewayPort,
    running,
    entryUrl: workbenchPort === null ? null : `http://127.0.0.1:${workbenchPort}`,
  };
  return info;
}

/* -------------------------------------------------------------------------- */
/* Navigation security                                                        */
/* -------------------------------------------------------------------------- */

/**
 * Accepts only exact configured loopback origins (or the exact remote Star
 * origin). `localhost` never matches `127.0.0.1`; a foreign host, `file:`, or
 * `javascript:` URL is refused.
 */
export function isTrustedStarOrigin(
  url: string,
  allowedOrigins: readonly string[],
): boolean {
  if (typeof url !== "string") return false;
  const value = url.trim();
  if (!value) return false;
  let candidate: URL;
  try {
    candidate = new URL(value);
  } catch {
    return false;
  }
  if (candidate.protocol !== "http:" && candidate.protocol !== "https:") {
    return false;
  }
  return allowedOrigins.some((allowed) => {
    if (typeof allowed !== "string" || !allowed) return false;
    try {
      return new URL(allowed).origin === candidate.origin;
    } catch {
      return false;
    }
  });
}

export type StarNavigationDecision =
  | "allow"
  | "switch-to-bayclaw"
  | "external"
  | "block";

export interface StarNavigationOptions {
  starOrigins: readonly string[];
  bayclawServerUrl: string;
  /** Other origins serving the same BayClaw web app, such as its office LAN address. */
  bayclawAliasOrigins?: readonly string[];
}

/**
 * Star may keep loopback URLs inside its own view. A link to the configured
 * BayClaw server switches to the team view in the same window, so older Star
 * builds that still open new tabs get the unified behaviour for free.
 */
export function decideStarNavigation(
  targetUrl: string,
  options: StarNavigationOptions,
): StarNavigationDecision {
  if (isTrustedStarOrigin(targetUrl, options.starOrigins)) return "allow";
  if (
    isSameServerOrigin(targetUrl, options.bayclawServerUrl) ||
    (options.bayclawAliasOrigins ?? []).some((origin) => isSameServerOrigin(targetUrl, origin))
  ) {
    return "switch-to-bayclaw";
  }
  if (isSafeExternalUrl(targetUrl)) return "external";
  return "block";
}

/**
 * Origins that reach the configured BayClaw web app under another address:
 * the tunnel's canonical host and its office LAN `host:port`. Links that Star
 * shows may use either, so both open in the BayClaw view on the configured
 * server, where the user is signed in.
 */
export function bayclawAliasOrigins(
  tunnel: { canonicalHost?: string; lanAddr?: string } | undefined,
): string[] {
  const origins: string[] = [];
  for (const rawHost of [tunnel?.canonicalHost, tunnel?.lanAddr]) {
    const host = rawHost?.trim();
    // Only a bare host[:port]; a path, query or credentials is not an origin.
    if (!host || /[/?#@\\\s]/.test(host)) continue;
    for (const scheme of ["https", "http"]) {
      try {
        origins.push(new URL(`${scheme}://${host}`).origin);
      } catch {
        // Ignore an unparsable host.
      }
    }
  }
  return origins;
}

/** Path, query and hash of a BayClaw link, to open on the configured server. */
export function bayclawNavigationPath(targetUrl: string): string | null {
  try {
    const url = new URL(targetUrl);
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/* Host-authenticated loopback handshake                                      */
/* -------------------------------------------------------------------------- */

export interface HostAuthIo {
  mkdir(path: string, options: { recursive: boolean; mode?: number }): Promise<unknown>;
  writeFile(path: string, data: string, options: { mode?: number }): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  unlink(path: string): Promise<void>;
  lstat?(path: string): Promise<StarStatLike>;
}

export function generateHostAuthToken(
  randomBytes: (size: number) => Buffer = nodeRandomBytes,
): string {
  return randomBytes(32)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/**
 * Writes the workbench handshake token atomically into a 0600 file. A symlink
 * at the destination is refused so the write cannot be redirected by another
 * local user.
 */
export async function writeHostAuthToken(
  privateDir: string,
  token: string,
  ioOverride?: Partial<HostAuthIo>,
): Promise<string> {
  if (typeof token !== "string" || !token || CONTROL_CHARACTERS.test(token)) {
    throw new Error("Invalid Star host token");
  }
  const io: HostAuthIo = { ...defaultFs, ...ioOverride };
  const target = join(privateDir, STAR_HOST_TOKEN_FILE);

  await io.mkdir(privateDir, { recursive: true, mode: 0o700 });

  if (io.lstat) {
    try {
      const stats = await io.lstat(target);
      if (stats.isSymbolicLink()) {
        throw new Error("Refusing to write the Star host token through a symlink");
      }
      if (stats.isDirectory()) {
        throw new Error("The Star host token path is a directory");
      }
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
    }
  }

  const tempPath = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    await io.writeFile(tempPath, `${token}\n`, { mode: 0o600 });
    try {
      await io.rename(tempPath, target);
    } catch (error) {
      // Windows refuses to rename over an existing file.
      try {
        await io.unlink(target);
        await io.rename(tempPath, target);
      } catch {
        await io.unlink(tempPath).catch(() => undefined);
        throw error;
      }
    }
  } catch (error) {
    await io.unlink(tempPath).catch(() => undefined);
    throw error;
  }
  return target;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function writeTextAtomically(
  io: StarSupervisorFs,
  target: string,
  content: string,
  mode: number,
  label: string,
): Promise<void> {
  try {
    const stats = await io.lstat(target);
    if (stats.isSymbolicLink()) {
      throw new Error(`Refusing to write ${label} through a symlink`);
    }
    if (stats.isDirectory()) {
      throw new Error(`The ${label} path is a directory`);
    }
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }

  const tempPath = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    await io.writeFile(tempPath, content, { mode });
    try {
      await io.rename(tempPath, target);
    } catch (error) {
      // Windows refuses to rename over an existing file.
      try {
        await io.unlink(target);
        await io.rename(tempPath, target);
      } catch {
        await io.unlink(tempPath).catch(() => undefined);
        throw error;
      }
    }
  } catch (error) {
    await io.unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

/**
 * Repairs an existing `openclaw.json` that was created before OpenClaw's first
 * boot (for example by managed capabilities or Star Memory seeding) and is
 * therefore missing mandatory local-gateway bootstrap fields (`gateway.mode`).
 *
 * - No-op when `openclaw.json` does not exist yet so fresh first-boot
 *   initialization continues to be owned by `seed-star-skills.mjs`.
 * - No-op when `gateway.mode` is already set, leaving existing user configs
 *   (including custom gateway settings or `sill-ensoul`) untouched.
 * - Refuses symlinks on both `openclaw.json` and `gateway-token`.
 */
export async function ensureManagedOpenClawBootstrapConfig(options: {
  dataDir: string;
  gatewayPort: number;
  io?: Partial<StarSupervisorFs>;
  randomBytes?: (size: number) => Buffer;
}): Promise<{ repaired: boolean }> {
  const io = resolveFs(options.io);
  const stateDir = join(options.dataDir, "openclaw");
  const configPath = join(stateDir, "openclaw.json");

  let configStats: StarStatLike;
  try {
    configStats = await io.lstat(configPath);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return { repaired: false };
    return { repaired: false };
  }
  if (configStats.isSymbolicLink() || !configStats.isFile()) {
    return { repaired: false };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(await io.readFile(configPath, "utf8"));
  } catch {
    return { repaired: false };
  }
  if (!isPlainObject(parsed)) {
    return { repaired: false };
  }

  const existingGateway = isPlainObject(parsed.gateway) ? parsed.gateway : null;
  const hasGatewayMode =
    existingGateway !== null &&
    typeof existingGateway.mode === "string" &&
    existingGateway.mode.trim().length > 0;
  if (hasGatewayMode) {
    return { repaired: false };
  }

  const nextConfig: Record<string, unknown> = { ...parsed };
  const gateway: Record<string, unknown> = existingGateway ? { ...existingGateway } : {};
  gateway.mode = "local";
  if (typeof gateway.bind !== "string" || !gateway.bind.trim()) {
    gateway.bind = "loopback";
  }
  const effectivePort =
    typeof gateway.port === "number" &&
    Number.isInteger(gateway.port) &&
    gateway.port > 0 &&
    gateway.port < 65536
      ? gateway.port
      : options.gatewayPort;
  gateway.port = effectivePort;

  const existingAuth = isPlainObject(gateway.auth) ? { ...gateway.auth } : {};
  if (typeof existingAuth.mode !== "string" || !existingAuth.mode.trim()) {
    existingAuth.mode = "token";
  }
  if (
    existingAuth.mode === "token" &&
    (typeof existingAuth.token !== "string" || !existingAuth.token.trim())
  ) {
    const tokenPath = join(stateDir, "gateway-token");
    let token = "";
    try {
      const tokenStats = await io.lstat(tokenPath);
      if (tokenStats.isSymbolicLink()) {
        return { repaired: false };
      }
      if (tokenStats.isFile()) {
        token = (await io.readFile(tokenPath, "utf8")).trim();
      }
    } catch (error) {
      if (errorCode(error) !== "ENOENT") return { repaired: false };
    }
    if (!token) {
      await io.mkdir(stateDir, { recursive: true, mode: 0o700 });
      token = (options.randomBytes ?? nodeRandomBytes)(32).toString("hex");
      await writeTextAtomically(io, tokenPath, `${token}\n`, 0o600, "Star gateway token");
    }
    existingAuth.token = token;
  }
  gateway.auth = existingAuth;

  const controlUi = isPlainObject(gateway.controlUi) ? { ...gateway.controlUi } : {};
  if (!Array.isArray(controlUi.allowedOrigins)) {
    controlUi.allowedOrigins = [
      `http://127.0.0.1:${effectivePort}`,
      `http://localhost:${effectivePort}`,
    ];
  }
  const experimental = isPlainObject(controlUi.experimental)
    ? { ...controlUi.experimental }
    : {};
  if (experimental.customPlugins === undefined) {
    experimental.customPlugins = true;
  }
  controlUi.experimental = experimental;
  gateway.controlUi = controlUi;
  nextConfig.gateway = gateway;

  const agents = isPlainObject(nextConfig.agents) ? { ...nextConfig.agents } : {};
  const defaults = isPlainObject(agents.defaults) ? { ...agents.defaults } : {};
  if (typeof defaults.workspace !== "string" || !defaults.workspace.trim()) {
    defaults.workspace = join(stateDir, "workspace");
  }
  agents.defaults = defaults;
  nextConfig.agents = agents;

  await writeTextAtomically(
    io,
    configPath,
    `${JSON.stringify(nextConfig, null, 2)}\n`,
    0o600,
    "OpenClaw config",
  );
  return { repaired: true };
}

export type HostHandshakeResult =
  | { ok: true; browserUrl: string; starUiUrl?: string; setCookies: string[] }
  | { ok: false; fallbackToLogin: true };

function isLoopbackHttpUrl(url: URL): boolean {
  if (url.protocol !== "http:") return false;
  const host = url.hostname.toLowerCase();
  return host === "127.0.0.1" || host === "localhost";
}

/**
 * Validates an optional OpenClaw native console relative route (for example
 * `"/settings"`, `"/channels"`, `"/plugins"`). Rejects protocols, hosts,
 * backslashes, control characters, query/hash injection, and path traversal.
 */
export function validateNativeConsoleRoute(
  rawRoute: unknown,
): { ok: true; route: string | null } | { ok: false; error: string } {
  if (rawRoute === undefined || rawRoute === null) {
    return { ok: true, route: null };
  }
  if (typeof rawRoute !== "string") {
    return { ok: false, error: "Invalid native console route." };
  }
  const trimmed = rawRoute.trim();
  if (!trimmed) return { ok: true, route: null };
  if (
    CONTROL_CHARACTERS.test(trimmed) ||
    trimmed.includes("\\") ||
    trimmed.includes("://") ||
    trimmed.includes("?") ||
    trimmed.includes("#") ||
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//")
  ) {
    return { ok: false, error: "Invalid native console route." };
  }
  if (trimmed === "/") return { ok: true, route: "/" };
  const segments = trimmed.slice(1).split("/");
  for (const segment of segments) {
    if (
      !segment ||
      segment === "." ||
      segment === ".." ||
      !/^[A-Za-z0-9._-]+$/.test(segment)
    ) {
      return { ok: false, error: "Invalid native console route." };
    }
  }
  return { ok: true, route: trimmed };
}

/**
 * Applies a validated relative route pathname onto an authenticated loopback
 * OpenClaw native console URL while preserving its origin, query, and hash
 * token.
 */
export function buildNativeConsoleUrl(
  baseUrl: string,
  route?: string | null,
): string | null {
  if (typeof baseUrl !== "string" || !baseUrl.trim()) return null;
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return null;
  }
  if (!isLoopbackHttpUrl(parsed)) return null;
  const expectedOrigin = parsed.origin;
  if (route) {
    const validated = validateNativeConsoleRoute(route);
    if (!validated.ok) return null;
    if (validated.route) {
      parsed.pathname = validated.route;
    }
  }
  if (parsed.origin !== expectedOrigin || !isLoopbackHttpUrl(parsed)) {
    return null;
  }
  return parsed.toString();
}

function normalizeHandshakeOrigin(origin: string): string | null {
  try {
    const url = new URL(origin);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * Exchanges the host token for a workbench browser session. Older HelixHelm
 * builds without the endpoint answer 404/401/503, which falls back to the
 * normal local-account login instead of failing startup.
 */
export async function requestHostHandshake(
  workbenchOrigin: string,
  token: string,
  fetchImpl: StarFetch = defaultFetch,
  timeoutMs = DEFAULT_HANDSHAKE_TIMEOUT_MS,
  ownerIdentity?: StarOwnerIdentity,
): Promise<HostHandshakeResult> {
  const origin = normalizeHandshakeOrigin(workbenchOrigin);
  if (!origin || !token) return { ok: false, fallbackToLogin: true };

  const requestBody = ownerIdentity
    ? JSON.stringify({
        owner_identity: {
          user_id: ownerIdentity.userId,
          email: ownerIdentity.email,
          display_name: ownerIdentity.displayName,
        },
      })
    : "{}";

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`${origin}/api/local-auth/host-handshake`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: origin,
        "X-HelixHelm-Host-Token": token,
      },
      body: requestBody,
      signal: controller.signal,
    });
    if (
      response.status === 404 ||
      response.status === 401 ||
      response.status === 403 ||
      response.status === 503
    ) {
      return { ok: false, fallbackToLogin: true };
    }
    if (response.status < 200 || response.status >= 300) {
      return { ok: false, fallbackToLogin: true };
    }

    let body: Record<string, unknown> = {};
    if (response.json) {
      try {
        const parsed: unknown = await response.json();
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          body = parsed as Record<string, unknown>;
        }
      } catch {
        body = {};
      }
    }

    const rawBrowserUrl =
      typeof body.browser_url === "string"
        ? body.browser_url
        : typeof body.browserUrl === "string"
          ? body.browserUrl
          : typeof body.url === "string"
            ? body.url
            : origin;
    let browserUrl = origin;
    try {
      browserUrl = new URL(rawBrowserUrl, origin).toString();
    } catch {
      browserUrl = origin;
    }

    const rawStarUiUrl =
      typeof body.star_ui_url === "string"
        ? body.star_ui_url.trim()
        : typeof body.starUiUrl === "string"
          ? body.starUiUrl.trim()
          : "";
    let starUiUrl: string | undefined;
    if (rawStarUiUrl) {
      try {
        const resolved = new URL(rawStarUiUrl, origin);
        if (isLoopbackHttpUrl(resolved)) {
          starUiUrl = resolved.toString();
        }
      } catch {
        starUiUrl = undefined;
      }
    }

    const bodyCookies = Array.isArray(body.setCookies)
      ? body.setCookies.filter((value): value is string => typeof value === "string")
      : [];
    const headerCookies = response.headers?.getSetCookie?.() ?? [];
    const setCookies = headerCookies.length > 0 ? headerCookies : bodyCookies;

    return starUiUrl
      ? { ok: true, browserUrl, starUiUrl, setCookies }
      : { ok: true, browserUrl, setCookies };
  } catch {
    return { ok: false, fallbackToLogin: true };
  } finally {
    clearTimeout(timer);
  }
}

/* -------------------------------------------------------------------------- */
/* Managed runtime discovery and child environment                            */
/* -------------------------------------------------------------------------- */

export interface ManagedStarRuntime {
  instanceDir: string;
  currentDir: string;
  nodePath: string;
  openclawPath: string;
  workbenchPath: string;
  binDir: string;
}

async function firstFile(
  io: StarSupervisorFs,
  candidates: string[],
): Promise<string | null> {
  for (const candidate of candidates) {
    if (await isFile(io, candidate)) return candidate;
  }
  return null;
}

/**
 * Resolves the entry points recorded by Managed Star Runtime Layout Contract v1:
 * `<instanceDir>/current.json` → `<runtimeDir>/runtime-manifest.json`. Every
 * declared entry must be a real file inside the release directory; the layout
 * uses no symlinks so it also works on Windows without elevation.
 */
async function resolveManagedRuntimeFromPointer(
  io: StarSupervisorFs,
  instanceDir: string,
): Promise<ManagedStarRuntime | null> {
  const pointer = await readJson(io, join(instanceDir, "current.json"));
  if (!pointer || pointer.schemaVersion !== 1) return null;
  const runtimeDir = readString(pointer, "runtimeDir", "runtime_dir");
  if (!runtimeDir) return null;

  const manifestRaw = await readJson(io, join(runtimeDir, "runtime-manifest.json"));
  if (!manifestRaw) return null;
  const validated = validateStarRuntimeManifestFile(manifestRaw, runtimeDir);
  if (!validated) return null;

  for (const key of ["node", "gateway", "workbench"] as const) {
    const stats = await safeLstat(io, validated.entry[key]);
    if (!stats?.isFile()) return null;
  }

  return {
    instanceDir,
    currentDir: runtimeDir,
    nodePath: validated.entry.node,
    openclawPath: validated.entry.gateway,
    workbenchPath: validated.entry.workbench,
    binDir: dirname(validated.entry.node),
  };
}

/**
 * Resolves the managed runtime entry points. A Managed Star Runtime Layout
 * Contract v1 `current.json` wins; otherwise the legacy `current/` directory
 * lookup keeps older installs working unchanged.
 */
export async function resolveManagedStarRuntime(
  instanceDir: string,
  ioOverride?: Partial<StarSupervisorFs>,
  platform: NodeJS.Platform = process.platform,
): Promise<ManagedStarRuntime | null> {
  const io = resolveFs(ioOverride);
  const fromPointer = await resolveManagedRuntimeFromPointer(io, instanceDir);
  if (fromPointer) return fromPointer;

  const currentDir = join(instanceDir, "current");
  const exe = (name: string): string[] => [
    join(currentDir, name),
    join(currentDir, "bin", name),
    ...(platform === "win32" ? [join(currentDir, `${name}.exe`)] : []),
  ];

  const nodePath = await firstFile(io, [
    ...exe("node"),
    ...(platform === "win32" ? [join(currentDir, "node.exe")] : []),
  ]);
  const openclawPath = await firstFile(io, [
    ...exe("openclaw"),
    join(currentDir, "openclaw", "bin", "openclaw"),
  ]);
  const workbenchPath = await firstFile(io, [
    ...exe("workbench"),
    join(currentDir, "workbench", "workbench"),
  ]);

  if (!nodePath || !openclawPath || !workbenchPath) return null;
  return {
    instanceDir,
    currentDir,
    nodePath,
    openclawPath,
    workbenchPath,
    binDir: dirname(nodePath),
  };
}

export interface StarPorts {
  workbenchPort: number;
  gatewayPort: number;
}

/** Reads persisted ports, falling back to the documented defaults. */
export async function readStarPorts(
  instanceDir: string,
  ioOverride?: Partial<StarSupervisorFs>,
): Promise<StarPorts> {
  const io = resolveFs(ioOverride);
  const portsFile = await readJson(io, join(instanceDir, "config", "ports.json"));
  const instance = await readJson(io, join(instanceDir, "config", "instance.json"));
  const current = await readJson(io, join(instanceDir, "current.json"));
  const nested = nestedPorts(current);
  const instancePorts = nestedPorts(instance);
  return {
    workbenchPort:
      readPort(portsFile, "workbench", "workbenchPort", "workbench_port") ??
      readPort(instancePorts, "workbench", "workbenchPort", "workbench_port") ??
      readPort(instance, "workbench", "workbenchPort", "workbench_port") ??
      readPort(current, "workbench", "workbenchPort") ??
      readPort(nested, "workbench", "workbenchPort") ??
      DEFAULT_WORKBENCH_PORT,
    gatewayPort:
      readPort(portsFile, "gateway", "gatewayPort", "gateway_port") ??
      readPort(instancePorts, "gateway", "gatewayPort", "gateway_port") ??
      readPort(instance, "gateway", "gatewayPort", "gateway_port") ??
      readPort(current, "gateway", "gatewayPort") ??
      readPort(nested, "gateway", "gatewayPort") ??
      DEFAULT_GATEWAY_PORT,
  };
}

export interface BuildStarChildEnvOptions {
  runtime: Pick<ManagedStarRuntime, "currentDir" | "binDir">;
  instanceDir: string;
  dataDir: string;
  tokenFile: string;
  gatewayPort: number;
  workbenchPort: number;
  platform: NodeJS.Platform;
  baseEnv?: Record<string, string | undefined>;
  /** Included only when the file exists; the caller verifies it. */
  caCertPath?: string | null;
  /** Managed-Star bridge to the unified CLI credentials, when present. */
  multicaIntegrationPath?: string | null;
  /** Optional path to the bayclaw-netd loopback proxy endpoint JSON file. */
  bayclawProxyFile?: string | null;
}

/** Builds the isolated, proxy-free environment for gateway and workbench. */
export function buildStarChildEnv(
  options: BuildStarChildEnvOptions,
): NodeJS.ProcessEnv {
  const base = options.baseEnv ?? process.env;
  const env: NodeJS.ProcessEnv = { ...base };
  env.OPENCLAW_PATH_BOOTSTRAPPED = "1";
  env.NO_PROXY = "127.0.0.1,localhost,::1";
  env.no_proxy = "127.0.0.1,localhost,::1";
  if (options.caCertPath) {
    env.SSL_CERT_FILE = options.caCertPath;
    env.NODE_EXTRA_CA_CERTS = options.caCertPath;
  }
  env.HELIXHELM_HOST_TOKEN_FILE = options.tokenFile;
  env.HELIXHELM_INSTANCE_DIR = options.instanceDir;
  env.HELIXHELM_DATA_DIR = options.dataDir;
  env.HELIXHELM_GATEWAY_PORT = String(options.gatewayPort);
  env.HELIXHELM_WORKBENCH_PORT = String(options.workbenchPort);

  // Exact variables the HelixHelm native index reads.
  const openclawStateDir = join(options.dataDir, "openclaw");
  env.HELIXHELM_ENGINE = "openclaw";
  env.HELIXHELM_OPENCLAW_TOKEN_FILE = join(openclawStateDir, "gateway-token");
  env.HELIXHELM_OPENCLAW_AGENT_ID = "main";
  env.HELIXHELM_UI_MODE = "control-ui";
  env.HELIXHELM_ENVIRONMENT = "production";
  env.HELIXHELM_PORT = String(options.workbenchPort);
  env.HELIXHELM_OPENCLAW_URL = `ws://127.0.0.1:${options.gatewayPort}`;
  env.HELIXHELM_CONTROL_URL = `http://127.0.0.1:${options.gatewayPort}/`;
  env.HELIXHELM_LOCAL_ACCOUNT_FILE = join(
    options.dataDir,
    "private",
    "local-account.json",
  );
  env.HELIXHELM_LOCAL_DASHBOARD_CONFIG = join(
    options.dataDir,
    "private",
    "local-dashboard.json",
  );
  env.HELIXHELM_INSTANCE_HOME = options.instanceDir;
  env.OPENCLAW_STATE_DIR = openclawStateDir;
  if (options.multicaIntegrationPath) {
    env.HELIXHELM_MULTICA_CONFIG = options.multicaIntegrationPath;
  }
  if (options.bayclawProxyFile) {
    env.HELIXHELM_BAYCLAW_PROXY_FILE = options.bayclawProxyFile;
  }

  const delimiter = options.platform === "win32" ? ";" : ":";
  const existingPath = env.PATH ?? env.Path ?? "";
  env.PATH = existingPath
    ? `${options.runtime.binDir}${delimiter}${existingPath}`
    : options.runtime.binDir;
  return env;
}

export interface StarSpawnPlan {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export interface StarSpawnPlans {
  gateway: StarSpawnPlan;
  workbench: StarSpawnPlan;
}

function isNodeScriptEntry(target: string): boolean {
  const lower = target.toLowerCase();
  return lower.endsWith(".mjs") || lower.endsWith(".js");
}

/**
 * Explicit argv plans; no shell string is ever assembled. A `.mjs`/`.js`
 * launcher is executed with the bundled Node binary, while native entry points
 * keep their historical `gateway` argument.
 */
export function buildStarSpawnPlans(
  runtime: ManagedStarRuntime,
  env: NodeJS.ProcessEnv,
): StarSpawnPlans {
  const gatewayPlan: StarSpawnPlan = isNodeScriptEntry(runtime.openclawPath)
    ? {
        command: runtime.nodePath,
        args: [runtime.openclawPath],
        cwd: runtime.currentDir,
        env,
      }
    : {
        command: runtime.openclawPath,
        args: ["gateway"],
        cwd: runtime.currentDir,
        env,
      };
  const workbenchPlan: StarSpawnPlan = isNodeScriptEntry(runtime.workbenchPath)
    ? {
        command: runtime.nodePath,
        args: [runtime.workbenchPath],
        cwd: runtime.currentDir,
        env,
      }
    : {
        command: runtime.workbenchPath,
        args: [],
        cwd: runtime.currentDir,
        env,
      };
  return { gateway: gatewayPlan, workbench: workbenchPlan };
}

export interface StarHealthOptions {
  fetchImpl: StarFetch;
  urls: readonly string[];
  timeoutMs: number;
  pollIntervalMs: number;
  sleep: (ms: number) => Promise<void>;
  now?: () => number;
  shouldAbort?: () => boolean;
}

/** Polls each candidate URL until one answers, the child exits, or the deadline passes. */
export async function waitForStarHealth(
  options: StarHealthOptions,
): Promise<boolean> {
  const now = options.now ?? (() => Date.now());
  const deadline = now() + Math.max(0, options.timeoutMs);
  for (let attempt = 0; attempt < 10_000; attempt += 1) {
    if (options.shouldAbort?.()) return false;
    for (const url of options.urls) {
      if (options.shouldAbort?.()) return false;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), DEFAULT_PROBE_TIMEOUT_MS);
      try {
        const response = await options.fetchImpl(url, {
          method: "GET",
          signal: controller.signal,
        });
        if (typeof response?.status === "number") {
          if (url.endsWith("/readyz")) {
            if (response.status >= 200 && response.status < 300) return true;
            // OpenClaw answers 503 on /readyz while startup-sidecars / plugins
            // are still initializing; do not fall through to /healthz early.
            if (response.status === 503) break;
            // Older gateways without /readyz answer 404; fall through.
            continue;
          }
          return true;
        }
      } catch {
        // The service may still be booting; keep polling.
      } finally {
        clearTimeout(timer);
      }
    }
    if (options.shouldAbort?.() || now() >= deadline) return false;
    await options.sleep(Math.min(options.pollIntervalMs, deadline - now()));
  }
  return false;
}

/* -------------------------------------------------------------------------- */
/* Process supervision                                                        */
/* -------------------------------------------------------------------------- */

export interface StarChildProcess {
  pid?: number;
  exitCode: number | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  once(event: "exit", listener: () => void): unknown;
  once(event: "error", listener: (error: Error) => void): unknown;
}

export type StarSpawn = (
  command: string,
  args: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    stdio?: "ignore" | "pipe";
    windowsHide?: boolean;
    detached?: boolean;
  },
) => StarChildProcess;

export type StarKillTree = (
  pid: number,
  options: { platform: NodeJS.Platform; force: boolean; signal?: NodeJS.Signals },
) => Promise<void> | void;

export type StarExecFile = (
  file: string,
  args: string[],
  callback: (error: Error | null) => void,
) => void;

const defaultExecFile: StarExecFile = (file, args, callback) => {
  nodeExecFile(file, args, { windowsHide: true }, (error) => callback(error ?? null));
};

const defaultSpawn: StarSpawn = (command, args, options) =>
  nodeSpawn(command, args, options) as unknown as StarChildProcess;

/**
 * Force-kills a process tree: the process group led by `pid` on POSIX (Star
 * children are spawned as group leaders, so this reaches the OpenClaw gateway
 * behind its launcher), `taskkill /T /F` on Windows.
 */
export async function forceKillProcessTree(
  pid: number,
  options: {
    platform: NodeJS.Platform;
    signal?: NodeJS.Signals;
    execFileImpl?: StarExecFile;
    killImpl?: (pid: number, signal: NodeJS.Signals) => void;
  },
): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (options.platform === "win32") {
    const execFileImpl = options.execFileImpl ?? defaultExecFile;
    await new Promise<void>((resolve, reject) => {
      execFileImpl("taskkill", ["/PID", String(pid), "/T", "/F"], (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
    return;
  }
  const kill = options.killImpl ?? ((target: number, signal: NodeJS.Signals) => process.kill(target, signal));
  const signal = options.signal ?? "SIGKILL";
  try {
    kill(-pid, signal);
    return;
  } catch (error) {
    if (errorCode(error) !== "ESRCH") throw error;
  }
  // Not a group leader (or the group is already gone): kill the process itself.
  try {
    kill(pid, signal);
  } catch (error) {
    if (errorCode(error) !== "ESRCH") throw error;
  }
}

export interface StarSafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(value: string): Buffer;
  decryptString(value: Buffer): string;
}

export interface StarSupervisorOptions {
  onStatusChange?: (status: StarRuntimeStatus) => void;
  fs?: Partial<StarSupervisorFs>;
  spawn?: StarSpawn;
  fetchImpl?: StarFetch;
  platform?: NodeJS.Platform;
  homeDir?: string;
  localAppDataDir?: string;
  userDataDir?: string;
  /** Optional path to the bayclaw-netd loopback proxy endpoint JSON file. */
  bayclawProxyFile?: string | null;
  env?: Record<string, string | undefined>;
  killTree?: StarKillTree;
  execFileImpl?: StarExecFile;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  randomBytes?: (size: number) => Buffer;
  detectInstance?: typeof detectExistingHelixHelm;
  healthTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  healthPollIntervalMs?: number;
  stopTimeoutMs?: number;
  safeStorage?: StarSafeStorageLike;
  /**
   * Optional async hook executed right before spawning the managed gateway
   * child process so `openclaw.json` reflects the latest loopback AI proxy
   * port/token and managed capabilities overlay on first boot.
   */
  beforeStartManagedRuntime?: () => Promise<void>;
}

interface OwnedChild {
  role: "gateway" | "workbench";
  child: StarChildProcess;
}

const sleepDefault = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function normalizeStarConfig(star: StarConfig | undefined): StarConfig {
  return {
    enabled: star?.enabled === true,
    mode: star?.mode === "attached" || star?.mode === "remote" ? star.mode : "local",
    defaultLanding:
      star?.defaultLanding === "bayclaw" || star?.defaultLanding === "last"
        ? star.defaultLanding
        : "star",
    ...(star?.instanceDir ? { instanceDir: star.instanceDir } : {}),
    ...(star?.remoteUrl ? { remoteUrl: star.remoteUrl } : {}),
    ...(star?.runtimeManifestPath
      ? { runtimeManifestPath: star.runtimeManifestPath }
      : {}),
  };
}

/**
 * Owns the Star lifecycle: remote attach, external attach, and managed
 * gateway/workbench processes. Every side effect is injectable so tests never
 * launch Electron or a real user runtime.
 */
export class StarSupervisor {
  private readonly onStatusChange?: (status: StarRuntimeStatus) => void;
  private readonly io: StarSupervisorFs;
  private readonly spawn: StarSpawn;
  private readonly fetchImpl: StarFetch;
  private readonly platform: NodeJS.Platform;
  private readonly homeDir: string;
  private readonly localAppDataDir?: string;
  private readonly bayclawProxyFile?: string | null;
  private readonly env: Record<string, string | undefined>;
  private readonly killTree: StarKillTree;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly randomBytes: (size: number) => Buffer;
  private readonly detectInstance: typeof detectExistingHelixHelm;
  private readonly healthTimeoutMs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly healthPollIntervalMs: number;
  private readonly stopTimeoutMs: number;
  private readonly beforeStartManagedRuntime?: () => Promise<void>;

  private status: StarRuntimeStatus = {
    state: "stopped",
    mode: "local",
    entryUrl: null,
    workbenchPort: null,
    gatewayPort: null,
    instanceId: null,
    version: null,
  };
  private owned: OwnedChild[] = [];
  private activeInstanceDir: string | null = null;
  private hostAuthToken: string | null = null;
  private bayclawServerUrl = "";
  private stopping = false;

  constructor(options: StarSupervisorOptions = {}) {
    this.onStatusChange = options.onStatusChange;
    this.io = resolveFs(options.fs);
    this.spawn = options.spawn ?? defaultSpawn;
    this.fetchImpl = options.fetchImpl ?? defaultFetch;
    this.platform = options.platform ?? process.platform;
    this.homeDir = options.homeDir ?? homedir();
    this.localAppDataDir = options.localAppDataDir;
    this.bayclawProxyFile = options.bayclawProxyFile;
    this.env = options.env ?? process.env;
    this.killTree = options.killTree ?? ((pid, killOptions) =>
      forceKillProcessTree(pid, {
        platform: killOptions.platform,
        ...(killOptions.signal ? { signal: killOptions.signal } : {}),
        ...(options.execFileImpl ? { execFileImpl: options.execFileImpl } : {}),
      }));
    this.sleep = options.sleep ?? sleepDefault;
    this.now = options.now ?? (() => Date.now());
    this.randomBytes = options.randomBytes ?? nodeRandomBytes;
    this.detectInstance = options.detectInstance ?? detectExistingHelixHelm;
    this.healthTimeoutMs =
      options.healthTimeoutMs ??
      (this.platform === "win32"
        ? DEFAULT_WIN32_HEALTH_TIMEOUT_MS
        : DEFAULT_HEALTH_TIMEOUT_MS);
    this.handshakeTimeoutMs =
      options.handshakeTimeoutMs ??
      (this.platform === "win32"
        ? DEFAULT_WIN32_HANDSHAKE_TIMEOUT_MS
        : DEFAULT_HANDSHAKE_TIMEOUT_MS);
    this.healthPollIntervalMs =
      options.healthPollIntervalMs ?? DEFAULT_HEALTH_POLL_INTERVAL_MS;
    this.stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
    this.beforeStartManagedRuntime = options.beforeStartManagedRuntime;
    // Accepted for the view-manager handshake contract; the token is exchanged
    // through the 0600 file so the child never receives it on the command line.
    void options.safeStorage;
  }

  getStatus(): StarRuntimeStatus {
    return { ...this.status };
  }

  getInstanceDir(): string | null {
    return this.activeInstanceDir;
  }

  /**
   * The managed-instance handshake token, present only after a successful
   * `local` start. The window uses it to exchange for a browser session; the
   * raw token never reaches a renderer.
   */
  getHostAuthToken(): string | null {
    return this.hostAuthToken;
  }

  /**
   * Re-runs the host handshake with the unified account identity so the
   * managed Star workbench needs no second login. Only a managed local runtime
   * that is running with a live host token can accept it.
   */
  async syncOwnerIdentity(
    ownerIdentity: StarOwnerIdentity,
  ): Promise<HostHandshakeResult> {
    if (
      this.status.mode !== "local" ||
      this.status.workbenchPort === null ||
      !this.hostAuthToken
    ) {
      return { ok: false, fallbackToLogin: true };
    }
    return requestHostHandshake(
      `http://127.0.0.1:${this.status.workbenchPort}`,
      this.hostAuthToken,
      this.fetchImpl,
      this.handshakeTimeoutMs,
      ownerIdentity,
    );
  }

  private setStatus(patch: Partial<StarRuntimeStatus>): StarRuntimeStatus {
    const next = { ...this.status, ...patch };
    if (next.error === undefined) delete next.error;
    this.status = next;
    this.onStatusChange?.({ ...this.status });
    return this.getStatus();
  }

  private attach(
    mode: StarMode,
    info: Awaited<ReturnType<typeof detectExistingHelixHelm>>,
  ): StarRuntimeStatus {
    this.activeInstanceDir = info.instanceDir;
    return this.setStatus({
      state: "running",
      mode,
      entryUrl: info.entryUrl,
      workbenchPort: info.workbenchPort,
      gatewayPort: info.gatewayPort,
      instanceId: info.instanceId,
      version: info.version,
      error: undefined,
    });
  }

  /** Starts or attaches Star according to the configured mode. */
  async start(
    starConfig: StarConfig | undefined,
    bayclawConfig: Pick<ShellConfig, "serverUrl">,
  ): Promise<StarRuntimeStatus> {
    const config = normalizeStarConfig(starConfig);
    this.bayclawServerUrl = bayclawConfig.serverUrl;
    this.hostAuthToken = null;
    this.setStatus({ mode: config.mode, error: undefined });

    if (config.mode === "remote") {
      const remoteUrl = normalizeServerUrl(config.remoteUrl ?? "");
      if (!remoteUrl) {
        return this.setStatus({
          state: "error",
          mode: "remote",
          entryUrl: null,
          workbenchPort: null,
          gatewayPort: null,
          instanceId: null,
          version: null,
          error:
            "Invalid Star remote URL: use https:// for a remote host, or http://localhost only.",
        });
      }
      this.activeInstanceDir = null;
      return this.setStatus({
        state: "running",
        mode: "remote",
        entryUrl: remoteUrl,
        workbenchPort: null,
        gatewayPort: null,
        instanceId: null,
        version: null,
        error: undefined,
      });
    }

    this.setStatus({ state: "starting" });
    const instanceDir =
      config.instanceDir ??
      (config.mode === "attached"
        ? resolveExistingHelixHelmDir({
            platform: this.platform,
            homeDir: this.homeDir,
            ...(this.localAppDataDir
              ? { localAppDataDir: this.localAppDataDir }
              : {}),
          })
        : resolveManagedStarDir({
            platform: this.platform,
            homeDir: this.homeDir,
            ...(this.localAppDataDir
              ? { localAppDataDir: this.localAppDataDir }
              : {}),
            ...(config.instanceDir ? { instanceDir: config.instanceDir } : {}),
          }));
    this.activeInstanceDir = instanceDir;

    let existing: Awaited<ReturnType<typeof detectExistingHelixHelm>>;
    try {
      existing = await this.detectInstance({
        platform: this.platform,
        homeDir: this.homeDir,
        instanceDir,
        ...(this.localAppDataDir
          ? { localAppDataDir: this.localAppDataDir }
          : {}),
        fetchImpl: this.fetchImpl,
      });
    } catch (error) {
      if (config.mode === "attached") {
        return this.setStatus({
          state: "degraded",
          mode: "attached",
          error: errorMessage(error),
        });
      }
      existing = {
        found: false,
        instanceDir,
        instanceId: null,
        version: null,
        workbenchPort: null,
        gatewayPort: null,
        running: false,
        entryUrl: null,
      };
    }

    if (existing.found && existing.running) {
      return this.attach(config.mode, existing);
    }

    if (config.mode === "attached") {
      return this.setStatus({
        state: "stopped",
        mode: "attached",
        entryUrl: null,
        workbenchPort: null,
        gatewayPort: null,
        instanceId: existing.instanceId,
        version: existing.version,
        error: "No running HelixHelm instance was found to attach to.",
      });
    }

    try {
      return await this.startManaged(instanceDir, existing);
    } catch (error) {
      await this.killOwnedChildren();
      this.hostAuthToken = null;
      return this.setStatus({
        state: "error",
        mode: "local",
        error: errorMessage(error),
      });
    }
  }

  private async startManaged(
    instanceDir: string,
    existing: Awaited<ReturnType<typeof detectExistingHelixHelm>>,
  ): Promise<StarRuntimeStatus> {
    const runtime = await resolveManagedStarRuntime(
      instanceDir,
      this.io,
      this.platform,
    );
    if (!runtime) {
      return this.setStatus({
        state: "not_installed",
        mode: "local",
        entryUrl: null,
        workbenchPort: null,
        gatewayPort: null,
        instanceId: existing.instanceId,
        version: existing.version,
      });
    }

    const ports = await readStarPorts(instanceDir, this.io);
    const token = generateHostAuthToken(this.randomBytes);
    const tokenFile = await writeHostAuthToken(
      join(instanceDir, "private"),
      token,
      this.io,
    );
    this.hostAuthToken = token;
    const caCertPath = join(
      this.homeDir,
      ".multica",
      "certs",
      "bayclaw-ca.pem",
    );
    const caCertExists = await isFile(this.io, caCertPath);

    const dataDir = resolveManagedStarDataDir({
      platform: this.platform,
      homeDir: this.homeDir,
      ...(this.localAppDataDir
        ? { localAppDataDir: this.localAppDataDir }
        : {}),
      instanceDir,
    });
    const multicaIntegrationPath = join(
      dataDir,
      "private",
      "multica-integration.json",
    );
    const hasMulticaIntegration = await isFile(this.io, multicaIntegrationPath);

    const env = buildStarChildEnv({
      runtime,
      instanceDir,
      dataDir,
      tokenFile,
      gatewayPort: ports.gatewayPort,
      workbenchPort: ports.workbenchPort,
      platform: this.platform,
      baseEnv: this.env,
      ...(caCertExists ? { caCertPath } : {}),
      ...(hasMulticaIntegration ? { multicaIntegrationPath } : {}),
      ...(this.bayclawProxyFile ? { bayclawProxyFile: this.bayclawProxyFile } : {}),
    });
    const plans = buildStarSpawnPlans(runtime, env);

    const spawnChild = (
      plan: StarSpawnPlan,
      role: OwnedChild["role"],
    ): StarChildProcess => {
      const child = this.spawn(plan.command, plan.args, {
        cwd: plan.cwd,
        env: plan.env,
        stdio: "ignore",
        windowsHide: true,
        // A process group per child lets a forced stop reach the gateway the
        // launcher starts; otherwise it outlives the launcher, keeps the port
        // and state directory, and the next start reports a dead runtime.
        detached: this.platform !== "win32",
      });
      this.owned.push({ role, child });
      return child;
    };

    if (this.beforeStartManagedRuntime) {
      await this.beforeStartManagedRuntime();
    }

    await ensureManagedOpenClawBootstrapConfig({
      dataDir,
      gatewayPort: ports.gatewayPort,
      io: this.io,
      randomBytes: this.randomBytes,
    });

    const gatewayChild = spawnChild(plans.gateway, "gateway");
    let gatewayExited = gatewayChild.exitCode !== null;
    gatewayChild.once("exit", () => {
      gatewayExited = true;
    });
    const gatewayHealthy = await waitForStarHealth({
      fetchImpl: this.fetchImpl,
      urls: [
        `http://127.0.0.1:${ports.gatewayPort}/readyz`,
        `http://127.0.0.1:${ports.gatewayPort}/healthz`,
        `http://127.0.0.1:${ports.gatewayPort}/`,
        `http://127.0.0.1:${ports.gatewayPort}/health`,
      ],
      timeoutMs: this.healthTimeoutMs,
      pollIntervalMs: this.healthPollIntervalMs,
      sleep: this.sleep,
      now: this.now,
      shouldAbort: () => gatewayExited || gatewayChild.exitCode !== null,
    });
    if (!gatewayHealthy) {
      throw new Error("Star gateway did not become healthy.");
    }

    const workbenchChild = spawnChild(plans.workbench, "workbench");
    let workbenchExited = workbenchChild.exitCode !== null;
    workbenchChild.once("exit", () => {
      workbenchExited = true;
    });
    const workbenchOrigin = `http://127.0.0.1:${ports.workbenchPort}`;
    const workbenchHealthy = await waitForStarHealth({
      fetchImpl: this.fetchImpl,
      urls: [
        `${workbenchOrigin}/api/native/navigation`,
        `${workbenchOrigin}/login`,
      ],
      timeoutMs: this.healthTimeoutMs,
      pollIntervalMs: this.healthPollIntervalMs,
      sleep: this.sleep,
      now: this.now,
      shouldAbort: () => workbenchExited || workbenchChild.exitCode !== null,
    });
    if (!workbenchHealthy) {
      throw new Error("Star workbench did not become healthy.");
    }

    const handshake = await requestHostHandshake(
      workbenchOrigin,
      token,
      this.fetchImpl,
      this.handshakeTimeoutMs,
    );
    const entryUrl = handshake.ok
      ? (handshake.starUiUrl ?? handshake.browserUrl)
      : workbenchOrigin;

    this.setStatus({
      state: "running",
      mode: "local",
      entryUrl,
      workbenchPort: ports.workbenchPort,
      gatewayPort: ports.gatewayPort,
      instanceId: existing.instanceId,
      version: existing.version,
      error: undefined,
    });
    return this.getStatus();
  }

  /**
   * Stops only processes this supervisor spawned. An attached or remote Star
   * is detached without touching the external processes.
   */
  async stop(options: { timeoutMs?: number } = {}): Promise<StarRuntimeStatus> {
    const timeoutMs = options.timeoutMs ?? this.stopTimeoutMs;
    const children = [...this.owned].reverse();
    this.owned = [];
    this.hostAuthToken = null;

    if (this.status.mode === "attached" || this.status.mode === "remote" || children.length === 0) {
      return this.setStatus({
        state: "stopped",
        entryUrl: null,
        workbenchPort: null,
        gatewayPort: null,
        error: undefined,
      });
    }

    this.stopping = true;
    this.setStatus({ state: "stopping", error: undefined });

    if (this.platform === "win32") {
      // On Windows, child.kill("SIGTERM") terminates only the direct launcher
      // via TerminateProcess, skipping its SIGTERM handler and leaving
      // grandchildren (such as the OpenClaw gateway) orphaned on the port.
      // Tear down the full process tree directly while the parent link exists.
      for (const { child } of children) {
        if (child.exitCode !== null) continue;
        try {
          if (typeof child.pid === "number") {
            await this.killTree(child.pid, {
              platform: this.platform,
              force: true,
              signal: "SIGKILL",
            });
          } else {
            child.kill("SIGKILL");
          }
        } catch {
          // The process may have exited between the check and the kill.
        }
      }
    } else {
      for (const { child } of children) {
        if (child.exitCode !== null) continue;
        try {
          child.kill("SIGTERM");
        } catch {
          // Already gone.
        }
      }

      const deadline = this.now() + Math.max(0, timeoutMs);
      for (;;) {
        if (children.every(({ child }) => child.exitCode !== null)) break;
        if (this.now() >= deadline) break;
        await this.sleep(Math.min(50, Math.max(1, deadline - this.now())));
      }

      for (const { child } of children) {
        if (child.exitCode !== null) continue;
        if (typeof child.pid === "number") {
          try {
            await this.killTree(child.pid, {
              platform: this.platform,
              force: true,
              signal: "SIGKILL",
            });
          } catch {
            // The process may have exited between the check and the kill.
          }
        }
      }
    }

    await this.removeRefreshLock();
    this.stopping = false;
    return this.setStatus({
      state: "stopped",
      entryUrl: null,
      workbenchPort: null,
      gatewayPort: null,
      error: undefined,
    });
  }

  private async killOwnedChildren(): Promise<void> {
    const children = [...this.owned].reverse();
    this.owned = [];
    for (const { child } of children) {
      if (child.exitCode !== null) continue;
      try {
        if (typeof child.pid === "number") {
          await this.killTree(child.pid, {
            platform: this.platform,
            force: true,
            signal: "SIGKILL",
          });
        } else {
          child.kill("SIGKILL");
        }
      } catch {
        // Best effort during startup rollback.
      }
    }
  }

  private async removeRefreshLock(): Promise<void> {
    if (!this.activeInstanceDir) return;
    await this.io
      .unlink(join(this.activeInstanceDir, "refresh.lock"))
      .catch(() => undefined);
  }

  /** True while process teardown is in progress; used by the view manager. */
  isStopping(): boolean {
    return this.stopping;
  }

  /** Navigation policy inputs for the current Star view. */
  getNavigationOptions(): StarNavigationOptions {
    const origins: string[] = [];
    if (this.status.workbenchPort !== null) {
      origins.push(`http://127.0.0.1:${this.status.workbenchPort}`);
    }
    if (this.status.gatewayPort !== null) {
      origins.push(`http://127.0.0.1:${this.status.gatewayPort}`);
    }
    if (this.status.mode === "remote" && this.status.entryUrl) {
      try {
        origins.push(new URL(this.status.entryUrl).origin);
      } catch {
        // Ignore an unparsable entry URL.
      }
    }
    return { starOrigins: origins, bayclawServerUrl: this.bayclawServerUrl };
  }
}
