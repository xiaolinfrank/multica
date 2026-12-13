import { execFile as nodeExecFile, spawn as nodeSpawn } from "node:child_process";
import { createHash, randomBytes as nodeRandomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { stripVTControlCharacters } from "node:util";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type {
  ShellConfig,
  StarConfig,
  StarMode,
  StarOwnerIdentity,
  StarRuntimeStatus,
  UnifiedAuthStarHandshakeReason,
} from "../shared/types";
import { isSameServerOrigin, normalizeServerUrl } from "../shared/url-protocol";
import { isSafeExternalUrl } from "./window-security";
import { validateStarRuntimeManifestFile } from "./star-runtime-installer";

export const STAR_HOST_TOKEN_FILE = "desktop-host-token";
export const STAR_MANAGED_PIDS_FILE = "managed-pids.json";
export const DEFAULT_WORKBENCH_PORT = 4317;
export const DEFAULT_GATEWAY_PORT = 19889;
export const DEFAULT_PROBE_TIMEOUT_MS = 2500;
export const DEFAULT_HEALTH_TIMEOUT_MS = 90_000;
export const DEFAULT_WIN32_HEALTH_TIMEOUT_MS = 300_000;
// Plugin discovery may take several minutes on a cold Windows installation.
export const DEFAULT_WIN32_GATEWAY_TIMEOUT_MS = 420_000;
// Allow the workbench to finish its dashboard launch and return the session.
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 35_000;
export const DEFAULT_WIN32_HANDSHAKE_TIMEOUT_MS = 65_000;
export const DEFAULT_HEALTH_POLL_INTERVAL_MS = 250;
export const DEFAULT_STOP_TIMEOUT_MS = 8_000;

function handshakeTimeoutFor(platform: NodeJS.Platform): number {
  return platform === "win32" ? DEFAULT_WIN32_HANDSHAKE_TIMEOUT_MS : DEFAULT_HANDSHAKE_TIMEOUT_MS;
}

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
    redirect?: RequestRedirect;
  },
) => Promise<StarFetchResponse>;

const defaultFetch: StarFetch = (url, init) =>
  fetch(url, init as RequestInit) as unknown as Promise<StarFetchResponse>;

