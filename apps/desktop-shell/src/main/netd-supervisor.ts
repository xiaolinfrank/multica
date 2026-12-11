import {
  execFile as nodeExecFile,
  spawn as nodeSpawn,
  type ChildProcess,
  type SpawnOptions,
} from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync as nodeExistsSync } from "node:fs";
import {
  lstat as nodeLstat,
  mkdir as nodeMkdir,
  readFile as nodeReadFile,
  rename as nodeRename,
  unlink as nodeUnlink,
  writeFile as nodeWriteFile,
} from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { dirname, join } from "node:path";
import type { Duplex } from "node:stream";
import tls from "node:tls";
import type {
  NetworkTransportSnapshot,
  NetworkTransportState,
  ShellConfig,
  TunnelConfig,
} from "../shared/types";
import { normalizeServerUrl } from "../shared/url-protocol";
import { isValidCanonicalHost } from "./config";
import type { UnifiedAuthRequestJson } from "./unified-auth";
import { shouldGateDesktopOnBayClawLogin } from "./view-manager";

/**
 * Pure-Node supervisor and transport toolkit for the bundled `bayclaw-netd`
 * sidecar. Every side effect (process spawning, loopback control HTTP,
 * filesystem, clock, and timers) is injectable so tests exercise the full
 * lifecycle without Electron or external network access.
 */

const CONTROL_CHARACTERS = /\p{Cc}/u;
const READY_PREFIX = "NETD_READY ";
const DEVICE_KEY_FILE = "tunnel-device-key.json";
const DEFAULT_READY_TIMEOUT_MS = 10_000;
const DEFAULT_STOP_TIMEOUT_MS = 3_000;
const DEFAULT_POLL_INTERVAL_MS = 10_000;
const DEFAULT_MAX_CONSECUTIVE_RESTARTS = 5;
const DEFAULT_BASE_RESTART_DELAY_MS = 500;
const DEFAULT_MAX_RESTART_DELAY_MS = 16_000;
const DEFAULT_STABLE_RESET_MS = 30_000;
const DEFAULT_CONTROL_TIMEOUT_MS = 5_000;
const DEFAULT_ENROLL_TIMEOUT_MS = 15_000;
const DEFAULT_CONNECT_HANDSHAKE_TIMEOUT_MS = 10_000;
const MAX_CONNECT_HEADER_BYTES = 16 * 1024;
const MAX_DEVICE_KEY_LENGTH = 128;
const NETD_STATE_DIR_NAME = "netd-state";
const NETD_PROXY_ENDPOINT_FILE_NAME = "proxy-endpoint.json";

/**
 * Returns the path where `NetdSupervisor` publishes the active loopback CONNECT
 * proxy port (`{ canonicalHost, proxyPort }`) for managed local CLI consumers
 * such as Star's `MulticaContext`.
 */
export function resolveNetdProxyEndpointPath(userDataDir: string): string {
  return join(userDataDir, NETD_STATE_DIR_NAME, NETD_PROXY_ENDPOINT_FILE_NAME);
}

const VALID_NETD_STATES = new Set<NetworkTransportState>([
  "disabled",
  "starting",
  "lan",
  "tsnet_p2p",
  "tsnet_derp",
  "offline",
  "error",
]);

/* -------------------------------------------------------------------------- */
/* Injectable adapters & public types                                         */
/* -------------------------------------------------------------------------- */

export interface NetdFsStat {
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

export interface NetdFs {
  existsSync(path: string): boolean;
  readFile(path: string, encoding: "utf8"): Promise<string>;
  writeFile(path: string, data: string, options: { mode?: number }): Promise<void>;
  mkdir(
    path: string,
    options: { recursive: boolean; mode?: number },
  ): Promise<unknown>;
  rename(oldPath: string, newPath: string): Promise<void>;
  unlink(path: string): Promise<void>;
  lstat(path: string): Promise<NetdFsStat>;
}

const defaultFs: NetdFs = {
  existsSync: (targetPath) => nodeExistsSync(targetPath),
  readFile: (targetPath, encoding) => nodeReadFile(targetPath, encoding),
  writeFile: (targetPath, data, options) => nodeWriteFile(targetPath, data, options),
  mkdir: (targetPath, options) => nodeMkdir(targetPath, options),
  rename: (oldPath, newPath) => nodeRename(oldPath, newPath),
  unlink: (targetPath) => nodeUnlink(targetPath),
  lstat: (targetPath) => nodeLstat(targetPath),
};

function resolveFs(override?: Partial<NetdFs>): NetdFs {
  return { ...defaultFs, ...override };
}

export interface NetdChildProcess {
  readonly pid?: number;
  readonly stdout: NodeJS.ReadableStream | null;
  readonly stderr: NodeJS.ReadableStream | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  on(event: "error", listener: (error: Error) => void): this;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  removeListener(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): this;
  removeListener(event: "error", listener: (error: Error) => void): this;
}

export interface NetdControlRequestOptions {
  port: number;
  path: string;
  method: "GET" | "POST";
  token: string;
  body?: string;
  timeoutMs?: number;
}

export interface NetdControlResponse {
  status: number;
  body: string;
}

export type NetdControlRequest = (
  options: NetdControlRequestOptions,
) => Promise<NetdControlResponse>;

export interface NetdReadyInfo {
  proxyPort: number;
  controlPort: number;
  stateDir?: string;
}

export interface NetdProxyReadyEvent {
  proxyPort: number;
  canonicalHost: string;
  pacScript: string;
}

export interface NetdEnrollInput {
  serverUrl: string;
  pat: string;
  deviceName: string;
  requestJson: UnifiedAuthRequestJson;
  allowSelfSignedCert?: boolean;
  patId?: string | null;
}

export interface NetdEnrollResult {
  ok: boolean;
  enrolled: boolean;
  skipped?: boolean;
  snapshot: NetworkTransportSnapshot;
  error?: string;
}

export interface NetdRevokeInput {
  serverUrl?: string | null;
  pat?: string | null;
  requestJson?: UnifiedAuthRequestJson;
  allowSelfSignedCert?: boolean;
}

export interface NetdSupervisorOptions {
  userDataDir: string;
  resourcesDir?: string | null;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  fs?: Partial<NetdFs>;
  spawnImpl?: (
    command: string,
    args: string[],
    options: SpawnOptions,
  ) => NetdChildProcess;
  controlRequest?: NetdControlRequest;
  killTreeWindows?: (pid: number) => Promise<void>;
  generateControlToken?: () => string;
  generateDeviceKey?: () => string;
  now?: () => Date;
  readyTimeoutMs?: number;
  stopTimeoutMs?: number;
  pollIntervalMs?: number;
  maxConsecutiveRestarts?: number;
  baseRestartDelayMs?: number;
  maxRestartDelayMs?: number;
  stableResetMs?: number;
  onStatusChange?: (snapshot: NetworkTransportSnapshot) => void;
  onProxyReady?: (event: NetdProxyReadyEvent) => void;
}

export interface OfflineStarAccessOptions {
  config: ShellConfig;
  hasAuthCookie: boolean;
  networkState: NetworkTransportState;
  cachedAuth: {
    serverUrl: string;
    hasUser: boolean;
    tokenExpiresAt: string | null;
    explicitlySignedOut?: boolean;
  } | null;
  now?: Date;
}

export interface BootstrapAuthDecisionInput {
  tunnel?: TunnelConfig | null;
  networkSnapshot: Pick<NetworkTransportSnapshot, "state" | "enrolled">;
  isSignedIn: boolean;
}

/* -------------------------------------------------------------------------- */
/* Pure helpers                                                               */
/* -------------------------------------------------------------------------- */

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isValidPort(port: unknown): port is number {
  return typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException)?.code ?? "";
}

