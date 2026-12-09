import { execFile as nodeExecFile } from "node:child_process";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  HerdrAgentStatus,
  HerdrTerminalSummary,
} from "../shared/types";

export const DEFAULT_RPC_TIMEOUT_MS = 10_000;
export const DEFAULT_RECONNECT_BASE_MS = 250;
export const DEFAULT_RECONNECT_MAX_MS = 8_000;
export const DEFAULT_MAX_RECONNECT_ATTEMPTS = 5;
export const DEFAULT_READ_LINES = 300;
export const DEFAULT_READ_MAX_CHARS = 120_000;
export const MAX_FINISHED_TERMINALS = 30;
export const TRUNCATED_OUTPUT_PREFIX = "[已截断更早输出，仅展示最近内容]\n";
const MAX_SAFE_LABELS = 24;
const MAX_SAFE_LABEL_VALUE_CHARS = 200;

const VALID_STATUSES: readonly HerdrAgentStatus[] = [
  "working",
  "blocked",
  "done",
  "idle",
  "exited",
  "unknown",
];

const STATUS_ALIASES: Record<string, HerdrAgentStatus> = {
  running: "working",
  busy: "working",
  active: "working",
  working: "working",
  waiting: "blocked",
  pending: "blocked",
  blocked: "blocked",
  approval: "blocked",
  error: "blocked",
  complete: "done",
  completed: "done",
  finished: "done",
  done: "done",
  idle: "idle",
  ready: "idle",
  exited: "exited",
  stopped: "exited",
  dead: "exited",
  unknown: "unknown",
};

export function normalizeHerdrAgentStatus(value: unknown): HerdrAgentStatus {
  if (typeof value !== "string") return "unknown";
  const normalized = value.trim().toLowerCase();
  if ((VALID_STATUSES as readonly string[]).includes(normalized)) {
    return normalized as HerdrAgentStatus;
  }
  return STATUS_ALIASES[normalized] ?? "unknown";
}

/* -------------------------------------------------------------------------- */
/* Binary resolution                                                          */
/* -------------------------------------------------------------------------- */

export interface HerdrBinaryOptions {
  resourcesPath?: string | null;
  homeDir?: string;
  localAppDataDir?: string;
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  isFile?: (path: string) => boolean;
}

function defaultIsFile(target: string): boolean {
  try {
    return statSync(target).isFile();
  } catch {
    return false;
  }
}

function firstExistingFile(
  candidates: string[],
  isFile: (path: string) => boolean,
): string | null {
  for (const candidate of candidates) {
    if (candidate && isFile(candidate)) return candidate;
  }
  return null;
}

function pathCandidates(
  command: string,
  options: HerdrBinaryOptions,
): string[] {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const rawPath = platform === "win32" ? (env.Path ?? env.PATH ?? "") : (env.PATH ?? "");
  const dirs = rawPath.split(platform === "win32" ? ";" : ":").filter(Boolean);
  const names = platform === "win32" ? [`${command}.exe`, command] : [command];
  return dirs.flatMap((dir) => names.map((name) => join(dir, name)));
}

/**
 * Finds `hc` in the stable seeded bin directory, bundled app resources, or PATH.
 * Preferring the seeded path (`~/.local/bin/hc` or `%LOCALAPPDATA%\BayClaw\bin\hc.exe`)
 * avoids inode/mtime drift every time `BayClaw.app` is replaced in-place, which
 * otherwise causes `herdr-core` to reject new holders as stale builds.
 */
export function resolveHcBinary(options: HerdrBinaryOptions = {}): string | null {
  const platform = options.platform ?? process.platform;
  const home = options.homeDir ?? homedir();
  const localAppData =
    options.localAppDataDir ?? join(home, "AppData", "Local");
  const isFile = options.isFile ?? defaultIsFile;
  const exe = platform === "win32" ? "hc.exe" : "hc";

  const candidates: string[] = [];
  if (platform === "win32") {
    candidates.push(join(localAppData, "BayClaw", "bin", "hc.exe"));
    candidates.push(join(localAppData, "Programs", "herdr-core", "hc.exe"));
    candidates.push(join(home, ".local", "bin", "hc.exe"));
  } else {
    candidates.push(join(home, ".local", "bin", "hc"));
  }
  if (options.resourcesPath) {
    candidates.push(join(options.resourcesPath, "cli", exe));
    if (platform === "win32") {
      candidates.push(join(options.resourcesPath, "cli", "hc"));
    }
  }
  candidates.push(...pathCandidates("hc", options));
  return firstExistingFile(candidates, isFile);
}

/**
 * Matches `herdr-core` errors raised when the running core daemon's binary
 * build fingerprint (dev:inode:mtime:size) no longer matches the current `hc`
 * holder binary on disk — e.g. right after `BayClaw.app` updates in-place.
 */
export function isHerdrHolderStaleError(message: string): boolean {
  if (typeof message !== "string" || !message) return false;
  return /no holder|not current for core build/i.test(message);
}

export interface ParsedHerdrServerStatus {
  running: boolean;
  holderCurrent: boolean | null;
}

