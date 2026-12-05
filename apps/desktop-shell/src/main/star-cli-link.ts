import { spawn as nodeSpawn } from "node:child_process";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { StarCliLinkStatus } from "../shared/types";
import { isSameServerOrigin } from "../shared/url-protocol";
import { resolveCliInstallPath } from "./agent-seeder";

export type { StarCliLinkStatus };

/**
 * ADR §6.2 — one-click team login → Star CLI profile sync.
 *
 * A managed Star runtime shares the user's BayClaw identity by pointing the
 * bundled `multica` CLI at the same server and enterprise CA as the shell. The
 * token itself is owned by the CLI's browser consent flow: this module never
 * copies a token from the global config and never touches credentials.
 */

const SAFE_PROFILE_NAME = /^[a-zA-Z0-9_-]+$/;
const STRIP_CONTROL = /\p{Cc}/gu;
const ANSI_ESCAPE = new RegExp(
  `${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`,
  "g",
);
/** Only the tail of CLI output is kept while scanning for a consent URL. */
const MAX_CAPTURED_OUTPUT = 64 * 1024;
const DEFAULT_CONSENT_TIMEOUT_MS = 180_000;

export interface StarCliStat {
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

export interface StarCliLinkFs {
  readFile(path: string, encoding: "utf8"): Promise<string>;
  writeFile(path: string, data: string, options: { mode?: number }): Promise<void>;
  mkdir(
    path: string,
    options: { recursive: boolean; mode?: number },
  ): Promise<unknown>;
  rename(oldPath: string, newPath: string): Promise<void>;
  rm(path: string, options: { force?: boolean }): Promise<void>;
  lstat(path: string): Promise<StarCliStat>;
}

const defaultFs: StarCliLinkFs = {
  readFile: (path, encoding) => readFile(path, encoding),
  writeFile: (path, data, options) => writeFile(path, data, options),
  mkdir: (path, options) => mkdir(path, options),
  rename: (oldPath, newPath) => rename(oldPath, newPath),
  rm: (path, options) => rm(path, options),
  lstat: (path) => lstat(path),
};

function resolveFs(override?: Partial<StarCliLinkFs>): StarCliLinkFs {
  return { ...defaultFs, ...override };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `helixhelm-<instanceId>` for a safe id, else the shared default profile. */
export function resolveStarProfileName(instanceId?: string | null): string {
  const value = typeof instanceId === "string" ? instanceId.trim() : "";
  if (!value || value.length > 64 || !SAFE_PROFILE_NAME.test(value)) {
    return "helixhelm-default";
  }
  return `helixhelm-${value}`;
}

export interface StarCliPathOptions {
  homeDir?: string;
  platform?: NodeJS.Platform;
  localAppDataDir?: string;
}

export function resolveStarCliProfileDir(
  profileName: string,
  options: StarCliPathOptions = {},
): string {
  return join(options.homeDir ?? homedir(), ".multica", "profiles", profileName);
}

export function resolveStarCliGlobalConfigPath(
  options: StarCliPathOptions = {},
): string {
  return join(options.homeDir ?? homedir(), ".multica", "config.json");
}

export function resolveStarCaCertPath(options: StarCliPathOptions = {}): string {
  return join(
    options.homeDir ?? homedir(),
    ".multica",
    "certs",
    "bayclaw-ca.pem",
  );
}

/** Bundled/installed `multica` binary, or an explicit override. */
export function resolveStarCliBinary(
  options: StarCliPathOptions & { cliBinary?: string | null } = {},
): string | null {
  if (options.cliBinary !== undefined) {
    return options.cliBinary && options.cliBinary.trim()
      ? options.cliBinary.trim()
      : null;
  }
  const fromEnv = process.env.BAYCLAW_MULTICA_BINARY?.trim();
  if (fromEnv) return fromEnv;
  return resolveCliInstallPath({
    ...(options.platform ? { platform: options.platform } : {}),
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    ...(options.localAppDataDir
      ? { localAppDataDir: options.localAppDataDir }
      : {}),
  });
}

export interface InspectStarCliLinkOptions extends StarCliPathOptions {
  serverUrl: string;
  instanceId?: string | null;
  profileName?: string;
  cliBinary?: string | null;
  fs?: Partial<StarCliLinkFs>;
}

async function pathExists(
  io: StarCliLinkFs,
  target: string,
): Promise<StarCliStat | null> {
  try {
    return await io.lstat(target);
  } catch {
    return null;
  }
}

async function readProfileConfig(
  io: StarCliLinkFs,
  configPath: string,
): Promise<Record<string, unknown> | null> {
  const stats = await pathExists(io, configPath);
  if (!stats) return null;
  // A symlink could redirect a privileged write; never follow one.
  if (stats.isSymbolicLink() || !stats.isFile()) return null;
  try {
    const parsed: unknown = JSON.parse(await io.readFile(configPath, "utf8"));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function nonEmptyString(
  record: Record<string, unknown> | null,
  key: string,
): string | undefined {
  const value = record?.[key];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Reports whether the profile holds a token, points at the same server, and
 * trusts the enterprise CA. Missing or corrupt files resolve to "not linked"
 * instead of throwing.
 */
export async function inspectStarCliLink(
  options: InspectStarCliLinkOptions,
): Promise<StarCliLinkStatus> {
  const io = resolveFs(options.fs);
  const profileName =
    options.profileName ?? resolveStarProfileName(options.instanceId);
  const profileDir = resolveStarCliProfileDir(profileName, options);
  const profileConfigPath = join(profileDir, "config.json");
  const config = await readProfileConfig(io, profileConfigPath);

  let cliBinary = resolveStarCliBinary({
    ...(options.cliBinary !== undefined ? { cliBinary: options.cliBinary } : {}),
    ...(options.platform ? { platform: options.platform } : {}),
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    ...(options.localAppDataDir
      ? { localAppDataDir: options.localAppDataDir }
      : {}),
  });
  if (cliBinary) {
    const stats = await pathExists(io, cliBinary);
    if (!stats || (!stats.isFile() && !stats.isSymbolicLink())) cliBinary = null;
  }

  const caPath = resolveStarCaCertPath(options);
  const caStats = await pathExists(io, caPath);
  const caExists =
    caStats !== null && (caStats.isFile() || caStats.isSymbolicLink());

  const serverUrl = nonEmptyString(config, "server_url");
  const workspaceId = nonEmptyString(config, "workspace_id");
  const token = nonEmptyString(config, "token");
  const caCertFile = nonEmptyString(config, "ca_cert_file");

  const status: StarCliLinkStatus = {
    profileName,
    profileConfigPath,
    cliBinary,
    linked: token !== undefined,
    serverMatches:
      serverUrl !== undefined && isSameServerOrigin(serverUrl, options.serverUrl),
    caConfigured: caExists && caCertFile !== undefined,
  };
  if (serverUrl) status.serverUrl = serverUrl;
  if (workspaceId) status.workspaceId = workspaceId;
  return status;
}

export interface SyncStarCliServerAndCaResult {
  ok: boolean;
  configPath: string;
  error?: string;
}

async function writeJsonAtomically(
  io: StarCliLinkFs,
  target: string,
  value: Record<string, unknown>,
): Promise<void> {
  const tempPath = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    await io.writeFile(tempPath, `${JSON.stringify(value, null, 2)}\n`, {
      mode: 0o600,
    });
    try {
      await io.rename(tempPath, target);
    } catch {
      await io.rm(target, { force: true });
      await io.rename(tempPath, target);
    }
  } catch (error) {
    await io.rm(tempPath, { force: true });
    throw error;
  }
}

/**
 * Non-destructively aligns a profile's `server_url`, `app_url`, and
 * `ca_cert_file` with the shell. An existing token, workspace, and any unknown
 * fields are preserved; the global `~/.multica/config.json` is never read.
 */
export async function syncStarCliServerAndCa(
  options: InspectStarCliLinkOptions,
): Promise<SyncStarCliServerAndCaResult> {
  const io = resolveFs(options.fs);
  const profileName =
    options.profileName ?? resolveStarProfileName(options.instanceId);
  const profileDir = resolveStarCliProfileDir(profileName, options);
  const configPath = join(profileDir, "config.json");

  const stats = await pathExists(io, configPath);
  if (stats?.isSymbolicLink()) {
    return {
      ok: false,
      configPath,
      error: "Refusing to write the Star CLI profile through a symlink.",
    };
  }
  if (stats && !stats.isFile()) {
    return {
      ok: false,
      configPath,
      error: "The Star CLI profile config path is not a regular file.",
    };
  }

  const existing = await readProfileConfig(io, configPath);
  const config: Record<string, unknown> = existing ? { ...existing } : {};
  config.server_url = options.serverUrl;
  config.app_url = options.serverUrl;

  const caPath = resolveStarCaCertPath(options);
  const caStats = await pathExists(io, caPath);
  if (caStats && (caStats.isFile() || caStats.isSymbolicLink())) {
    config.ca_cert_file = caPath;
  }

  try {
    await io.mkdir(profileDir, { recursive: true, mode: 0o700 });
    await writeJsonAtomically(io, configPath, config);
  } catch (error) {
    return { ok: false, configPath, error: errorMessage(error) };
  }
  return { ok: true, configPath };
}

const CONSENT_PATH_HINT = /(auth|login|signin|sign-in|consent|oauth|authorize|device)/i;
const URL_PATTERN = /https?:\/\/[^\s"'`<>]+/gi;

/**
 * Extracts the first same-origin authorization URL printed by
 * `multica auth login`, so the shell can open it in the user's team-space
 * session. URLs on any other origin are ignored.
 */
export function extractConsentUrl(
  text: string,
  expectedServerUrl: string,
): string | null {
  if (typeof text !== "string" || !text) return null;
  let fallback: string | null = null;
  for (const match of text.matchAll(URL_PATTERN)) {
    const raw = match[0].replace(/[)\]}>,.;:!?]+$/, "");
    if (!raw) continue;
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      continue;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
    if (!isSameServerOrigin(raw, expectedServerUrl)) continue;
    if (CONSENT_PATH_HINT.test(parsed.pathname) || CONSENT_PATH_HINT.test(parsed.search)) {
      return raw;
    }
    fallback ??= raw;
  }
  return fallback;
}

/* -------------------------------------------------------------------------- */
/* Consent login                                                              */
/* -------------------------------------------------------------------------- */

export interface StarCliOutputStream {
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
}

export interface StarCliChild {
  stdout?: StarCliOutputStream | null;
  stderr?: StarCliOutputStream | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
}

export type StarCliSpawn = (
  command: string,
  args: string[],
  options: {
    env?: NodeJS.ProcessEnv;
    stdio?: "pipe" | "ignore";
    windowsHide?: boolean;
    detached?: boolean;
  },
) => StarCliChild;

const defaultSpawn: StarCliSpawn = (command, args, options) =>
  nodeSpawn(command, args, options) as unknown as StarCliChild;

export interface StartStarCliConsentLoginOptions extends InspectStarCliLinkOptions {
  /** Called once with the first same-origin consent URL. */
  onConsentUrl: (url: string) => void;
  timeoutMs?: number;
  spawn?: StarCliSpawn;
  baseEnv?: Record<string, string | undefined>;
  now?: () => number;
  onOutput?: (text: string) => void;
}

export type StarCliConsentLoginResult = { ok: true } | { ok: false; error: string };

/**
 * Syncs server + CA, then runs the CLI's browser consent login. The CLI is
 * told not to open a browser (`BROWSER=true`), and the first same-origin
 * consent URL is handed to the caller so the shell can open it inside the
 * user's already-authenticated team-space view.
 */
export async function startStarCliConsentLogin(
  options: StartStarCliConsentLoginOptions,
): Promise<StarCliConsentLoginResult> {
  const io = resolveFs(options.fs);
  const profileName =
    options.profileName ?? resolveStarProfileName(options.instanceId);

  const sync = await syncStarCliServerAndCa({ ...options, profileName });
  if (!sync.ok) {
    return { ok: false, error: sync.error ?? "Could not prepare the Star CLI profile." };
  }

  const cliBinary = resolveStarCliBinary({
    ...(options.cliBinary !== undefined ? { cliBinary: options.cliBinary } : {}),
    ...(options.platform ? { platform: options.platform } : {}),
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    ...(options.localAppDataDir
      ? { localAppDataDir: options.localAppDataDir }
      : {}),
  });
  if (!cliBinary) {
    return { ok: false, error: "The multica CLI is not installed." };
  }

  const env: NodeJS.ProcessEnv = {
    ...(options.baseEnv ?? process.env),
    // Never let the CLI fight Electron for the default browser.
    BROWSER: "true",
  };
  const caPath = resolveStarCaCertPath(options);
  const caStats = await pathExists(io, caPath);
  if (caStats && (caStats.isFile() || caStats.isSymbolicLink())) {
    env.MULTICA_CA_CERT_FILE = caPath;
    env.SSL_CERT_FILE = caPath;
    env.NODE_EXTRA_CA_CERTS = caPath;
  }

  const spawn = options.spawn ?? defaultSpawn;
  const timeoutMs =
    typeof options.timeoutMs === "number" && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_CONSENT_TIMEOUT_MS;

  return new Promise<StarCliConsentLoginResult>((resolve) => {
    let settled = false;
    let consentSent = false;
    let captured = "";
    let timer: ReturnType<typeof setTimeout> | null = null;

    let child: StarCliChild;
    try {
      child = spawn(
        cliBinary,
        [
          "--profile",
          profileName,
          "auth",
          "login",
          "--server-url",
          options.serverUrl,
          "--app-url",
          options.serverUrl,
        ],
        { env, stdio: "pipe", windowsHide: true },
      );
    } catch (error) {
      resolve({ ok: false, error: errorMessage(error) });
      return;
    }

    const finish = (result: StarCliConsentLoginResult): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      resolve(result);
    };

    const scan = (chunk: Buffer | string): void => {
      if (settled) return;
      const text = chunk.toString().replace(ANSI_ESCAPE, "");
      options.onOutput?.(text.replace(STRIP_CONTROL, ""));
      captured = `${captured}${text}`;
      if (captured.length > MAX_CAPTURED_OUTPUT) {
        captured = captured.slice(-MAX_CAPTURED_OUTPUT);
      }
      if (consentSent) return;
      const consentUrl = extractConsentUrl(captured, options.serverUrl);
      if (consentUrl) {
        consentSent = true;
        options.onConsentUrl(consentUrl);
      }
    };

    child.stdout?.on("data", scan);
    child.stderr?.on("data", scan);
    child.on("error", (error) => {
      finish({ ok: false, error: errorMessage(error) });
    });
    child.on("exit", (code, signal) => {
      if (code === 0) {
        finish({ ok: true });
        return;
      }
      const detail = signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`;
      finish({ ok: false, error: `The Star CLI login ended with ${detail}.` });
    });

    timer = setTimeout(() => {
      if (settled) return;
      try {
        child.kill("SIGTERM");
      } catch {
        // Already gone.
      }
      finish({ ok: false, error: "Timed out waiting for the Star CLI login." });
    }, timeoutMs);
  });
}