function normalizeHostLiteral(raw: string): string {
  return raw.trim().toLowerCase().replace(/^\[(.*)\]$/, "$1");
}

function formatHostPortAuthority(host: string, port: number): string {
  const normalized = host.trim().toLowerCase();
  if (normalized.includes(":") && !normalized.startsWith("[")) {
    return `[${normalized}]:${port}`;
  }
  return `${normalized}:${port}`;
}

export function defaultNetworkTransportSnapshot(
  overrides: Partial<NetworkTransportSnapshot> = {},
): NetworkTransportSnapshot {
  return {
    state: "disabled",
    enrolled: false,
    tunnelReady: false,
    relay: null,
    lanBlockedByOSPermission: false,
    canonicalHost: null,
    proxyPort: null,
    rttMs: null,
    lastCheckedAt: null,
    ...overrides,
  };
}

/**
 * Resolves the `bayclaw-netd` binary in priority order:
 * 1. `BAYCLAW_NETD_BINARY_PATH`
 * 2. `<resourcesDir>/bin/bayclaw-netd[.exe]`
 * 3. `<resourcesDir>/cli/bayclaw-netd[.exe]`
 */
export function resolveNetdBinaryPath(options: {
  env?: Record<string, string | undefined>;
  resourcesDir?: string | null;
  platform?: NodeJS.Platform;
  existsSync?: (targetPath: string) => boolean;
} = {}): string | null {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const exists = options.existsSync ?? nodeExistsSync;
  const binName = platform === "win32" ? "bayclaw-netd.exe" : "bayclaw-netd";

  const explicit =
    typeof env.BAYCLAW_NETD_BINARY_PATH === "string"
      ? env.BAYCLAW_NETD_BINARY_PATH.trim()
      : "";
  if (explicit && exists(explicit)) {
    return explicit;
  }

  const resourcesDir =
    typeof options.resourcesDir === "string" ? options.resourcesDir.trim() : "";
  if (!resourcesDir) return null;

  const candidates = [
    join(resourcesDir, "bin", binName),
    join(resourcesDir, "cli", binName),
  ];
  for (const candidate of candidates) {
    if (exists(candidate)) return candidate;
  }
  return null;
}

/**
 * Parses the single-line startup handshake emitted by `bayclaw-netd` on stdout:
 * `NETD_READY {"proxyPort":54131,"controlPort":54132,"stateDir":"/path"}`.
 */
export function parseNetdReadyLine(line: string): NetdReadyInfo | null {
  if (typeof line !== "string") return null;
  const trimmed = line.trim();
  if (!trimmed.startsWith(READY_PREFIX)) return null;
  const rawJson = trimmed.slice(READY_PREFIX.length).trim();
  if (!rawJson) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!isPlainRecord(parsed)) return null;
  if (!isValidPort(parsed.proxyPort) || !isValidPort(parsed.controlPort)) {
    return null;
  }

  const info: NetdReadyInfo = {
    proxyPort: parsed.proxyPort,
    controlPort: parsed.controlPort,
  };
  if (typeof parsed.stateDir === "string" && parsed.stateDir.trim()) {
    info.stateDir = parsed.stateDir.trim();
  }
  return info;
}

/**
 * Generates the raw JavaScript body for the app-scoped targeted PAC script.
 * Strictly proxies ONLY `canonicalHost`; every other hostname returns `DIRECT`.
 */
export function buildCanonicalHostPacSource(
  canonicalHost: string,
  proxyPort: number,
): string {
  const normalizedHost = typeof canonicalHost === "string" ? canonicalHost.trim().toLowerCase() : "";
  if (!normalizedHost || !isValidCanonicalHost(normalizedHost)) {
    throw new Error("Invalid canonicalHost for PAC script.");
  }
  if (!isValidPort(proxyPort)) {
    throw new Error("Invalid proxyPort for PAC script.");
  }
  // Safe literal: `isValidCanonicalHost` forbids quotes, backslashes, whitespace, and control chars.
  return [
    "function FindProxyForURL(url, host) {",
    `  if (host.toLowerCase() === ${JSON.stringify(normalizedHost)}) return "PROXY 127.0.0.1:${proxyPort}";`,
    '  return "DIRECT";',
    "}",
    "",
  ].join("\n");
}

/**
 * Wraps the targeted PAC script in a base64 `data:` URI for Chromium's
 * `session.setProxy({ mode: "pac_script", pacScript })` (Spike 2 contract).
 */
export function buildCanonicalHostPacScript(
  canonicalHost: string,
  proxyPort: number,
): string {
  const source = buildCanonicalHostPacSource(canonicalHost, proxyPort);
  return `data:application/x-ns-proxy-autoconfig;base64,${Buffer.from(source, "utf8").toString("base64")}`;
}

/**
 * Creates a Node `http.Agent` / `https.Agent` `createConnection` factory that
 * establishes a plaintext TCP tunnel via `CONNECT <canonicalHost>:<targetPort>`
 * through `127.0.0.1:<proxyPort>` and performs end-to-end TLS handshake with
 * SNI pinned to `canonicalHost` when used with `https.Agent`.
 */