async function abortable<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  let onAbort: () => void = () => undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(signal.reason);
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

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
  probe?: boolean;
  signal?: AbortSignal;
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
  lifecycleSignal?: AbortSignal,
): Promise<boolean> {
  const controller = new AbortController();
  const signal = lifecycleSignal
    ? AbortSignal.any([controller.signal, lifecycleSignal])
    : controller.signal;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    signal.throwIfAborted();
    const response = await abortable(fetchImpl(url, { method: "GET", signal }), signal);
    return !signal.aborted && typeof response?.status === "number";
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
  if (workbenchPort !== null && options.probe !== false) {
    const origin = `http://127.0.0.1:${workbenchPort}`;
    const timeoutMs =
      typeof options.timeoutMs === "number" && options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_PROBE_TIMEOUT_MS;
    const fetchImpl = options.fetchImpl ?? defaultFetch;
    running =
      (await probeStarUrl(`${origin}/api/native/navigation`, fetchImpl, timeoutMs, options.signal)) ||
      (await probeStarUrl(`${origin}/login`, fetchImpl, timeoutMs, options.signal));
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

export { bayclawAliasOrigins } from "./bayclaw-links";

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
  | {
      ok: true;
      browserUrl: string;
      starUiUrl?: string;
      setCookies: string[];
      ownerIdentitySynced?: boolean;
    }
  | {
      ok: false;
      fallbackToLogin: true;
      reason: UnifiedAuthStarHandshakeReason;
    };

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

function handshakeFailure(
  reason: UnifiedAuthStarHandshakeReason,
): HostHandshakeResult {
  return { ok: false, fallbackToLogin: true, reason };
}

function handshakeFailureReasonForStatus(
  status: number,
): UnifiedAuthStarHandshakeReason {
  if (status === 401 || status === 403) return "unauthorized";
  if (status === 404) return "unsupported";
  if (status === 400) return "invalid_identity";
  if (status === 429) return "busy";
  if (status === 503) return "gateway";
  return "unknown";
}

/**
 * Exchanges the host token for a workbench browser session. Failures fall back
 * to the normal local-account login with a safe category code instead of
 * forwarding raw response text or credentials.
 */
export async function requestHostHandshake(
  workbenchOrigin: string,
  token: string,
  fetchImpl: StarFetch = defaultFetch,
  timeoutMs = handshakeTimeoutFor(process.platform),
  ownerIdentity?: StarOwnerIdentity,
  lifecycleSignal?: AbortSignal,
): Promise<HostHandshakeResult> {
  const origin = normalizeHandshakeOrigin(workbenchOrigin);
  if (!origin) return handshakeFailure("unavailable");
  if (!token.trim()) return handshakeFailure("missing_token");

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
  const signal = lifecycleSignal
    ? AbortSignal.any([controller.signal, lifecycleSignal])
    : controller.signal;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let failure: UnifiedAuthStarHandshakeReason = "network";
  try {
    signal.throwIfAborted();
    const response = await abortable(fetchImpl(`${origin}/api/local-auth/host-handshake`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: origin,
        "X-HelixHelm-Host-Token": token,
      },
      body: requestBody,
      signal,
    }), signal);
    if (response.status < 200 || response.status >= 300) {
      return handshakeFailure(handshakeFailureReasonForStatus(response.status));
    }

    failure = "invalid_response";
    if (!response.json) return handshakeFailure(failure);
    const body = await abortable(response.json(), signal);
    if (!isPlainObject(body) || (body.ok !== undefined && body.ok !== true)) {
      return handshakeFailure(failure);
    }

    // Older workbenches return the session without an identity acknowledgement.
    const acknowledged = "owner_identity_synced" in body ? body.owner_identity_synced : body.ownerIdentitySynced;
    const ownerIdentitySynced = ownerIdentity ? acknowledged : undefined;
    if (ownerIdentitySynced !== undefined && typeof ownerIdentitySynced !== "boolean") {
      return handshakeFailure(failure);
    }

    const rawBrowserUrl = readString(body, "browser_url", "browserUrl", "url");
    const browserUrl = new URL(rawBrowserUrl ?? origin, origin).toString();
    const rawStarUiUrl = readString(body, "star_ui_url", "starUiUrl");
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
    if (body.account_initialized === true && !setCookies.length) return handshakeFailure("cookies");
    if (!rawBrowserUrl && !starUiUrl && !setCookies.length) return handshakeFailure(failure);
    signal.throwIfAborted();

    return {
      ok: true,
      browserUrl,
      ...(starUiUrl ? { starUiUrl } : {}),
      setCookies,
      ...(ownerIdentitySynced !== undefined ? { ownerIdentitySynced } : {}),
    };
  } catch {
    if (lifecycleSignal?.aborted) return handshakeFailure("unavailable");
    return handshakeFailure(controller.signal.aborted ? "timeout" : failure);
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
  // Prevent inherited Herdr terminal context from parenting independent tasks
  // dispatched by the managed Star runtime via `hc run`.
  delete env.HC_TERMINAL_ID;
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
  } else {
    delete env.HELIXHELM_MULTICA_CONFIG;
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
  signal?: AbortSignal;
}

/** Polls each candidate URL until one answers, the child exits, or the deadline passes. */
export async function waitForStarHealth(
  options: StarHealthOptions,
): Promise<boolean> {
  const now = options.now ?? (() => Date.now());
  const deadline = now() + Math.max(0, options.timeoutMs);
  const shouldAbort = () => options.signal?.aborted || options.shouldAbort?.();
  for (let attempt = 0; attempt < 10_000; attempt += 1) {
    for (const url of options.urls) {
      if (shouldAbort()) return false;
      const controller = new AbortController();
      const signal = options.signal
        ? AbortSignal.any([controller.signal, options.signal])
        : controller.signal;
      const remaining = deadline - now();
      const timer = setTimeout(() => controller.abort(), Math.max(1, Math.min(remaining, DEFAULT_PROBE_TIMEOUT_MS)));
      const probingReadiness = url.endsWith("/readyz");
      try {
        const response = await abortable(options.fetchImpl(url, { method: "GET", signal }), signal);
        if (shouldAbort()) return false;
        const status = response?.status;
        if (probingReadiness) {
          if (status >= 200 && status < 300) return true;
          // Only a missing readiness endpoint warrants probing legacy liveness routes.
          if (status !== 404) break;
        } else if (status >= 200 && status < 500) {
          return true;
        }
      } catch {
        // A busy gateway may time out on readiness but respond to liveness.
        if (probingReadiness) break;
      } finally {
        clearTimeout(timer);
      }
    }
    const remaining = deadline - now();
    if (shouldAbort() || remaining <= 0) return false;
    const pause = options.sleep(Math.min(options.pollIntervalMs, remaining));
    if (options.signal) {
      try {
        await abortable(pause, options.signal);
      } catch (error) {
        if (options.signal.aborted) return false;
        throw error;
      }
    } else {
      await pause;
    }
  }
  return false;
}

/* -------------------------------------------------------------------------- */
/* Process supervision                                                        */
/* -------------------------------------------------------------------------- */

export interface StarChildProcess {
  pid?: number;
  exitCode: number | null;
  signalCode?: NodeJS.Signals | null;
  stderr?: { on(event: "data", listener: (chunk: Buffer | string) => void): unknown } | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  once(event: "error", listener: (error: Error) => void): unknown;
}

export type StarSpawn = (
  command: string,
  args: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    stdio?: "ignore" | "pipe" | ["ignore", "ignore", "pipe"];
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
    force?: boolean;
  },
): Promise<void> {
  if (!isProcessPid(pid)) return;
  if (options.platform === "win32") {
    const execFileImpl = options.execFileImpl ?? defaultExecFile;
    await new Promise<void>((resolve, reject) => {
      const args = ["/PID", String(pid), "/T"];
      if (options.force !== false) args.push("/F");
      execFileImpl("taskkill", args, (error) => {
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
  inspectProcessCommand?: (pid: number) => Promise<string | null>;
  skipPortReleaseWait?: boolean;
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
  beforeStartManagedRuntime?: (dataDir: string, runtime: ManagedStarRuntime) => Promise<void>;
}

interface OwnedChild {
  role: "gateway" | "workbench";
  child: StarChildProcess;
  exit: AbortController;
  spawnError?: Error;
  captureStderr: boolean;
  stderr: string;
}

function isProcessPid(pid: unknown): pid is number {
  return typeof pid === "number" && Number.isInteger(pid) && pid > 1 && pid <= 0x7fffffff && pid !== process.pid;
}

function inspectPosixProcessCommand(pid: number): Promise<string | null> {
  return new Promise((resolve) => {
    nodeExecFile("ps", ["-p", String(pid), "-o", "command="], { timeout: 500 }, (error, stdout) => {
      resolve(error ? null : stdout.trim() || null);
    });
  });
}

function probeLoopbackPort(port: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ port, host: "127.0.0.1", signal });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", (error) => resolve(errorCode(error) !== "ECONNREFUSED"));
    socket.setTimeout(200, () => {
      socket.destroy();
      resolve(true);
    });
  });
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) !== "ESRCH";
  }
}