/** Parses `hc server status --json` output; returns null for non-JSON output. */
export function parseHerdrServerStatusJson(
  stdout: string,
): ParsedHerdrServerStatus | null {
  const trimmed = stdout.trim();
  if (!trimmed.startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  const record = asRecord(parsed);
  if (!record) return null;
  const pid = typeof record.pid === "number" && Number.isFinite(record.pid) ? record.pid : 0;
  const core = asRecord(record.core);
  const running = pid > 0 || Boolean(core && typeof core.id === "string" && core.id);
  let holderCurrent: boolean | null = null;
  if (record.holder === null) {
    holderCurrent = false;
  } else {
    const holder = asRecord(record.holder);
    if (holder && typeof holder.current === "boolean") {
      holderCurrent = holder.current;
    }
  }
  return { running, holderCurrent };
}

/** Finds the optional Herdr desktop app used by the "open in Herdr" action. */
export function resolveHerdrAppBinary(
  options: HerdrBinaryOptions = {},
): string | null {
  const platform = options.platform ?? process.platform;
  const home = options.homeDir ?? homedir();
  const localAppData =
    options.localAppDataDir ?? join(home, "AppData", "Local");
  const isFile = options.isFile ?? defaultIsFile;

  const candidates: string[] =
    platform === "win32"
      ? [
          join(localAppData, "Herdr", "herdr-app.exe"),
          ...pathCandidates("herdr-app", options),
        ]
      : [
          join(home, ".local", "bin", "herdr-app"),
          join(home, "Applications", "Herdr.app", "Contents", "MacOS", "Herdr"),
          "/Applications/Herdr.app/Contents/MacOS/Herdr",
        ];
  return firstExistingFile(candidates, isFile);
}

/* -------------------------------------------------------------------------- */
/* Terminal mapping                                                           */
/* -------------------------------------------------------------------------- */

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function firstString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function labelValue(
  labels: Record<string, unknown> | null,
  key: string,
): string | null {
  const value = labels?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function copySafeLabels(
  labels: Record<string, unknown> | null,
): Record<string, string> | undefined {
  if (!labels) return undefined;
  const result: Record<string, string> = {};
  let count = 0;
  for (const [key, value] of Object.entries(labels)) {
    if (count >= MAX_SAFE_LABELS) break;
    if (typeof key !== "string" || !key || typeof value !== "string") continue;
    result[key] =
      value.length > MAX_SAFE_LABEL_VALUE_CHARS
        ? value.slice(0, MAX_SAFE_LABEL_VALUE_CHARS)
        : value;
    count += 1;
  }
  return count > 0 ? result : undefined;
}

function parseTimestampMs(iso?: string): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Keeps every live terminal plus up to `MAX_FINISHED_TERMINALS` finished ones,
 * prioritizing BayClaw-managed tasks and newest finish/update timestamps.
 */
export function boundHerdrTerminals(
  terminals: readonly HerdrTerminalSummary[],
  maxFinished = MAX_FINISHED_TERMINALS,
): HerdrTerminalSummary[] {
  const alive: HerdrTerminalSummary[] = [];
  const finished: HerdrTerminalSummary[] = [];
  for (const terminal of terminals) {
    if (terminal.alive) alive.push(terminal);
    else finished.push(terminal);
  }
  if (finished.length <= maxFinished) {
    return [...alive, ...finished];
  }
  finished.sort((a, b) => {
    if (a.managedByBayclaw !== b.managedByBayclaw) {
      return a.managedByBayclaw ? -1 : 1;
    }
    const timeA = parseTimestampMs(a.finishedAt ?? a.updatedAt);
    const timeB = parseTimestampMs(b.finishedAt ?? b.updatedAt);
    return timeB - timeA;
  });
  return [...alive, ...finished.slice(0, Math.max(0, maxFinished))];
}

function parseHcVersion(stdout: string): string | null {
  const firstLine = stdout.trim().split(/\r?\n/)[0]?.trim() ?? "";
  if (!firstLine) return null;
  const match = firstLine.match(/\b(\d+\.\d+(?:\.\d+[^\s]*)?)/);
  return match ? `hc ${match[1]}` : null;
}

/** Maps one raw `hc` terminal record into the shell's summary shape. */
export function mapHerdrTerminal(
  raw: unknown,
  now: () => Date = () => new Date(),
): HerdrTerminalSummary {
  const record = asRecord(raw);
  const labels = asRecord(record?.labels);
  const address = firstString(record?.address, record?.id, record?.terminalId);
  const name = firstString(record?.name, record?.title, address);

  // Real `hc 0.1.23` reports status as null, a string, or an object
  // `{ state: "idle" | "working" | "done" | "blocked" | "error", app?: string, ... }`.
  const labelStatus =
    labelValue(labels, "bayclaw.status") ??
    labelValue(labels, "helixhelm.status");
  const rawStatus = record?.status;
  const statusRecord = asRecord(rawStatus);
  const objectStatus = statusRecord?.state;
  const foregroundRecord = asRecord(record?.foreground);
  const lifecycle = typeof record?.state === "string" ? record.state : undefined;
  const managedLabel = labelValue(labels, "bayclaw.managed");
  const managedByBayclaw =
    managedLabel === "true" ||
    managedLabel === "1" ||
    record?.managedByBayclaw === true;

  let status = normalizeHerdrAgentStatus(
    labelStatus ??
      objectStatus ??
      rawStatus ??
      record?.agentStatus ??
      record?.osc7501,
  );
  if (status === "unknown") {
    // A finished process that never labelled itself is exited, not unknown.
    if (lifecycle === "finished") status = "exited";
    // Non-interactive BayClaw-managed runs (e.g. `opencode run --auto`, `codex exec`,
    // `claude -p`, self-check) do not emit OSC 7501; while live they are actively working.
    else if (lifecycle === "live" && managedByBayclaw) status = "working";
  }

  const argv = Array.isArray(record?.argv)
    ? record.argv.filter((value): value is string => typeof value === "string")
    : [];
  const command = firstString(record?.command, record?.cmd, argv.join(" "));
  const cwd = firstString(record?.cwd, record?.workdir, record?.workingDirectory);
  const agentId =
    labelValue(labels, "bayclaw.agent") ??
    (firstString(
      record?.agentId,
      record?.agent,
      statusRecord?.app,
      foregroundRecord?.name,
    ) || null);
  const parent =
    labelValue(labels, "bayclaw.parent") ??
    (firstString(record?.parent) || null);
  const title =
    labelValue(labels, "bayclaw.title") ??
    labelValue(labels, "helixhelm.title");
  const runId =
    labelValue(labels, "bayclaw.run_id") ??
    (firstString(record?.name) || null);
  const source = labelValue(labels, "bayclaw.source");
  const turn =
    typeof record?.turn === "number" && Number.isFinite(record.turn)
      ? record.turn
      : undefined;
  const exitCode =
    typeof record?.exit_code === "number"
      ? record.exit_code
      : typeof record?.exitCode === "number"
        ? record.exitCode
        : record?.exit_code === null || record?.exitCode === null
          ? null
          : undefined;
  const reason = firstString(record?.reason) || undefined;
  const where = firstString(record?.where, labelValue(labels, "where")) || undefined;
  const createdAt =
    epochIso(record?.created_ms) ??
    (firstString(record?.createdAt, record?.created_at) || undefined);
  const finishedAt =
    epochIso(record?.finished_ms) ??
    (firstString(record?.finishedAt, record?.finished_at) || undefined);
  const safeLabels = copySafeLabels(labels);
  const machine =
    firstString(record?.machine) ||
    (address.includes("/") ? address.split("/")[0] : "") ||
    undefined;
  const keep = record?.keep !== undefined ? Boolean(record.keep) : undefined;

  let alive: boolean;
  if (record?.alive === false || record?.exited === true) alive = false;
  else if (lifecycle === "finished") alive = false;
  else if (lifecycle === "live") alive = true;
  else alive = status !== "exited";

  const updatedAt =
    epochIso(record?.status_ms) ??
    epochIso(record?.finished_ms) ??
    epochIso(record?.created_ms) ??
    (firstString(record?.updatedAt, record?.updated_at) || now().toISOString());

  return {
    address,
    name,
    status,
    cwd,
    command,
    managedByBayclaw,
    ...(agentId ? { agentId } : {}),
    ...(parent ? { parent } : {}),
    ...(title ? { title } : {}),
    ...(runId ? { runId } : {}),
    ...(source ? { source } : {}),
    ...(turn !== undefined ? { turn } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(reason ? { reason } : {}),
    ...(where ? { where } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(finishedAt ? { finishedAt } : {}),
    ...(safeLabels ? { labels: safeLabels } : {}),
    ...(machine ? { machine } : {}),
    ...(keep !== undefined ? { keep } : {}),
    alive,
    updatedAt,
  };
}

function epochIso(value: unknown): string | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return new Date(value).toISOString();
}

/* -------------------------------------------------------------------------- */
/* JSON-RPC 2.0 client over newline-delimited stdio                           */
/* -------------------------------------------------------------------------- */

export interface HerdrRpcTransport {
  write(data: string): void;
  onData(listener: (chunk: string) => void): void;
  onClose(listener: (error?: Error) => void): void;
  close(): void;
}

export interface HerdrConnectProcess {
  stdin: { write(data: string): unknown; end?(): void };
  stdout: {
    setEncoding?(encoding: string): unknown;
    on(event: "data", listener: (chunk: string | Buffer) => void): unknown;
  };
  on(event: string, listener: (...args: any[]) => void): unknown;
  kill?(signal?: NodeJS.Signals | number): boolean;
}

/** Adapts a spawned `hc connect` child process to the transport contract. */
export function createStdioTransport(
  child: HerdrConnectProcess,
): HerdrRpcTransport {
  let dataListener: ((chunk: string) => void) | null = null;
  let closeListener: ((error?: Error) => void) | null = null;
  let closed = false;

  child.stdout.setEncoding?.("utf8");
  child.stdout.on("data", (chunk) => {
    if (dataListener) dataListener(String(chunk));
  });
  child.on("close", () => {
    if (closed) return;
    closed = true;
    closeListener?.();
  });
  child.on("error", (error: Error) => {
    if (closed) return;
    closed = true;
    closeListener?.(error);
  });

  return {
    write(data) {
      child.stdin.write(data);
    },
    onData(listener) {
      dataListener = listener;
    },
    onClose(listener) {
      closeListener = listener;
    },
    close() {
      if (closed) return;
      closed = true;
      try {
        child.stdin.end?.();
      } catch {
        // The pipe may already be gone.
      }
      try {
        child.kill?.("SIGTERM");
      } catch {
        // Already exited.
      }
    },
  };
}

export class HerdrRpcError extends Error {
  readonly code: number | string | null;
  readonly data: unknown;

  constructor(message: string, code: number | string | null = null, data?: unknown) {
    super(message);
    this.name = "HerdrRpcError";
    this.code = code;
    this.data = data;
  }
}

export class HerdrRpcDisconnectedError extends Error {
  constructor(message = "The herdr-core connection closed") {
    super(message);
    this.name = "HerdrRpcDisconnectedError";
  }
}

export interface HerdrRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

export interface HerdrRpcClientOptions {
  transport: HerdrRpcTransport;
  requestTimeoutMs?: number;
  onNotification?: (notification: HerdrRpcNotification) => void;
  onDisconnect?: (error?: Error) => void;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
  method: string;
}

/**
 * Minimal OpenRPC/JSON-RPC 2.0 client. Requests are framed one JSON document
 * per line; notifications are forwarded to the caller.
 */
export class HerdrRpcClient {
  private readonly transport: HerdrRpcTransport;
  private readonly requestTimeoutMs: number;
  private readonly onNotification?: (notification: HerdrRpcNotification) => void;
  private readonly onDisconnect?: (error?: Error) => void;
  private readonly pending = new Map<number, PendingRequest>();
  private nextId = 1;
  private buffer = "";
  private connected = false;
  private closed = false;

  constructor(options: HerdrRpcClientOptions) {
    this.transport = options.transport;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    this.onNotification = options.onNotification;
    this.onDisconnect = options.onDisconnect;
  }

  connect(): void {
    if (this.connected || this.closed) return;
    this.connected = true;
    this.transport.onData((chunk) => this.handleData(chunk));
    this.transport.onClose((error) => this.handleClose(error));
  }

  request<T = unknown>(method: string, params?: unknown): Promise<T> {
    if (this.closed || !this.connected) {
      return Promise.reject(new HerdrRpcDisconnectedError());
    }
    const id = this.nextId;
    this.nextId += 1;

    return new Promise<T>((resolvePromise, rejectPromise) => {
      const timer =
        this.requestTimeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              rejectPromise(
                new HerdrRpcError(`Request timed out: ${method}`),
              );
            }, this.requestTimeoutMs)
          : null;

      this.pending.set(id, {
        resolve: (value) => resolvePromise(value as T),
        reject: rejectPromise,
        timer,
        method,
      });

      try {
        this.transport.write(
          `${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) })}\n`,
        );
      } catch (error) {
        this.pending.delete(id);
        if (timer) clearTimeout(timer);
        rejectPromise(
          error instanceof Error ? error : new Error(String(error)),
        );
      }
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.closed || !this.connected) return;
    this.transport.write(
      `${JSON.stringify({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) })}\n`,
    );
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.connected = false;
    this.rejectPending(new HerdrRpcDisconnectedError());
    this.transport.close();
  }

  isClosed(): boolean {
    return this.closed;
  }

  private handleData(chunk: string): void {
    this.buffer += chunk;
    let newlineIndex = this.buffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = this.buffer.slice(0, newlineIndex).trim();
      this.buffer = this.buffer.slice(newlineIndex + 1);
      if (line) this.handleMessage(line);
      newlineIndex = this.buffer.indexOf("\n");
    }
  }

  private handleMessage(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (Array.isArray(parsed)) {
      for (const message of parsed) this.handleMessageObject(message);
      return;
    }
    this.handleMessageObject(parsed);
  }

  private handleMessageObject(value: unknown): void {
    const message = asRecord(value);
    if (!message) return;

    if (typeof message.id === "number" && this.pending.has(message.id)) {
      const pending = this.pending.get(message.id) as PendingRequest;
      this.pending.delete(message.id);
      if (pending.timer) clearTimeout(pending.timer);
      const error = asRecord(message.error);
      if (error) {
        const code =
          typeof error.code === "number" || typeof error.code === "string"
            ? error.code
            : null;
        const text =
          typeof error.message === "string" ? error.message : "JSON-RPC error";
        pending.reject(new HerdrRpcError(text, code, error.data));
      } else {
        pending.resolve(message.result);
      }
      return;
    }

    if (typeof message.method === "string") {
      this.onNotification?.({
        jsonrpc: "2.0",
        method: message.method,
        params: message.params,
      });
    }
  }

  private handleClose(error?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.connected = false;
    this.rejectPending(new HerdrRpcDisconnectedError());
    this.onDisconnect?.(error);
  }

  private rejectPending(error: Error): void {
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(error);
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Bridge                                                                     */
/* -------------------------------------------------------------------------- */

export interface HerdrCommandResult {
  stdout: string;
  stderr?: string;
  code?: number | null;
}

export type HerdrRunCommand = (
  file: string,
  args: string[],
  options?: { env?: NodeJS.ProcessEnv },
) => Promise<HerdrCommandResult>;

export type HerdrSpawnConnect = (
  command: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; stdio: "pipe"; windowsHide?: boolean },
) => HerdrConnectProcess;

const defaultRunCommand: HerdrRunCommand = (file, args) =>
  new Promise((resolvePromise, rejectPromise) => {
    nodeExecFile(file, args, { windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        rejectPromise(error);
        return;
      }
      resolvePromise({ stdout: String(stdout), stderr: String(stderr) });
    });
  });

const defaultSpawnConnect: HerdrSpawnConnect = (command, args, options) => {
  // Lazy require keeps the module importable in a plain Node test process.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { spawn } = require("node:child_process") as typeof import("node:child_process");
  return spawn(command, args, options) as unknown as HerdrConnectProcess;
};

export interface HerdrTerminalRunParams {
  name: string;
  cwd: string;
  argv: string[];
  labels?: Record<string, string>;
  bg?: boolean;
}

export interface HerdrBridgeOptions extends HerdrBinaryOptions {
  runCommand?: HerdrRunCommand;
  spawnConnect?: HerdrSpawnConnect;
  requestTimeoutMs?: number;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
  maxReconnectAttempts?: number;
  autoReconnect?: boolean;
  now?: () => Date;
  scheduleReconnect?: (callback: () => void, delayMs: number) => unknown;
  /** Delay before a debounced `terminal.list` after a `missed` notification. */
  missedRefreshDelayMs?: number;
  onTerminalsChanged?: (terminals: HerdrTerminalSummary[]) => void;
  onTerminalEvent?: (notification: HerdrRpcNotification) => void;
  onWorkspaceDocChange?: () => void;
}

/** Bounded exponential backoff for reconnect attempts. */
export function computeReconnectDelay(
  attempt: number,
  baseMs = DEFAULT_RECONNECT_BASE_MS,
  maxMs = DEFAULT_RECONNECT_MAX_MS,
): number {
  const safeAttempt = Math.max(0, Math.floor(attempt));
  const delay = baseMs * 2 ** safeAttempt;
  return Math.min(maxMs, Math.max(0, delay));
}

/**
 * Owns `hc server`, the `hc connect` child process, and the terminal cache
 * used by the local execution surfaces. Missing `hc` reports `available: false`.
 */
export class HerdrBridge {
  private readonly options: HerdrBridgeOptions;
  private readonly runCommand: HerdrRunCommand;
  private readonly spawnConnect: HerdrSpawnConnect;
  private client: HerdrRpcClient | null = null;
  private eventClient: HerdrRpcClient | null = null;
  private connectProcess: HerdrConnectProcess | null = null;
  private eventConnectProcess: HerdrConnectProcess | null = null;
  private terminals: HerdrTerminalSummary[] = [];
  private available = false;
  private hcVersion: string | null = null;
  private starting: Promise<void> | null = null;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private missedRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private manualStop = false;
  private suppressDisconnect = false;

  constructor(options: HerdrBridgeOptions = {}) {
    this.options = options;
    this.runCommand = options.runCommand ?? defaultRunCommand;
    this.spawnConnect = options.spawnConnect ?? defaultSpawnConnect;
  }

  isAvailable(): boolean {
    return this.available;
  }

  getHcVersion(): string | null {
    return this.hcVersion;
  }

  getTerminals(): HerdrTerminalSummary[] {
    return this.terminals.map((terminal) => ({
      ...terminal,
      ...(terminal.labels ? { labels: { ...terminal.labels } } : {}),
    }));
  }

  getHcBinary(): string | null {
    return resolveHcBinary(this.options);
  }

  getHerdrAppBinary(): string | null {
    return resolveHerdrAppBinary(this.options);
  }

  /** Connects to `hc`, starting the local server first when needed. */
  async start(): Promise<void> {
    if (this.starting) return this.starting;
    this.manualStop = false;
    this.starting = this.doStart().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async doStart(): Promise<void> {
    const hcBinary = this.getHcBinary();
    if (!hcBinary) {
      this.available = false;
      this.hcVersion = null;
      return;
    }
    if (!this.hcVersion) {
      try {
        const versionResult = await this.runCommand(hcBinary, ["-V"]);
        this.hcVersion = parseHcVersion(versionResult.stdout);
      } catch {
        // Best-effort version probe; never blocks startup.
      }
    }
    await this.ensureServer(hcBinary);
    try {
      await this.connect(hcBinary);
    } catch {
      this.available = false;
    }
  }

  private async ensureServer(hcBinary: string): Promise<void> {
    let statusText = "";
    try {
      const status = await this.runCommand(hcBinary, ["server", "status", "--json"]);
      statusText = status.stdout;
    } catch {
      try {
        const fallback = await this.runCommand(hcBinary, ["server", "status"]);
        statusText = fallback.stdout;
      } catch {
        statusText = "";
      }
    }

    const parsedJson = parseHerdrServerStatusJson(statusText);
    if (parsedJson) {
      if (!parsedJson.running) {
        try {
          await this.runCommand(hcBinary, ["server", "start"]);
        } catch {
          // A failed start surfaces when the connect attempt also fails.
        }
      } else if (parsedJson.holderCurrent === false) {
        // Core is running from an older binary/inode (e.g. after app upgrade);
        // `hc server restart` switches core cleanly while keeping running programs alive.
        try {
          await this.runCommand(hcBinary, ["server", "restart"]);
        } catch {
          // Best-effort recovery; connect/run paths will retry if needed.
        }
      }
      return;
    }

    const looksRunning = /running|active|listening|ok\b|up\b/i.test(statusText);
    const looksStopped = /stopped|not running|inactive|down|offline/i.test(statusText);
    if (!looksRunning || looksStopped || !statusText.trim()) {
      try {
        await this.runCommand(hcBinary, ["server", "start"]);
      } catch {
        // A failed start surfaces when the connect attempt also fails.
      }
    }
  }

  /**
   * Restarts `herdr-core` cleanly onto the current `hc` binary (keeping running
   * programs alive) and re-establishes the RPC + event streams.
   */
  async restartServer(): Promise<boolean> {
    const hcBinary = this.getHcBinary();
    if (!hcBinary) return false;
    try {
      await this.runCommand(hcBinary, ["server", "restart"]);
    } catch {
      try {
        await this.runCommand(hcBinary, ["server", "start"]);
      } catch {
        return false;
      }
    }
    try {
      await this.connect(hcBinary);
      return true;
    } catch {
      this.available = false;
      return false;
    }
  }

  private spawnTransport(hcBinary: string): {
    process: HerdrConnectProcess;
    transport: HerdrRpcTransport;
    client: HerdrRpcClient;
  } {
    const child = this.spawnConnect(hcBinary, ["connect"], {
      stdio: "pipe",
      windowsHide: true,
      ...(this.options.env ? { env: this.options.env as NodeJS.ProcessEnv } : {}),
    });
    const transport = createStdioTransport(child);
    const client = new HerdrRpcClient({
      transport,
      requestTimeoutMs: this.options.requestTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS,
      onNotification: (notification) => this.handleNotification(notification),
      onDisconnect: (error) => this.handleDisconnect(error),
    });
    client.connect();
    return { process: child, transport, client };
  }

  /**
   * Opens two independent `hc connect` transports. `hc` turns a connection
   * notification-only after `events.subscribe`, so terminal RPCs must stay on
   * a clean stream while a dedicated event stream receives the initial
   * `{ seq, terminals }` result plus every later notification.
   */
  private async connect(hcBinary: string): Promise<void> {
    this.closeTransports();

    const rpc = this.spawnTransport(hcBinary);
    this.connectProcess = rpc.process;
    this.client = rpc.client;

    const events = this.spawnTransport(hcBinary);
    this.eventConnectProcess = events.process;
    this.eventClient = events.client;

    await rpc.client.request("hello", { generation: 1 }).catch(() => undefined);
    await events.client.request("hello", { generation: 1 }).catch(() => undefined);

    const subscription = await events.client
      .request("events.subscribe", {})
      .catch(() => undefined);
    const initial = subscription === undefined ? [] : extractTerminalList(subscription);
    const now = this.options.now ?? (() => new Date());
    const initialTerminals = boundHerdrTerminals(
      initial.map((raw) => mapHerdrTerminal(raw, now)),
    );
    if (initialTerminals.length > 0) {
      this.terminals = initialTerminals;
      this.emitTerminals();
    }

    this.available = true;
    this.reconnectAttempts = 0;
    await this.refresh();
    // The subscribe snapshot is authoritative when the immediate list read
    // races it and comes back empty.
    if (this.terminals.length === 0 && initialTerminals.length > 0) {
      this.terminals = initialTerminals;
      this.emitTerminals();
    }
  }

  private closeTransports(): void {
    this.suppressDisconnect = true;
    try {
      this.client?.close();
      this.eventClient?.close();
      this.client = null;
      this.eventClient = null;
      if (this.connectProcess?.kill) {
        try {
          this.connectProcess.kill("SIGTERM");
        } catch {
          // Already exited.
        }
      }
      if (this.eventConnectProcess?.kill) {
        try {
          this.eventConnectProcess.kill("SIGTERM");
        } catch {
          // Already exited.
        }
      }
      this.connectProcess = null;
      this.eventConnectProcess = null;
    } finally {
      this.suppressDisconnect = false;
    }
  }

  private handleDisconnect(error?: Error): void {
    if (this.suppressDisconnect) return;
    this.available = false;
    if (this.manualStop) return;
    if (this.options.autoReconnect === false) return;
    const maxAttempts =
      this.options.maxReconnectAttempts ?? DEFAULT_MAX_RECONNECT_ATTEMPTS;
    if (this.reconnectAttempts >= maxAttempts) return;

    const delay = computeReconnectDelay(
      this.reconnectAttempts,
      this.options.reconnectBaseDelayMs ?? DEFAULT_RECONNECT_BASE_MS,
      this.options.reconnectMaxDelayMs ?? DEFAULT_RECONNECT_MAX_MS,
    );
    this.reconnectAttempts += 1;
    const schedule =
      this.options.scheduleReconnect ??
      ((callback: () => void, ms: number) => setTimeout(callback, ms));
    this.clearReconnectTimer();
    this.reconnectTimer = schedule(() => {
      this.reconnectTimer = null;
      if (this.manualStop) return;
      void this.start()
        .then(() => {
          if (!this.available) this.handleDisconnect(error);
        })
        .catch(() => {
          this.handleDisconnect(error);
        });
    }, delay) as ReturnType<typeof setTimeout>;
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  /** Detaches from `hc` without stopping the shared server. */
  async stop(): Promise<void> {
    this.manualStop = true;
    this.clearReconnectTimer();
    this.clearMissedRefreshTimer();
    this.available = false;
    this.closeTransports();
    this.terminals = [];
    this.emitTerminals();
  }

  private async refresh(): Promise<void> {
    try {
      await this.listTerminals();
    } catch {
      // Keep the previous cache; the reconnect loop will retry.
    }
  }

  private emitTerminals(): void {
    this.options.onTerminalsChanged?.(this.getTerminals());
  }

  private clearMissedRefreshTimer(): void {
    if (this.missedRefreshTimer) {
      clearTimeout(this.missedRefreshTimer);
      this.missedRefreshTimer = null;
    }
  }

  /**
   * A `missed` (or unrecognised) terminal notification means this client may
   * have dropped events, so the safe recovery is a debounced fresh list.
   */
  private scheduleMissedRefresh(): void {
    if (this.missedRefreshTimer) return;
    const delay = this.options.missedRefreshDelayMs ?? 50;
    const refresh = (): void => {
      this.missedRefreshTimer = null;
      void this.listTerminals().catch(() => undefined);
    };
    if (delay <= 0) {
      refresh();
      return;
    }
    this.missedRefreshTimer = setTimeout(refresh, delay);
  }

  private handleNotification(notification: HerdrRpcNotification): void {
    this.options.onTerminalEvent?.(notification);
    const params = asRecord(notification.params);
    // Real `hc 0.1.23` emits `{ method: "event", params: { type: "created"|"foreground"|"labels"|"status"|"finished"|"removed", terminal: "t8p", data: {...} } }`.
    // Legacy/custom wrappers may also place fields under `params.params` or `params.terminal`.
    const eventType =
      typeof params?.type === "string" ? params.type.trim().toLowerCase() : "";
    const dataRecord = asRecord(params?.data);
    const inner = asRecord(params?.params);

    if (eventType === "doc") {
      const docName = firstString(params?.name, dataRecord?.name, inner?.name);
      if (docName === "herdr-app") {
        this.options.onWorkspaceDocChange?.();
      }
      return;
    }
    const method = String(inner?.method ?? params?.method ?? notification.method);
    const rawTerminal = params?.terminal ?? inner?.terminal;
    const nestedTerminal = asRecord(rawTerminal);

    const directRecord = nestedTerminal ?? dataRecord ?? inner ?? params;
    if (!directRecord) {
      if (/terminal|missed|event/i.test(method)) this.scheduleMissedRefresh();
      return;
    }

    const address = firstString(
      directRecord.address,
      directRecord.id,
      directRecord.terminalId,
      typeof rawTerminal === "string" ? rawTerminal : undefined,
      typeof inner?.terminal === "string" ? inner.terminal : undefined,
      typeof params?.address === "string" ? params.address : undefined,
    );
    if (!address) {
      if (/terminal|missed|event/i.test(method)) this.scheduleMissedRefresh();
      return;
    }

    const now = this.options.now ?? (() => new Date());
    const index = this.terminals.findIndex((terminal) => terminal.address === address);

    if (eventType === "removed" || eventType === "deleted") {
      if (index !== -1) {
        this.terminals = this.terminals.filter((terminal) => terminal.address !== address);
        this.emitTerminals();
      }
      return;
    }

    if (eventType === "foreground") {
      if (index === -1) return;
      const current = this.terminals[index] as HerdrTerminalSummary;
      const fgCwd = firstString(dataRecord?.cwd);
      const fgArgv = Array.isArray(dataRecord?.argv)
        ? dataRecord.argv.filter((value): value is string => typeof value === "string")
        : [];
      const fgCmd = fgArgv.join(" ");
      const fgApp = firstString(dataRecord?.name);
      this.terminals = this.terminals.map((terminal, terminalIndex) =>
        terminalIndex === index
          ? {
              ...current,
              updatedAt: now().toISOString(),
              ...(fgCwd ? { cwd: fgCwd } : {}),
              ...(fgCmd ? { command: fgCmd } : {}),
              ...(!current.agentId && fgApp ? { agentId: fgApp } : {}),
            }
          : terminal,
      );
      this.emitTerminals();
      return;
    }

    const record: Record<string, unknown> = { ...directRecord, address };
    if (eventType === "finished") {
      record.state = "finished";
      record.alive = false;
    } else if (eventType === "created" && record.state === undefined) {
      record.state = "live";
    }
    if (record.status === undefined && params?.status !== undefined) {
      record.status = params.status;
    }
    if (eventType === "status" && record.status === undefined && dataRecord?.state !== undefined) {
      record.status = dataRecord;
    }
    const mapped = mapHerdrTerminal(record, now);

    if (index === -1) {
      this.terminals = boundHerdrTerminals([...this.terminals, mapped]);
    } else {
      const current = this.terminals[index] as HerdrTerminalSummary;
      const isLabelOnlyEvent = eventType === "labels";
      const nextManaged = current.managedByBayclaw || mapped.managedByBayclaw;
      const nextAlive =
        eventType === "finished"
          ? false
          : isLabelOnlyEvent || eventType === "status"
            ? current.alive
            : mapped.alive;
      let nextStatus =
        eventType === "finished"
          ? "exited"
          : mapped.status === "unknown"
            ? current.status
            : mapped.status;
      if (nextAlive && nextManaged && nextStatus === "unknown") {
        nextStatus = "working";
      }
      const nextName =
        isLabelOnlyEvent || eventType === "finished" || eventType === "status"
          ? current.name
          : mapped.name && mapped.name !== address
            ? mapped.name
            : current.name;

      this.terminals = boundHerdrTerminals(
        this.terminals.map((terminal, terminalIndex) =>
          terminalIndex === index
            ? {
                ...current,
                name: nextName,
                status: nextStatus,
                alive: nextAlive,
                managedByBayclaw: nextManaged,
                updatedAt: mapped.updatedAt,
                ...(mapped.cwd ? { cwd: mapped.cwd } : {}),
                ...(mapped.command ? { command: mapped.command } : {}),
                ...(mapped.agentId ? { agentId: mapped.agentId } : {}),
                ...(mapped.parent ? { parent: mapped.parent } : {}),
                ...(mapped.title ? { title: mapped.title } : {}),
                ...(mapped.runId ? { runId: mapped.runId } : {}),
                ...(mapped.source ? { source: mapped.source } : {}),
                ...(mapped.turn !== undefined ? { turn: mapped.turn } : {}),
                ...(mapped.exitCode !== undefined ? { exitCode: mapped.exitCode } : {}),
                ...(mapped.reason ? { reason: mapped.reason } : {}),
                ...(mapped.where ? { where: mapped.where } : {}),
                ...(mapped.createdAt ? { createdAt: mapped.createdAt } : {}),
                ...(mapped.finishedAt ? { finishedAt: mapped.finishedAt } : {}),
                ...(mapped.labels ? { labels: mapped.labels } : {}),
                ...(mapped.machine ? { machine: mapped.machine } : {}),
                ...(mapped.keep !== undefined ? { keep: mapped.keep } : {}),
              }
            : terminal,
        ),
      );
    }
    this.emitTerminals();
  }

  async listTerminals(): Promise<HerdrTerminalSummary[]> {
    if (!this.client) return this.getTerminals();
    const result = await this.client.request("terminal.list", { all: true });
    const list = extractTerminalList(result);
    const now = this.options.now ?? (() => new Date());
    this.terminals = boundHerdrTerminals(
      list.map((raw) => mapHerdrTerminal(raw, now)),
    );
    this.emitTerminals();
    return this.getTerminals();
  }

  async readTerminal(
    address: string,
    options?: { lines?: number; maxChars?: number },
  ): Promise<string> {
    if (!this.client) return "";
    const lines =
      typeof options?.lines === "number" && Number.isFinite(options.lines) && options.lines > 0
        ? Math.floor(options.lines)
        : DEFAULT_READ_LINES;
    const maxChars =
      typeof options?.maxChars === "number" &&
      Number.isFinite(options.maxChars) &&
      options.maxChars > 0
        ? Math.floor(options.maxChars)
        : DEFAULT_READ_MAX_CHARS;
    const result = await this.client.request("terminal.read", {
      terminal: address,
      lines,
    });
    const text = extractTerminalText(result);
    if (text.length > maxChars) {
      return `${TRUNCATED_OUTPUT_PREFIX}${text.slice(text.length - maxChars)}`;
    }
    return text;
  }

  async sendTerminalInput(
    address: string,
    text: string,
    options?: { force?: boolean },
  ): Promise<void> {
    if (!this.client) {
      throw new HerdrRpcDisconnectedError();
    }
    await this.client.request("terminal.send", {
      terminal: address,
      text,
      force: Boolean(options?.force),
      wait: false,
    });
  }

  async sendTerminalKeys(address: string, keys: string[]): Promise<void> {
    if (!this.client) {
      throw new HerdrRpcDisconnectedError();
    }
    await this.client.request("terminal.keys", {
      terminal: address,
      keys,
    });
  }

  async removeTerminal(address: string): Promise<void> {
    if (!this.client) {
      throw new HerdrRpcDisconnectedError();
    }
    await this.client.request("terminal.rm", { terminal: address });
    void this.refresh();
  }

  /** Runs an Agent with an explicit argv array; no shell string is built. */
  async runTerminal(
    params: HerdrTerminalRunParams,
  ): Promise<{ address: string }> {
    if (!this.client) {
      throw new HerdrRpcDisconnectedError();
    }
    if (
      !Array.isArray(params.argv) ||
      params.argv.length === 0 ||
      params.argv.some((value) => typeof value !== "string")
    ) {
      throw new Error("terminal.run requires a non-empty explicit argv array");
    }
    if (typeof params.cwd !== "string" || !params.cwd) {
      throw new Error("terminal.run requires an explicit cwd");
    }
    if (typeof params.name !== "string" || !params.name) {
      throw new Error("terminal.run requires an explicit name");
    }

    const payload = {
      name: params.name,
      cwd: params.cwd,
      argv: params.argv,
      ...(params.labels ? { labels: params.labels } : {}),
      wait: params.bg === false,
    };

    let result: unknown;
    try {
      result = await this.client.request("terminal.run", payload);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!isHerdrHolderStaleError(message)) throw error;
      const restarted = await this.restartServer();
      if (!restarted || !this.client) throw error;
      result = await this.client.request("terminal.run", payload);
    }
    const record = asRecord(result);
    const address = firstString(record?.address, record?.id, record?.terminalId);
    return { address };
  }

  async interruptTerminal(address: string): Promise<void> {
    if (!this.client) return;
    await this.client.request("terminal.interrupt", { terminal: address });
  }

  async killTerminal(address: string): Promise<void> {
    if (!this.client) return;
    await this.client.request("terminal.kill", { terminal: address });
  }

  /** Mounts a background terminal in the optional Herdr desktop app. */
  async openInHerdrApp(
    address: string,
  ): Promise<{ ok: boolean; error?: string }> {
    const appBinary = this.getHerdrAppBinary();
    if (!appBinary) {
      return { ok: false, error: "Herdr app is not installed." };
    }
    try {
      await this.runCommand(appBinary, [
        "do",
        "terminal.keep",
        "--terminal",
        address,
        "--place",
        "tab",
      ]);
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Result extraction helpers                                                  */
/* -------------------------------------------------------------------------- */

function extractTerminalList(result: unknown): unknown[] {
  if (Array.isArray(result)) return result;
  const record = asRecord(result);
  for (const key of ["terminals", "items", "sessions", "list"]) {
    const value = record?.[key];
    if (Array.isArray(value)) return value;
  }
  return [];
}

function extractTerminalText(result: unknown): string {
  if (typeof result === "string") return result;
  const record = asRecord(result);
  for (const key of ["text", "screen", "content", "output", "data"]) {
    const value = record?.[key];
    if (typeof value === "string") return value;
  }
  if (Array.isArray(result)) {
    return result.filter((value): value is string => typeof value === "string").join("");
  }
  return result === undefined || result === null ? "" : JSON.stringify(result);
}