export function createConnectTunnelSocketFactory(
  proxyPort: number,
  canonicalHost: string,
  targetPort: number,
  factoryOptions: { handshakeTimeoutMs?: number } = {},
): NonNullable<http.ClientRequestArgs["createConnection"]> {
  const normalizedHost = typeof canonicalHost === "string" ? canonicalHost.trim().toLowerCase() : "";
  if (!normalizedHost || !isValidCanonicalHost(normalizedHost)) {
    throw new Error("Invalid canonicalHost for CONNECT tunnel.");
  }
  if (!isValidPort(proxyPort)) {
    throw new Error("Invalid proxyPort for CONNECT tunnel.");
  }
  if (!isValidPort(targetPort)) {
    throw new Error("Invalid targetPort for CONNECT tunnel.");
  }
  const authority = formatHostPortAuthority(normalizedHost, targetPort);
  const sniHost = normalizeHostLiteral(normalizedHost);
  const handshakeTimeoutMs =
    typeof factoryOptions.handshakeTimeoutMs === "number" &&
    factoryOptions.handshakeTimeoutMs > 0
      ? factoryOptions.handshakeTimeoutMs
      : DEFAULT_CONNECT_HANDSHAKE_TIMEOUT_MS;

  return function createConnectTunnelSocket(
    this: unknown,
    options: http.ClientRequestArgs,
    oncreate: (err: Error, socket: Duplex) => void,
  ): Duplex | null | undefined {
    const callback =
      typeof oncreate === "function"
        ? (oncreate as unknown as (err: Error | null, socket?: Duplex) => void)
        : undefined;
    const rawSocket = net.connect({ host: "127.0.0.1", port: proxyPort });
    let settled = false;
    let buffered: Buffer = Buffer.alloc(0);

    const cleanupHandshakeListeners = (): void => {
      rawSocket.removeListener("connect", onConnect);
      rawSocket.removeListener("data", onData);
      rawSocket.removeListener("error", onError);
      rawSocket.removeListener("end", onPrematureClose);
      rawSocket.removeListener("close", onPrematureClose);
      rawSocket.removeListener("timeout", onTimeout);
      rawSocket.setTimeout(0);
    };

    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanupHandshakeListeners();
      rawSocket.destroy();
      callback?.(error);
    };

    const onTimeout = (): void => {
      fail(new Error("CONNECT proxy tunnel handshake timed out"));
    };

    const onError = (error: Error): void => {
      fail(error);
    };

    const onPrematureClose = (): void => {
      fail(new Error("CONNECT proxy closed before tunnel was established"));
    };

    const onConnect = (): void => {
      rawSocket.write(
        `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\nConnection: keep-alive\r\n\r\n`,
      );
    };

    const onData = (chunk: Buffer): void => {
      if (settled) return;
      buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk]);
      const headerEnd = buffered.indexOf("\r\n\r\n");
      if (headerEnd === -1) {
        if (buffered.length > MAX_CONNECT_HEADER_BYTES) {
          fail(new Error("CONNECT proxy response headers exceeded limit"));
        }
        return;
      }

      const headerText = buffered.subarray(0, headerEnd).toString("latin1");
      const statusLine = headerText.split("\r\n", 1)[0] ?? "";
      const match = /^HTTP\/1\.[01]\s+(\d{3})\b/.exec(statusLine);
      const statusCode = match ? Number(match[1]) : 0;
      if (statusCode !== 200) {
        fail(
          new Error(
            statusCode > 0
              ? `CONNECT proxy rejected tunnel with HTTP ${statusCode}`
              : `Invalid CONNECT proxy response: ${statusLine || "empty"}`,
          ),
        );
        return;
      }

      const remainder = buffered.subarray(headerEnd + 4);
      settled = true;
      cleanupHandshakeListeners();

      if (remainder.length > 0) {
        rawSocket.pause();
        rawSocket.unshift(remainder);
      }

      const rawOptions = (options ?? {}) as Record<string, unknown>;
      const tlsInput = rawOptions as Partial<tls.ConnectionOptions>;
      const useTls =
        rawOptions.protocol === "https:" || this instanceof https.Agent;

      if (!useTls) {
        callback?.(null, rawSocket);
        return;
      }

      const tlsOptions: tls.ConnectionOptions = {
        socket: rawSocket,
        servername: sniHost,
      };
      if (tlsInput.rejectUnauthorized !== undefined) {
        tlsOptions.rejectUnauthorized = tlsInput.rejectUnauthorized;
      }
      if (tlsInput.ca !== undefined) tlsOptions.ca = tlsInput.ca;
      if (tlsInput.cert !== undefined) tlsOptions.cert = tlsInput.cert;
      if (tlsInput.key !== undefined) tlsOptions.key = tlsInput.key;
      if (tlsInput.pfx !== undefined) tlsOptions.pfx = tlsInput.pfx;
      if (tlsInput.passphrase !== undefined) tlsOptions.passphrase = tlsInput.passphrase;
      if (tlsInput.checkServerIdentity !== undefined) {
        tlsOptions.checkServerIdentity = tlsInput.checkServerIdentity;
      }
      if (tlsInput.minVersion !== undefined) tlsOptions.minVersion = tlsInput.minVersion;
      if (tlsInput.maxVersion !== undefined) tlsOptions.maxVersion = tlsInput.maxVersion;
      if (tlsInput.ALPNProtocols !== undefined) {
        tlsOptions.ALPNProtocols = tlsInput.ALPNProtocols;
      }

      const tlsSocket = tls.connect(tlsOptions);
      callback?.(null, tlsSocket);
    };

    rawSocket.setTimeout(handshakeTimeoutMs, onTimeout);
    rawSocket.on("connect", onConnect);
    rawSocket.on("data", onData);
    rawSocket.on("error", onError);
    rawSocket.on("end", onPrematureClose);
    rawSocket.on("close", onPrematureClose);
    return undefined;
  };
}

export function tunnelDeviceKeyPath(userDataDir: string): string {
  return join(userDataDir, DEVICE_KEY_FILE);
}

function isValidDeviceKey(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= MAX_DEVICE_KEY_LENGTH &&
    value.trim() === value &&
    !CONTROL_CHARACTERS.test(value)
  );
}

async function safeLstat(io: NetdFs, targetPath: string): Promise<NetdFsStat | null> {
  try {
    return await io.lstat(targetPath);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
}

/**
 * Loads or generates a stable non-secret device UUID in
 * `${userDataDir}/tunnel-device-key.json` with 0600 permissions.
 */
export async function loadOrCreateTunnelDeviceKey(
  userDataDir: string,
  options: {
    fs?: Partial<NetdFs>;
    generateDeviceKey?: () => string;
    now?: () => Date;
  } = {},
): Promise<string> {
  const io = resolveFs(options.fs);
  const filePath = tunnelDeviceKeyPath(userDataDir);

  const existingStat = await safeLstat(io, filePath);
  if (existingStat?.isSymbolicLink()) {
    throw new Error("Refusing to read or write tunnel-device-key.json through a symlink.");
  }

  if (existingStat?.isFile()) {
    try {
      const parsed: unknown = JSON.parse(await io.readFile(filePath, "utf8"));
      if (isPlainRecord(parsed) && isValidDeviceKey(parsed.deviceKey)) {
        return parsed.deviceKey;
      }
    } catch {
      // Corrupted file is regenerated cleanly below.
    }
  }

  const deviceKey = (options.generateDeviceKey ?? randomUUID)().trim();
  if (!isValidDeviceKey(deviceKey)) {
    throw new Error("Generated tunnel device key is invalid.");
  }

  await io.mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const payload = {
    schemaVersion: 1,
    deviceKey,
    createdAt: (options.now ?? (() => new Date()))().toISOString(),
  };
  await io.writeFile(tempPath, `${JSON.stringify(payload, null, 2)}\n`, {
    mode: 0o600,
  });
  try {
    await io.rename(tempPath, filePath);
  } catch (error) {
    try {
      await io.unlink(filePath);
      await io.rename(tempPath, filePath);
    } catch {
      await io.unlink(tempPath).catch(() => undefined);
      throw error;
    }
  }
  return deviceKey;
}

/**
 * Skips silent background large-bundle downloads (e.g. 1 GB Star runtime) when
 * traffic is flowing through a DERP relay; manual user-initiated updates remain
 * allowed, and LAN / P2P direct paths update normally.
 */
export function shouldSkipBackgroundLargeDownload(
  state: NetworkTransportState | null | undefined,
): boolean {
  return state === "tsnet_derp";
}

/**
 * Offline cache tolerance for the unified-login gate: when the device is
 * completely offline and holds a valid prior unified-auth cache (not expired
 * and not explicitly signed out), unlock the local Star view so users can
 * inspect local memories instead of being locked on a blank login screen.
 */
export function shouldAllowOfflineStarAccess(
  options: OfflineStarAccessOptions,
): boolean {
  if (options.hasAuthCookie) return true;
  if (!shouldGateDesktopOnBayClawLogin(options.config)) return true;
  if (options.networkState !== "offline") return false;
  if (options.config.star?.enabled !== true) return false;
  const cached = options.cachedAuth;
  if (!cached || !cached.hasUser || cached.explicitlySignedOut === true) {
    return false;
  }
  if (cached.serverUrl !== options.config.serverUrl) return false;
  if (cached.tokenExpiresAt) {
    const expiresAtMs = Date.parse(cached.tokenExpiresAt);
    const nowMs = (options.now ?? new Date()).getTime();
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
      return false;
    }
  }
  return true;
}