function ownedChildExited({ child, exit }: OwnedChild): boolean {
  return exit.signal.aborted || child.exitCode !== null || child.signalCode != null;
}

function cleanStartupStderr(text: string): string {
  return stripVTControlCharacters(text).replace(/[^\S\r\n]*\r\n/g, "\n").replace(/[^\S\r\n]*\r/g, "\n")
    .replace(/\p{Cc}/gu, (char) => char === "\n" ? "\n" : " ");
}

function startupFailure(owned: OwnedChild, timeoutMs: number): Error {
  const { role, child, exit, spawnError, stderr } = owned;
  const status = child.signalCode ?? child.exitCode ?? exit.signal.reason;
  const lastLine = cleanStartupStderr(stderr).split("\n").map((line) => line.trim()).filter(Boolean).at(-1);
  const summary = spawnError
    ? `could not start (${cleanStartupStderr(spawnError.message).replace(/\n/g, " ").slice(0, 240)})`
    : ownedChildExited(owned)
      ? `exited early (${typeof status === "number" ? `code ${status}` : `signal ${status}`})`
      : `did not become healthy within ${timeoutMs / 1000}s`;
  return new Error(`Star ${role} ${summary}${lastLine ? `: ${lastLine.slice(0, 240)}` : "."}`);
}