/**
 * Returns the normalized off-site bootstrap auth URL when first-time off-site
 * login should be guided through the public bootstrap entry point.
 */
export function shouldUseBootstrapAuth(
  options: BootstrapAuthDecisionInput,
): string | null {
  if (options.isSignedIn) return null;
  if (options.tunnel?.enabled !== true) return null;
  if (options.networkSnapshot.enrolled) return null;
  if (options.networkSnapshot.state !== "offline") return null;
  const raw = options.tunnel.bootstrapAuthUrl;
  if (typeof raw !== "string" || !raw.trim()) return null;
  return normalizeServerUrl(raw);
}

/** Resolves the effective canonical hostname from `tunnel.canonicalHost` or `serverUrl`. */
export function resolveEffectiveCanonicalHost(
  config: Pick<ShellConfig, "serverUrl" | "tunnel"> | null | undefined,
): string | null {
  if (!config) return null;
  const explicit = config.tunnel?.canonicalHost?.trim().toLowerCase() ?? "";
  if (explicit && isValidCanonicalHost(explicit)) return explicit;
  try {
    const hostname = new URL(config.serverUrl).hostname.trim().toLowerCase();
    return hostname && isValidCanonicalHost(hostname) ? hostname : null;
  } catch {
    return null;
  }
}

/** Builds the canonical HTTPS URL to return to once off-site enrollment completes. */
export function buildCanonicalServerUrl(
  config: Pick<ShellConfig, "serverUrl" | "tunnel">,
): string {
  const canonicalHost = config.tunnel?.canonicalHost?.trim().toLowerCase();
  if (!canonicalHost || !isValidCanonicalHost(canonicalHost)) {
    return config.serverUrl;
  }
  try {
    const serverUrl = new URL(config.serverUrl);
    if (normalizeHostLiteral(serverUrl.hostname) === normalizeHostLiteral(canonicalHost)) {
      return config.serverUrl;
    }
  } catch {
    // Fall through to canonical HTTPS URL.
  }
  return `https://${canonicalHost}`;
}

/* -------------------------------------------------------------------------- */
/* Default loopback control HTTP client & Windows process-tree kill           */
/* -------------------------------------------------------------------------- */

function defaultControlRequest(
  options: NetdControlRequestOptions,
): Promise<NetdControlResponse> {
  return new Promise<NetdControlResponse>((resolve, reject) => {
    const headers: Record<string, string> = {
      "X-Netd-Control-Token": options.token,
    };
    let bodyBuf: Buffer | null = null;
    if (options.body !== undefined) {
      bodyBuf = Buffer.from(options.body, "utf8");
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(bodyBuf.length);
    }

    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: options.port,
        path: options.path,
        method: options.method,
        headers,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
        res.on("error", reject);
      },
    );

    const timeoutMs = options.timeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS;
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`netd control request timed out (${options.path})`));
    });
    req.on("error", reject);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

function defaultKillTreeWindows(pid: number): Promise<void> {
  return new Promise<void>((resolve) => {
    nodeExecFile(
      "taskkill",
      ["/pid", String(pid), "/T", "/F"],
      { windowsHide: true },
      () => resolve(),
    );
  });
}

function parseNetdStatusPayload(
  rawBody: string,
  fallback: { canonicalHost: string | null; proxyPort: number | null },
): NetworkTransportSnapshot | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return null;
  }
  if (!isPlainRecord(parsed)) return null;

  const rawState = typeof parsed.state === "string" ? parsed.state.trim() : "";
  const state: NetworkTransportState = VALID_NETD_STATES.has(
    rawState as NetworkTransportState,
  )
    ? (rawState as NetworkTransportState)
    : "offline";

  const relay =
    typeof parsed.relay === "string" && parsed.relay.trim()
      ? parsed.relay.trim()
      : null;
  const canonicalHost =
    typeof parsed.canonicalHost === "string" && parsed.canonicalHost.trim()
      ? parsed.canonicalHost.trim().toLowerCase()
      : fallback.canonicalHost;
  const proxyPort = isValidPort(parsed.proxyPort)
    ? parsed.proxyPort
    : fallback.proxyPort;
  const rttMs =
    typeof parsed.rttMs === "number" &&
    Number.isFinite(parsed.rttMs) &&
    parsed.rttMs >= 0
      ? Math.round(parsed.rttMs)
      : null;
  const lastCheckedAt =
    typeof parsed.lastCheckedAt === "string" && parsed.lastCheckedAt.trim()
      ? parsed.lastCheckedAt.trim()
      : null;
  const rawError =
    typeof parsed.lastError === "string" && parsed.lastError.trim()
      ? parsed.lastError.trim()
      : typeof parsed.error === "string" && parsed.error.trim()
        ? parsed.error.trim()
        : "";

  return {
    state,
    enrolled: parsed.enrolled === true,
    tunnelReady: parsed.tunnelReady === true,
    relay,
    lanBlockedByOSPermission: parsed.lanBlockedByOSPermission === true,
    canonicalHost,
    proxyPort,
    rttMs,
    lastCheckedAt,
    ...(rawError ? { error: rawError } : {}),
  };
}

function parseEnrollServerResponse(rawBody: string): {
  controlUrl: string;
  preAuthKey: string;
  hostname: string;
  canonicalHost?: string;
  lanAddr?: string;
  tailnetAddr?: string;
} | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return null;
  }
  if (!isPlainRecord(parsed)) return null;
  const controlUrl =
    typeof parsed.controlUrl === "string" ? parsed.controlUrl.trim() : "";
  const preAuthKey =
    typeof parsed.preAuthKey === "string" ? parsed.preAuthKey.trim() : "";
  const hostname =
    typeof parsed.hostname === "string" ? parsed.hostname.trim() : "";
  if (!controlUrl || !preAuthKey || !hostname) return null;

  const result: {
    controlUrl: string;
    preAuthKey: string;
    hostname: string;
    canonicalHost?: string;
    lanAddr?: string;
    tailnetAddr?: string;
  } = { controlUrl, preAuthKey, hostname };

  if (typeof parsed.canonicalHost === "string" && parsed.canonicalHost.trim()) {
    result.canonicalHost = parsed.canonicalHost.trim().toLowerCase();
  }
  if (typeof parsed.lanAddr === "string" && parsed.lanAddr.trim()) {
    result.lanAddr = parsed.lanAddr.trim();
  }
  if (typeof parsed.tailnetAddr === "string" && parsed.tailnetAddr.trim()) {
    result.tailnetAddr = parsed.tailnetAddr.trim();
  }
  return result;
}

function snapshotsEqual(
  a: NetworkTransportSnapshot,
  b: NetworkTransportSnapshot,
): boolean {
  return (
    a.state === b.state &&
    a.enrolled === b.enrolled &&
    a.tunnelReady === b.tunnelReady &&
    a.relay === b.relay &&
    a.lanBlockedByOSPermission === b.lanBlockedByOSPermission &&
    a.canonicalHost === b.canonicalHost &&
    a.proxyPort === b.proxyPort &&
    a.rttMs === b.rttMs &&
    a.lastCheckedAt === b.lastCheckedAt &&
    (a.error ?? "") === (b.error ?? "")
  );
}

/* -------------------------------------------------------------------------- */
/* NetdSupervisor                                                             */
/* -------------------------------------------------------------------------- */

export class NetdSupervisor {
  private readonly options: NetdSupervisorOptions;
  private readonly io: NetdFs;
  private readonly platform: NodeJS.Platform;
  private readonly env: Record<string, string | undefined>;
  private readonly spawnImpl: (
    command: string,
    args: string[],
    options: SpawnOptions,
  ) => NetdChildProcess;
  private readonly controlRequest: NetdControlRequest;
  private readonly killTreeWindows: (pid: number) => Promise<void>;
  private readonly generateControlToken: () => string;
  private readonly generateDeviceKey: () => string;
  private readonly now: () => Date;
  private readonly readyTimeoutMs: number;
  private readonly stopTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly maxConsecutiveRestarts: number;
  private readonly baseRestartDelayMs: number;
  private readonly maxRestartDelayMs: number;
  private readonly stableResetMs: number;

  private activeTunnelConfig: TunnelConfig | null = null;
  private canonicalHost: string | null = null;
  private child: NetdChildProcess | null = null;
  private controlToken: string | null = null;
  private controlPort: number | null = null;
  private proxyPort: number | null = null;
  private aiConnectionFactory?: {
    proxyPort: number;
    canonicalHost: string;
    targetPort: number;
    createConnection: NonNullable<http.ClientRequestArgs["createConnection"]>;
  };
  private stopping = false;
  private generation = 0;
  private consecutiveRestarts = 0;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private stableTimer: ReturnType<typeof setTimeout> | null = null;
  private enrollInFlight: Promise<NetdEnrollResult> | null = null;
  private snapshot: NetworkTransportSnapshot = defaultNetworkTransportSnapshot();

  constructor(options: NetdSupervisorOptions) {
    this.options = options;
    this.io = resolveFs(options.fs);
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.spawnImpl =
      options.spawnImpl ??
      ((cmd, args, opts) => nodeSpawn(cmd, args, opts) as ChildProcess);
    this.controlRequest = options.controlRequest ?? defaultControlRequest;
    this.killTreeWindows = options.killTreeWindows ?? defaultKillTreeWindows;
    this.generateControlToken =
      options.generateControlToken ?? (() => randomBytes(32).toString("hex"));
    this.generateDeviceKey = options.generateDeviceKey ?? (() => randomUUID());
    this.now = options.now ?? (() => new Date());
    this.readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    this.stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.maxConsecutiveRestarts =
      options.maxConsecutiveRestarts ?? DEFAULT_MAX_CONSECUTIVE_RESTARTS;
    this.baseRestartDelayMs =
      options.baseRestartDelayMs ?? DEFAULT_BASE_RESTART_DELAY_MS;
    this.maxRestartDelayMs =
      options.maxRestartDelayMs ?? DEFAULT_MAX_RESTART_DELAY_MS;
    this.stableResetMs = options.stableResetMs ?? DEFAULT_STABLE_RESET_MS;
  }

  getSnapshot(): NetworkTransportSnapshot {
    return { ...this.snapshot };
  }

  getProxyPort(): number | null {
    return this.proxyPort;
  }

  getCanonicalHost(): string | null {
    return this.canonicalHost;
  }

  getPacScript(): string | null {
    if (!this.canonicalHost || !isValidPort(this.proxyPort)) return null;
    return buildCanonicalHostPacScript(this.canonicalHost, this.proxyPort);
  }

  /**
   * Returns a CONNECT-tunnel socket factory when `netd` is running and
   * `serverUrl`'s hostname matches `canonicalHost`; otherwise `undefined`.
   */
  getCreateConnectionForServerUrl(
    serverUrl: string,
  ): http.ClientRequestArgs["createConnection"] | undefined {
    if (!this.canonicalHost || !isValidPort(this.proxyPort)) return undefined;
    let parsed: URL;
    try {
      parsed = new URL(serverUrl);
    } catch {
      return undefined;
    }
    if (normalizeHostLiteral(parsed.hostname) !== normalizeHostLiteral(this.canonicalHost)) {
      return undefined;
    }
    const targetPort = parsed.port
      ? Number(parsed.port)
      : parsed.protocol === "https:"
        ? 443
        : 80;
    if (!isValidPort(targetPort)) return undefined;
    const { proxyPort, canonicalHost } = this;
    if (this.aiConnectionFactory?.proxyPort !== proxyPort ||
      this.aiConnectionFactory.canonicalHost !== canonicalHost ||
      this.aiConnectionFactory.targetPort !== targetPort) {
      this.aiConnectionFactory = {
        proxyPort,
        canonicalHost,
        targetPort,
        createConnection: createConnectTunnelSocketFactory(proxyPort, canonicalHost, targetPort),
      };
    }
    return this.aiConnectionFactory.createConnection;
  }

  async start(
    tunnelConfig: TunnelConfig,
    options: { fallbackCanonicalHost?: string | null } = {},
  ): Promise<NetworkTransportSnapshot> {
    await this.stop();

    if (tunnelConfig.enabled !== true) {
      this.updateSnapshot(defaultNetworkTransportSnapshot({ state: "disabled" }));
      return this.getSnapshot();
    }

    const effectiveHost =
      (tunnelConfig.canonicalHost?.trim().toLowerCase() ||
        options.fallbackCanonicalHost?.trim().toLowerCase() ||
        "");
    if (!effectiveHost || !isValidCanonicalHost(effectiveHost)) {
      this.updateSnapshot(
        defaultNetworkTransportSnapshot({
          state: "error",
          error: "未配置有效的统一访问域名（canonicalHost）。",
        }),
      );
      return this.getSnapshot();
    }

    this.stopping = false;
    this.consecutiveRestarts = 0;
    this.activeTunnelConfig = { ...tunnelConfig, canonicalHost: effectiveHost };
    this.canonicalHost = effectiveHost;
    this.generation += 1;
    const myGeneration = this.generation;

    await this.launchProcess(myGeneration);
    return this.getSnapshot();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.generation += 1;
    this.clearTimers();

    const activeChild = this.child;
    this.child = null;
    this.controlPort = null;
    this.proxyPort = null;
    this.aiConnectionFactory = undefined;
    this.controlToken = null;
    this.activeTunnelConfig = null;
    this.canonicalHost = null;

    if (activeChild) {
      await this.terminateChild(activeChild);
    }
    await this.clearProxyEndpointFile();

    this.updateSnapshot(defaultNetworkTransportSnapshot({ state: "disabled" }));
  }