async function appendStartupLog(dataDir: string, children: readonly OwnedChild[]): Promise<void> {
  const text = children
    .flatMap(({ role, stderr }) => cleanStartupStderr(stderr).split("\n").filter((line) => line.trim())
      .map((line) => `[${role}] ${line}\n`))
    .join("");
  if (!text) return;
  const logDir = join(dataDir, "logs");
  await mkdir(logDir, { recursive: true, mode: 0o700 });
  const logPath = join(logDir, "star-runtime.log");
  const stats = await safeLstat(defaultFs, logPath);
  if (stats && !stats.isFile()) return;
  const flags = fsConstants.O_APPEND | fsConstants.O_CREAT | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW;
  const file = await open(logPath, flags, 0o600);
  try {
    const size = (await file.stat()).size;
    if (size + Buffer.byteLength(text) > 256 * 1024) await file.truncate(0);
    await file.writeFile(text);
  } finally {
    await file.close();
  }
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
  private readonly inspectProcessCommand: (pid: number) => Promise<string | null>;
  private readonly canInspectStaleProcessGroup: boolean;
  private readonly skipPortReleaseWait: boolean;
  private readonly writeStartupLog: boolean;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly randomBytes: (size: number) => Buffer;
  private readonly detectInstance: typeof detectExistingHelixHelm;
  private readonly healthTimeoutMs: number;
  private readonly gatewayTimeoutMs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly healthPollIntervalMs: number;
  private readonly stopTimeoutMs: number;
  private readonly beforeStartManagedRuntime?: (dataDir: string, runtime: ManagedStarRuntime) => Promise<void>;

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
  private lifecycleGen = 0;
  private lifecycleTail: Promise<void> = Promise.resolve();
  private lifecycleAbort = new AbortController();
  private activeInstanceDir: string | null = null;
  private hostAuthToken: string | null = null;
  private launchedMulticaIntegrationSha256: string | null | undefined = undefined;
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
        force: killOptions.force,
        ...(killOptions.signal ? { signal: killOptions.signal } : {}),
        ...(options.execFileImpl ? { execFileImpl: options.execFileImpl } : {}),
      }));
    this.inspectProcessCommand = options.inspectProcessCommand ??
      (this.platform === "win32" ? async () => null : inspectPosixProcessCommand);
    this.canInspectStaleProcessGroup = this.inspectProcessCommand === inspectPosixProcessCommand && !options.killTree;
    this.skipPortReleaseWait = options.skipPortReleaseWait ?? (options.fetchImpl !== undefined);
    this.writeStartupLog = options.fs === undefined;
    this.sleep = options.sleep ?? sleepDefault;
    this.now = options.now ?? (() => Date.now());
    this.randomBytes = options.randomBytes ?? nodeRandomBytes;
    this.detectInstance = options.detectInstance ?? detectExistingHelixHelm;
    this.healthTimeoutMs =
      options.healthTimeoutMs ??
      (this.platform === "win32"
        ? DEFAULT_WIN32_HEALTH_TIMEOUT_MS
        : DEFAULT_HEALTH_TIMEOUT_MS);
    this.gatewayTimeoutMs = options.healthTimeoutMs ??
      (this.platform === "win32" ? DEFAULT_WIN32_GATEWAY_TIMEOUT_MS : this.healthTimeoutMs);
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? handshakeTimeoutFor(this.platform);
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

  getLaunchedMulticaIntegrationSha256(): string | null | undefined {
    return this.launchedMulticaIntegrationSha256;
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
      this.status.state !== "running" ||
      this.status.mode !== "local" ||
      this.status.workbenchPort === null
    ) {
      return handshakeFailure("unavailable");
    }
    if (!this.hostAuthToken) {
      return handshakeFailure("missing_token");
    }
    return requestHostHandshake(
      `http://127.0.0.1:${this.status.workbenchPort}`,
      this.hostAuthToken,
      this.fetchImpl,
      this.handshakeTimeoutMs,
      ownerIdentity,
      this.lifecycleAbort.signal,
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

  private enqueueLifecycle<T>(fn: (gen: number, signal: AbortSignal) => Promise<T>): Promise<T> {
    const gen = ++this.lifecycleGen;
    const previous = this.lifecycleAbort;
    const controller = new AbortController();
    this.lifecycleAbort = controller;
    const pending = this.lifecycleTail.then(() => fn(gen, controller.signal));
    this.lifecycleTail = pending.then(() => undefined, () => undefined);
    previous.abort();
    return pending;
  }

  /** Starts or attaches Star according to the configured mode. */
  start(
    starConfig: StarConfig | undefined,
    bayclawConfig: Pick<ShellConfig, "serverUrl">,
  ): Promise<StarRuntimeStatus> {
    return this.enqueueLifecycle((gen, signal) => this.startSession(starConfig, bayclawConfig, gen, signal));
  }

  private async startSession(
    starConfig: StarConfig | undefined,
    bayclawConfig: Pick<ShellConfig, "serverUrl">,
    gen: number,
    signal: AbortSignal,
  ): Promise<StarRuntimeStatus> {
    if (gen !== this.lifecycleGen) return this.getStatus();
    this.launchedMulticaIntegrationSha256 = undefined;
    if (this.owned.length > 0) await this.stopOwnedChildren(this.owned, this.stopTimeoutMs);
    if (gen !== this.lifecycleGen) return this.getStatus();
    if (this.owned.length > 0) {
      this.hostAuthToken = null;
      return this.setStatus({ state: "error", error: "Star managed processes could not be stopped." });
    }
    const config = normalizeStarConfig(starConfig);
    this.bayclawServerUrl = bayclawConfig.serverUrl;
    this.hostAuthToken = null;
    this.setStatus({ mode: config.mode, error: undefined });
    if (gen !== this.lifecycleGen) return this.getStatus();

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
    if (gen !== this.lifecycleGen) return this.getStatus();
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

    const pidFile = join(instanceDir, "private", STAR_MANAGED_PIDS_FILE);
    const runtime = config.mode === "local"
      ? await resolveManagedStarRuntime(instanceDir, this.io, this.platform)
      : null;
    const managed = config.mode === "local" && (runtime !== null || await safeLstat(this.io, pidFile) !== null);
    if (gen !== this.lifecycleGen) return this.getStatus();

    let existing: ExistingHelixHelmInfo;
    try {
      existing = await abortable(this.detectInstance({
        platform: this.platform,
        homeDir: this.homeDir,
        instanceDir,
        ...(this.localAppDataDir
          ? { localAppDataDir: this.localAppDataDir }
          : {}),
        fs: this.io,
        fetchImpl: this.fetchImpl,
        probe: !managed,
        signal,
      }), signal);
    } catch (error) {
      if (gen !== this.lifecycleGen) return this.getStatus();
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

    if (gen !== this.lifecycleGen) return this.getStatus();
    if (!managed && existing.found && existing.running) {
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

    return this.startManaged(instanceDir, runtime, existing, gen, signal);
  }

  private async startManaged(
    instanceDir: string,
    runtime: ManagedStarRuntime | null,
    existing: ExistingHelixHelmInfo,
    gen: number,
    signal: AbortSignal,
  ): Promise<StarRuntimeStatus> {
    const localOwned: OwnedChild[] = [];
    const dataDir = resolveManagedStarDataDir({
      platform: this.platform,
      homeDir: this.homeDir,
      ...(this.localAppDataDir ? { localAppDataDir: this.localAppDataDir } : {}),
    });
    try {
      await this.cleanStaleManagedPids(instanceDir, signal);
      signal.throwIfAborted();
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

      const result = await this.launchManaged(runtime, dataDir, localOwned, signal);
      signal.throwIfAborted();
      this.hostAuthToken = result.token;
      this.launchedMulticaIntegrationSha256 = result.multicaIntegrationSha256;
      return this.setStatus({
        state: "running",
        mode: "local",
        entryUrl: result.entryUrl,
        ...result.ports,
        instanceId: existing.instanceId,
        version: existing.version,
        error: undefined,
      });
    } catch (error) {
      await this.stopOwnedChildren(localOwned, 0);
      if (gen !== this.lifecycleGen) return this.getStatus();
      this.hostAuthToken = null;
      this.launchedMulticaIntegrationSha256 = undefined;
      return this.setStatus({ state: "error", mode: "local", error: errorMessage(error) });
    } finally {
      for (const entry of localOwned) entry.captureStderr = false;
      if (this.writeStartupLog) await appendStartupLog(dataDir, localOwned).catch(() => undefined);
    }
  }

  private async launchManaged(
    runtime: ManagedStarRuntime,
    dataDir: string,
    localOwned: OwnedChild[],
    signal: AbortSignal,
  ): Promise<{ token: string; entryUrl: string; ports: StarPorts; multicaIntegrationSha256: string | null }> {
    const { instanceDir } = runtime;
    const ports = await readStarPorts(instanceDir, this.io);
    signal.throwIfAborted();
    const token = generateHostAuthToken(this.randomBytes);
    const tokenFile = await writeHostAuthToken(
      join(instanceDir, "private"),
      token,
      this.io,
    );
    signal.throwIfAborted();
    await this.waitForManagedPorts([ports.gatewayPort, ports.workbenchPort], signal);
    signal.throwIfAborted();
    if (this.beforeStartManagedRuntime) await this.beforeStartManagedRuntime(dataDir, runtime);
    signal.throwIfAborted();
    const caCertPath = join(
      this.homeDir,
      ".multica",
      "certs",
      "bayclaw-ca.pem",
    );
    const caCertExists = await isFile(this.io, caCertPath);

    const multicaIntegrationPath = join(
      dataDir,
      "private",
      "multica-integration.json",
    );
    const hasMulticaIntegration = await isFile(this.io, multicaIntegrationPath);
    const rawIntegration = hasMulticaIntegration
      ? await this.io.readFile(multicaIntegrationPath, "utf8").catch(() => null)
      : null;
    const multicaIntegrationSha256 = rawIntegration !== null
      ? createHash("sha256").update(rawIntegration, "utf8").digest("hex")
      : null;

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

    signal.throwIfAborted();

    await ensureManagedOpenClawBootstrapConfig({
      dataDir,
      gatewayPort: ports.gatewayPort,
      io: this.io,
      randomBytes: this.randomBytes,
    });

    signal.throwIfAborted();
    const gateway = this.spawnManagedChild(plans.gateway, "gateway", localOwned);
    await this.writeManagedPids(instanceDir, ports, localOwned);
    const gatewaySignal = AbortSignal.any([signal, gateway.exit.signal]);
    const gatewayHealthy = await waitForStarHealth({
      fetchImpl: this.fetchImpl,
      urls: [
        `http://127.0.0.1:${ports.gatewayPort}/readyz`,
        `http://127.0.0.1:${ports.gatewayPort}/healthz`,
        `http://127.0.0.1:${ports.gatewayPort}/`,
        `http://127.0.0.1:${ports.gatewayPort}/health`,
      ],
      timeoutMs: this.gatewayTimeoutMs,
      pollIntervalMs: this.healthPollIntervalMs,
      sleep: this.sleep,
      now: this.now,
      shouldAbort: () => ownedChildExited(gateway),
      signal: gatewaySignal,
    });
    signal.throwIfAborted();
    if (!gatewayHealthy || ownedChildExited(gateway)) throw startupFailure(gateway, this.gatewayTimeoutMs);

    await this.waitForManagedPorts([ports.workbenchPort], signal);
    signal.throwIfAborted();
    if (ownedChildExited(gateway)) throw startupFailure(gateway, this.gatewayTimeoutMs);
    const workbench = this.spawnManagedChild(plans.workbench, "workbench", localOwned);
    await this.writeManagedPids(instanceDir, ports, localOwned);
    const workbenchSignal = AbortSignal.any([gatewaySignal, workbench.exit.signal]);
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
      shouldAbort: () => ownedChildExited(gateway) || ownedChildExited(workbench),
      signal: workbenchSignal,
    });
    signal.throwIfAborted();
    if (ownedChildExited(gateway)) throw startupFailure(gateway, this.gatewayTimeoutMs);
    if (!workbenchHealthy || ownedChildExited(workbench)) throw startupFailure(workbench, this.healthTimeoutMs);

    const handshake = await requestHostHandshake(
      workbenchOrigin,
      token,
      this.fetchImpl,
      this.handshakeTimeoutMs,
      undefined,
      workbenchSignal,
    );
    signal.throwIfAborted();
    if (ownedChildExited(gateway)) throw startupFailure(gateway, this.gatewayTimeoutMs);
    if (ownedChildExited(workbench)) throw startupFailure(workbench, this.healthTimeoutMs);
    const entryUrl = handshake.ok
      ? (handshake.starUiUrl ?? handshake.browserUrl)
      : workbenchOrigin;
    return { entryUrl, token, ports, multicaIntegrationSha256 };
  }

  private spawnManagedChild(
    plan: StarSpawnPlan,
    role: OwnedChild["role"],
    localOwned: OwnedChild[],
  ): OwnedChild {
    const child = this.spawn(plan.command, plan.args, {
      cwd: plan.cwd,
      env: plan.env,
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
      // A process group per child lets teardown reach launcher descendants.
      detached: this.platform !== "win32",
    });
    const owned: OwnedChild = { role, child, exit: new AbortController(), captureStderr: true, stderr: "" };
    child.once("exit", (code, signal) => owned.exit.abort(code ?? signal ?? "unknown"));
    child.once("error", (error) => {
      owned.spawnError = error;
      owned.exit.abort(error);
    });
    child.stderr?.on("data", (chunk) => {
      if (!owned.captureStderr) return;
      const tail = typeof chunk === "string" ? chunk.slice(-2048) : chunk.subarray(-2048).toString();
      const text = cleanStartupStderr((owned.stderr + tail).slice(-2048));
      const lines = text.split("\n");
      const partial = lines.pop();
      owned.stderr = [...lines.filter((line) => line.trim()).slice(partial?.trim() ? -11 : -12), partial]
        .join("\n");
    });
    this.owned.push(owned);
    localOwned.push(owned);
    return owned;
  }

  private async writeManagedPids(instanceDir: string, ports: StarPorts, children: OwnedChild[]): Promise<void> {
    const record = {
      schemaVersion: 1,
      ownerPid: process.pid,
      ...ports,
      updatedAt: new Date().toISOString(),
    };
    const pids = Object.fromEntries(children.flatMap(({ role, child }) =>
      isProcessPid(child.pid) ? [[`${role}Pid`, child.pid]] : [],
    ));
    await writeTextAtomically(
      this.io,
      join(instanceDir, "private", STAR_MANAGED_PIDS_FILE),
      `${JSON.stringify({ ...record, ...pids })}\n`,
      0o600,
      "Star managed PID file",
    );
  }

  private async cleanStaleManagedPids(instanceDir: string, signal: AbortSignal): Promise<void> {
    const path = join(instanceDir, "private", STAR_MANAGED_PIDS_FILE);
    let stats: StarStatLike;
    try {
      stats = await this.io.lstat(path);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return;
      throw error;
    }
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new Error("The Star managed PID path must be a regular file.");
    }
    const record = await readJson(this.io, path);
    if (record?.schemaVersion === 1 && isProcessPid(record.ownerPid)) {
      const pids = new Set([record.workbenchPid, record.gatewayPid]);
      for (const pid of pids) {
        signal.throwIfAborted();
        if (!isProcessPid(pid) || pid === record.ownerPid) continue;
        await this.terminateStaleProcess(pid, signal);
      }
    }
    signal.throwIfAborted();
    await this.io.unlink(path).catch((error: unknown) => {
      if (errorCode(error) !== "ENOENT") throw error;
    });
  }

  private async terminateStaleProcess(pid: number, signal: AbortSignal): Promise<void> {
    const inspect = () => abortable(this.inspectProcessCommand(pid).catch(() => null), signal);
    const command = await inspect();
    const isStarCommand = /(?:^|[/\\\s])(?:star-runtime|openclaw|workbench)(?=$|[/\\.\s-])/i;
    if (command ? !isStarCommand.test(command) : this.platform !== "win32") return;
    const verifiedGroup = this.canInspectStaleProcessGroup && processIsAlive(-pid);
    const groupOutlivedLeader = () => verifiedGroup && !processIsAlive(pid) && processIsAlive(-pid);
    const stillMatches = async () => command ? (await inspect()) === command : processIsAlive(pid);
    if (!command && !(await stillMatches())) return;
    signal.throwIfAborted();
    try {
      await this.killTree(pid, { platform: this.platform, force: false, signal: "SIGTERM" });
    } catch {
      // Windows may reject a non-forced taskkill for a console process.
    }
    const deadline = this.now() + 2_000;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      signal.throwIfAborted();
      if (!(await stillMatches()) && !groupOutlivedLeader()) return;
      const remaining = deadline - this.now();
      if (remaining <= 0) break;
      await abortable(this.sleep(Math.min(200, remaining)), signal);
    }
    // Recheck after the grace period in case the OS has reused the PID.
    const stillRunning = await stillMatches();
    signal.throwIfAborted();
    if (stillRunning) {
      await this.killTree(pid, { platform: this.platform, force: true, signal: "SIGKILL" });
    } else if (groupOutlivedLeader()) {
      // The leader is gone, so only signal the verified process group.
      try {
        process.kill(-pid, "SIGKILL");
      } catch (error) {
        if (errorCode(error) !== "ESRCH") throw error;
      }
    }
  }

  private async waitForManagedPorts(ports: number[], signal: AbortSignal): Promise<void> {
    if (this.skipPortReleaseWait) return;
    const deadline = this.now() + 4_000;
    for (let attempt = 0; ; attempt += 1) {
      signal.throwIfAborted();
      const occupied = await Promise.all(ports.map(async (port) => {
        const responds = this.fetchImpl === defaultFetch
          ? await probeLoopbackPort(port, signal)
          : await probeStarUrl(`http://127.0.0.1:${port}/`, this.fetchImpl, 200, signal);
        return responds ? port : null;
      }));
      signal.throwIfAborted();
      const busyPorts = occupied.filter((port) => port !== null);
      if (busyPorts.length === 0) return;
      const remaining = deadline - this.now();
      if (remaining <= 0 || attempt >= 20) {
        throw new Error(`Star managed ports are still in use: ${busyPorts.join(", ")}.`);
      }
      await abortable(this.sleep(Math.min(200, remaining)), signal);
    }
  }

  /**
   * Stops only processes this supervisor spawned. An attached or remote Star
   * is detached without touching the external processes.
   */
  stop(options: { timeoutMs?: number } = {}): Promise<StarRuntimeStatus> {
    return this.enqueueLifecycle(async (gen) => {
      this.hostAuthToken = null;
      this.launchedMulticaIntegrationSha256 = undefined;
      this.stopping = this.owned.length > 0;
      if (this.stopping && gen === this.lifecycleGen) this.setStatus({ state: "stopping", error: undefined });
      try {
        await this.stopOwnedChildren(this.owned, options.timeoutMs ?? this.stopTimeoutMs);
      } finally {
        this.stopping = false;
      }
      if (gen !== this.lifecycleGen) return this.getStatus();
      return this.setStatus({
        state: this.owned.length ? "error" : "stopped",
        entryUrl: null,
        workbenchPort: null,
        gatewayPort: null,
        error: this.owned.length ? "Star managed processes could not be stopped." : undefined,
      });
    });
  }

  private async waitForChildren(children: readonly OwnedChild[], timeoutMs: number): Promise<void> {
    const deadline = this.now() + Math.max(0, timeoutMs);
    for (let elapsed = 0; elapsed < timeoutMs; elapsed += 50) {
      if (children.every(ownedChildExited)) return;
      const remaining = deadline - this.now();
      if (remaining <= 0) return;
      await this.sleep(Math.min(50, remaining));
    }
  }

  private async stopOwnedChildren(owned: readonly OwnedChild[], timeoutMs: number): Promise<void> {
    if (owned.length === 0) return;
    const children = [...owned].reverse();
    if (this.platform !== "win32" && timeoutMs > 0) {
      for (const entry of children) {
        if (ownedChildExited(entry)) continue;
        try {
          entry.child.kill("SIGTERM");
        } catch {
          // The process may already have exited.
        }
      }
      await this.waitForChildren(children, timeoutMs);
    }

    const stopped = new Set<OwnedChild>();
    for (const entry of children) {
      const { child } = entry;
      try {
        if (!ownedChildExited(entry)) {
          // Windows needs tree teardown before the launcher loses its child links.
          if (isProcessPid(child.pid)) {
            await this.killTree(child.pid, { platform: this.platform, force: true, signal: "SIGKILL" });
          } else {
            child.kill("SIGKILL");
          }
        } else if (this.spawn === defaultSpawn && this.platform !== "win32" &&
          isProcessPid(child.pid) && !processIsAlive(child.pid)) {
          // A detached group can outlive its leader. Never fall back to the PID here.
          process.kill(-child.pid, "SIGKILL");
        }
        stopped.add(entry);
      } catch (error) {
        if (ownedChildExited(entry) || errorCode(error) === "ESRCH") stopped.add(entry);
      }
    }

    if (this.spawn === defaultSpawn) {
      await this.waitForChildren(children, 250);
      for (const entry of stopped) {
        if (!ownedChildExited(entry)) stopped.delete(entry);
      }
    }
    this.owned = this.owned.filter((entry) => !stopped.has(entry));
    if (this.activeInstanceDir && children.every((entry) => stopped.has(entry))) {
      await Promise.all([
        this.io.unlink(join(this.activeInstanceDir, "private", STAR_MANAGED_PIDS_FILE)).catch(() => undefined),
        this.io.unlink(join(this.activeInstanceDir, "refresh.lock")).catch(() => undefined),
      ]);
    }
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