  async refreshStatus(): Promise<NetworkTransportSnapshot> {
    if (this.controlPort === null || !this.controlToken) {
      return this.getSnapshot();
    }
    try {
      const response = await this.controlRequest({
        port: this.controlPort,
        path: "/_local/status",
        method: "GET",
        token: this.controlToken,
      });
      if (response.status >= 200 && response.status < 300) {
        const parsed = parseNetdStatusPayload(response.body, {
          canonicalHost: this.canonicalHost,
          proxyPort: this.proxyPort,
        });
        if (parsed) {
          this.updateSnapshot(parsed);
        }
      }
    } catch {
      // Transient loopback poll failure keeps last known snapshot until exit/next poll.
    }
    return this.getSnapshot();
  }

  /** Triggers an immediate LAN/tunnel probe on `bayclaw-netd`. */
  async probeNow(): Promise<NetworkTransportSnapshot> {
    if (this.controlPort === null || !this.controlToken) {
      return this.getSnapshot();
    }
    try {
      const response = await this.controlRequest({
        port: this.controlPort,
        path: "/_local/probe-now",
        method: "POST",
        token: this.controlToken,
        body: "{}",
      });
      if (response.status >= 200 && response.status < 300) {
        const parsed = parseNetdStatusPayload(response.body, {
          canonicalHost: this.canonicalHost,
          proxyPort: this.proxyPort,
        });
        if (parsed) {
          this.updateSnapshot(parsed);
        }
      }
    } catch {
      // Keep current snapshot if netd is restarting.
    }
    return this.getSnapshot();
  }

  /**
   * Auto-enrolls this device when `tunnel.enabled`, `!status.enrolled`, and
   * `pat` is non-empty. The one-time `preAuthKey` flows strictly in memory
   * from `/api/desktop/tunnel-enroll` to `bayclaw-netd`'s `/_local/enroll`.
   */
  async enrollIfNeeded(input: NetdEnrollInput): Promise<NetdEnrollResult> {
    if (this.enrollInFlight) {
      return this.enrollInFlight;
    }
    const promise = this.performEnrollIfNeeded(input).finally(() => {
      if (this.enrollInFlight === promise) {
        this.enrollInFlight = null;
      }
    });
    this.enrollInFlight = promise;
    return promise;
  }

  /**
   * Best-effort server revocation (`POST /api/desktop/tunnel-revoke`) followed
   * by local `bayclaw-netd` tunnel state reset (`POST /_local/reset-tunnel`).
   */
  async revokeAndReset(
    input: NetdRevokeInput = {},
  ): Promise<NetworkTransportSnapshot> {
    const serverUrl =
      typeof input.serverUrl === "string" ? normalizeServerUrl(input.serverUrl) : null;
    const pat = typeof input.pat === "string" ? input.pat.trim() : "";

    if (serverUrl && pat && input.requestJson) {
      try {
        const deviceKey = await loadOrCreateTunnelDeviceKey(
          this.options.userDataDir,
          {
            fs: this.io,
            generateDeviceKey: this.generateDeviceKey,
            now: this.now,
          },
        );
        const expectedHost = new URL(serverUrl).host;
        await input.requestJson(`${serverUrl}/api/desktop/tunnel-revoke`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${pat}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ device_key: deviceKey }),
          allowSelfSignedCert: input.allowSelfSignedCert === true,
          expectedHost,
          timeoutMs: DEFAULT_ENROLL_TIMEOUT_MS,
        });
      } catch {
        // Server revocation is best-effort; always proceed to clear local netd state.
      }
    }

    if (this.controlPort !== null && this.controlToken) {
      try {
        const response = await this.controlRequest({
          port: this.controlPort,
          path: "/_local/reset-tunnel",
          method: "POST",
          token: this.controlToken,
          body: "{}",
          timeoutMs: DEFAULT_ENROLL_TIMEOUT_MS,
        });
        if (response.status >= 200 && response.status < 300) {
          const parsed = parseNetdStatusPayload(response.body, {
            canonicalHost: this.canonicalHost,
            proxyPort: this.proxyPort,
          });
          if (parsed) {
            this.updateSnapshot({ ...parsed, enrolled: false, tunnelReady: false });
            return this.getSnapshot();
          }
        }
      } catch {
        // Fall through to local snapshot reset.
      }
    }

    this.updateSnapshot({
      ...this.snapshot,
      enrolled: false,
      tunnelReady: false,
      relay: null,
    });
    return this.getSnapshot();
  }

  /* ------------------------------------------------------------------------ */
  /* Internals                                                                */
  /* ------------------------------------------------------------------------ */

  private async performEnrollIfNeeded(
    input: NetdEnrollInput,
  ): Promise<NetdEnrollResult> {
    if (this.activeTunnelConfig?.enabled !== true) {
      return {
        ok: false,
        enrolled: false,
        skipped: true,
        snapshot: this.getSnapshot(),
      };
    }

    const pat = typeof input.pat === "string" ? input.pat.trim() : "";
    if (!pat) {
      return {
        ok: false,
        enrolled: this.snapshot.enrolled,
        skipped: true,
        snapshot: this.getSnapshot(),
      };
    }

    if (this.controlPort === null || !this.controlToken) {
      return {
        ok: false,
        enrolled: this.snapshot.enrolled,
        skipped: true,
        snapshot: this.getSnapshot(),
        error: "bayclaw-netd 控制通道尚未就绪。",
      };
    }

    await this.refreshStatus();
    if (this.snapshot.enrolled) {
      return {
        ok: true,
        enrolled: true,
        skipped: true,
        snapshot: this.getSnapshot(),
      };
    }

    const normalizedServerUrl = normalizeServerUrl(input.serverUrl);
    if (!normalizedServerUrl) {
      return {
        ok: false,
        enrolled: false,
        snapshot: this.getSnapshot(),
        error: "服务端地址无效，无法执行隧道入网。",
      };
    }

    let deviceKey: string;
    try {
      deviceKey = await loadOrCreateTunnelDeviceKey(this.options.userDataDir, {
        fs: this.io,
        generateDeviceKey: this.generateDeviceKey,
        now: this.now,
      });
    } catch (error) {
      return {
        ok: false,
        enrolled: false,
        snapshot: this.getSnapshot(),
        error: errorMessage(error),
      };
    }

    let enrollResp: { status: number; body: string };
    try {
      const expectedHost = new URL(normalizedServerUrl).host;
      const requestBody: Record<string, string> = {
        device_key: deviceKey,
        device_name: input.deviceName.trim() || "desktop",
      };
      if (typeof input.patId === "string" && input.patId.trim()) {
        requestBody.pat_id = input.patId.trim();
      }
      enrollResp = await input.requestJson(
        `${normalizedServerUrl}/api/desktop/tunnel-enroll`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${pat}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(requestBody),
          allowSelfSignedCert: input.allowSelfSignedCert === true,
          expectedHost,
          timeoutMs: DEFAULT_ENROLL_TIMEOUT_MS,
        },
      );
    } catch (error) {
      return {
        ok: false,
        enrolled: false,
        snapshot: this.getSnapshot(),
        error: errorMessage(error),
      };
    }

    if (enrollResp.status < 200 || enrollResp.status >= 300) {
      return {
        ok: false,
        enrolled: false,
        snapshot: this.getSnapshot(),
        error: `隧道入网请求失败（HTTP ${enrollResp.status}）。`,
      };
    }

    const payload = parseEnrollServerResponse(enrollResp.body);
    if (!payload) {
      return {
        ok: false,
        enrolled: false,
        snapshot: this.getSnapshot(),
        error: "服务端返回的隧道入网配置缺少必要字段。",
      };
    }

    // Forward immediately in memory; `preAuthKey` is never written to logs or snapshots.
    if (this.controlPort === null || !this.controlToken) {
      return {
        ok: false,
        enrolled: false,
        snapshot: this.getSnapshot(),
        error: "bayclaw-netd 控制通道已断开。",
      };
    }

    try {
      const localResp = await this.controlRequest({
        port: this.controlPort,
        path: "/_local/enroll",
        method: "POST",
        token: this.controlToken,
        body: JSON.stringify(payload),
        timeoutMs: DEFAULT_ENROLL_TIMEOUT_MS,
      });
      if (localResp.status < 200 || localResp.status >= 300) {
        return {
          ok: false,
          enrolled: false,
          snapshot: this.getSnapshot(),
          error: `本地网络代理入网失败（HTTP ${localResp.status}）。`,
        };
      }
      const parsed = parseNetdStatusPayload(localResp.body, {
        canonicalHost: payload.canonicalHost ?? this.canonicalHost,
        proxyPort: this.proxyPort,
      });
      if (parsed) {
        this.updateSnapshot(parsed);
      } else {
        this.updateSnapshot({ ...this.snapshot, enrolled: true });
      }
      return {
        ok: true,
        enrolled: this.snapshot.enrolled,
        snapshot: this.getSnapshot(),
      };
    } catch (error) {
      return {
        ok: false,
        enrolled: false,
        snapshot: this.getSnapshot(),
        error: errorMessage(error),
      };
    }
  }

  private async launchProcess(myGeneration: number): Promise<void> {
    if (this.stopping || myGeneration !== this.generation) return;

    const tunnel = this.activeTunnelConfig;
    const canonicalHost = this.canonicalHost;
    if (!tunnel || !canonicalHost) return;

    const binaryPath = resolveNetdBinaryPath({
      env: this.env,
      resourcesDir: this.options.resourcesDir,
      platform: this.platform,
      existsSync: (targetPath) => this.io.existsSync(targetPath),
    });

    if (!binaryPath) {
      this.updateSnapshot(
        defaultNetworkTransportSnapshot({
          state: "error",
          canonicalHost,
          error: "未找到 bayclaw-netd 网络代理组件。",
        }),
      );
      return;
    }

    const stateDir = join(this.options.userDataDir, "netd-state");
    try {
      await this.io.mkdir(stateDir, { recursive: true, mode: 0o700 });
    } catch (error) {
      this.updateSnapshot(
        defaultNetworkTransportSnapshot({
          state: "error",
          canonicalHost,
          error: `无法创建网络状态目录：${errorMessage(error)}`,
        }),
      );
      return;
    }

    const token = this.generateControlToken();
    const args: string[] = [
      "--state-dir",
      stateDir,
      "--canonical-host",
      canonicalHost,
    ];
    if (tunnel.lanAddr) {
      args.push("--lan-addr", tunnel.lanAddr);
    }

    this.controlToken = token;
    this.controlPort = null;
    this.proxyPort = null;
    this.aiConnectionFactory = undefined;
    this.updateSnapshot(
      defaultNetworkTransportSnapshot({
        state: "starting",
        canonicalHost,
      }),
    );

    let child: NetdChildProcess;
    try {
      child = this.spawnImpl(binaryPath, args, {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: {
          ...this.env,
          BAYCLAW_NETD_CONTROL_TOKEN: token,
        },
      });
    } catch (error) {
      this.handleUnexpectedExit(
        myGeneration,
        `启动 bayclaw-netd 失败：${errorMessage(error)}`,
      );
      return;
    }

    this.child = child;

    const ready = await this.waitForReady(child, myGeneration);
    if (this.stopping || myGeneration !== this.generation) {
      if (this.child === child) {
        this.child = null;
        await this.terminateChild(child);
      }
      return;
    }

    if (!ready.ok) {
      if (this.child === child) {
        this.child = null;
        if (!ready.exited) {
          await this.terminateChild(child);
        }
      }
      this.handleUnexpectedExit(myGeneration, ready.error);
      return;
    }

    this.proxyPort = ready.info.proxyPort;
    this.controlPort = ready.info.controlPort;
    await this.writeProxyEndpointFile(canonicalHost, ready.info.proxyPort);
    this.updateSnapshot({
      ...this.snapshot,
      canonicalHost,
      proxyPort: ready.info.proxyPort,
    });

    const pacScript = buildCanonicalHostPacScript(
      canonicalHost,
      ready.info.proxyPort,
    );
    this.options.onProxyReady?.({
      proxyPort: ready.info.proxyPort,
      canonicalHost,
      pacScript,
    });

    const onRuntimeExit = (
      code: number | null,
      signal: NodeJS.Signals | null,
    ): void => {
      if (this.child !== child) return;
      this.child = null;
      this.controlPort = null;
      this.proxyPort = null;
      this.aiConnectionFactory = undefined;
      void this.clearProxyEndpointFile();
      if (this.stopping || myGeneration !== this.generation) return;
      const reason = signal
        ? `bayclaw-netd 因信号 ${signal} 异常退出`
        : `bayclaw-netd 异常退出（退出码 ${code ?? "未知"}）`;
      this.handleUnexpectedExit(myGeneration, reason);
    };
    const onRuntimeError = (error: Error): void => {
      if (this.child !== child) return;
      this.child = null;
      this.controlPort = null;
      this.proxyPort = null;
      this.aiConnectionFactory = undefined;
      void this.clearProxyEndpointFile();
      if (this.stopping || myGeneration !== this.generation) return;
      this.handleUnexpectedExit(
        myGeneration,
        `bayclaw-netd 进程错误：${error.message}`,
      );
    };

    child.once("exit", onRuntimeExit);
    child.on("error", onRuntimeError);

    this.startStableResetTimer(myGeneration);
    await this.refreshStatus();
    this.startPolling(myGeneration);
  }

  private async writeProxyEndpointFile(
    canonicalHost: string,
    proxyPort: number,
  ): Promise<void> {
    if (!isValidCanonicalHost(canonicalHost) || !isValidPort(proxyPort)) return;
    const filePath = resolveNetdProxyEndpointPath(this.options.userDataDir);
    try {
      const existing = await this.io.lstat(filePath).catch(() => null);
      if (existing?.isSymbolicLink()) return;
      await this.io.mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
      const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
      const payload = {
        schemaVersion: 1,
        canonicalHost,
        proxyPort,
        updatedAt: this.now().toISOString(),
      };
      await this.io.writeFile(tempPath, `${JSON.stringify(payload, null, 2)}\n`, {
        mode: 0o600,
      });
      try {
        await this.io.rename(tempPath, filePath);
      } catch {
        await this.io.unlink(filePath).catch(() => undefined);
        await this.io.rename(tempPath, filePath);
      }
    } catch {
      // Best-effort helper file; netd remains authoritative via in-memory port.
    }
  }

  private async clearProxyEndpointFile(): Promise<void> {
    const filePath = resolveNetdProxyEndpointPath(this.options.userDataDir);
    await this.io.unlink(filePath).catch(() => undefined);
  }

  private waitForReady(
    child: NetdChildProcess,
    myGeneration: number,
  ): Promise<
    { ok: true; info: NetdReadyInfo } | { ok: false; error: string; exited: boolean }
  > {
    return new Promise((resolve) => {
      let settled = false;
      let stdoutBuf = "";
      let timer: ReturnType<typeof setTimeout> | null = null;

      const finish = (
        result:
          | { ok: true; info: NetdReadyInfo }
          | { ok: false; error: string; exited: boolean },
      ): void => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        child.stdout?.removeListener("data", onStdoutData);
        child.removeListener("exit", onEarlyExit);
        child.removeListener("error", onEarlyError);
        resolve(result);
      };

      const onStdoutData = (chunk: Buffer | string): void => {
        if (settled || this.stopping || myGeneration !== this.generation) return;
        stdoutBuf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
        let newlineIdx = stdoutBuf.indexOf("\n");
        while (newlineIdx !== -1) {
          const line = stdoutBuf.slice(0, newlineIdx);
          stdoutBuf = stdoutBuf.slice(newlineIdx + 1);
          const info = parseNetdReadyLine(line);
          if (info) {
            finish({ ok: true, info });
            return;
          }
          newlineIdx = stdoutBuf.indexOf("\n");
        }
      };

      const onEarlyExit = (
        code: number | null,
        signal: NodeJS.Signals | null,
      ): void => {
        finish({
          ok: false,
          exited: true,
          error: signal
            ? `bayclaw-netd 启动前退出（信号 ${signal}）`
            : `bayclaw-netd 启动前退出（退出码 ${code ?? "未知"}）`,
        });
      };

      const onEarlyError = (error: Error): void => {
        finish({
          ok: false,
          exited: true,
          error: `bayclaw-netd 启动失败：${error.message}`,
        });
      };

      if (!child.stdout) {
        finish({
          ok: false,
          exited: false,
          error: "bayclaw-netd 未提供标准输出通道。",
        });
        return;
      }

      timer = setTimeout(() => {
        finish({
          ok: false,
          exited: false,
          error: "等待 bayclaw-netd 就绪握手超时。",
        });
      }, this.readyTimeoutMs);
      timer.unref?.();

      child.stdout.on("data", onStdoutData);
      child.once("exit", onEarlyExit);
      child.on("error", onEarlyError);
    });
  }

  private handleUnexpectedExit(myGeneration: number, reason: string): void {
    if (this.stopping || myGeneration !== this.generation) return;
    this.clearTimers();

    this.consecutiveRestarts += 1;
    if (this.consecutiveRestarts > this.maxConsecutiveRestarts) {
      this.updateSnapshot(
        defaultNetworkTransportSnapshot({
          state: "error",
          canonicalHost: this.canonicalHost,
          error: `${reason}（已达最大连续重启次数 ${this.maxConsecutiveRestarts} 次）`,
        }),
      );
      return;
    }

    const delayMs = Math.min(
      this.maxRestartDelayMs,
      this.baseRestartDelayMs * 2 ** (this.consecutiveRestarts - 1),
    );
    this.updateSnapshot(
      defaultNetworkTransportSnapshot({
        state: "starting",
        canonicalHost: this.canonicalHost,
        error: reason,
      }),
    );

    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.stopping || myGeneration !== this.generation) return;
      void this.launchProcess(myGeneration);
    }, delayMs);
    this.restartTimer.unref?.();
  }

  private startPolling(myGeneration: number): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.pollIntervalMs <= 0) return;
    this.pollTimer = setInterval(() => {
      if (this.stopping || myGeneration !== this.generation) return;
      void this.refreshStatus();
    }, this.pollIntervalMs);
    this.pollTimer.unref?.();
  }

  private startStableResetTimer(myGeneration: number): void {
    if (this.stableTimer) {
      clearTimeout(this.stableTimer);
      this.stableTimer = null;
    }
    if (this.stableResetMs <= 0) return;
    this.stableTimer = setTimeout(() => {
      this.stableTimer = null;
      if (this.stopping || myGeneration !== this.generation) return;
      this.consecutiveRestarts = 0;
    }, this.stableResetMs);
    this.stableTimer.unref?.();
  }

  private clearTimers(): void {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.stableTimer) {
      clearTimeout(this.stableTimer);
      this.stableTimer = null;
    }
  }

  private terminateChild(child: NetdChildProcess): Promise<void> {
    return new Promise<void>((resolve) => {
      let settled = false;
      let killTimer: ReturnType<typeof setTimeout> | null = null;

      const finish = (): void => {
        if (settled) return;
        settled = true;
        if (killTimer) {
          clearTimeout(killTimer);
          killTimer = null;
        }
        child.removeListener("exit", onExit);
        resolve();
      };

      const onExit = (): void => {
        finish();
      };

      child.once("exit", onExit);

      try {
        child.kill("SIGTERM");
      } catch {
        finish();
        return;
      }

      killTimer = setTimeout(() => {
        if (settled) return;
        if (this.platform === "win32" && typeof child.pid === "number" && child.pid > 0) {
          void this.killTreeWindows(child.pid).finally(() => {
            try {
              child.kill("SIGKILL");
            } catch {
              // Ignore already-exited process.
            }
            finish();
          });
          return;
        }
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore already-exited process.
        }
        finish();
      }, this.stopTimeoutMs);
      killTimer.unref?.();
    });
  }

  private updateSnapshot(next: NetworkTransportSnapshot): void {
    const prev = this.snapshot;
    this.snapshot = { ...next };
    if (!snapshotsEqual(prev, this.snapshot)) {
      this.options.onStatusChange?.(this.getSnapshot());
    }
  }
}
