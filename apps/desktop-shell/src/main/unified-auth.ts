import { createHash, randomUUID } from "node:crypto";
import {
  lstat as nodeLstat,
  mkdir as nodeMkdir,
  readFile as nodeReadFile,
  rename as nodeRename,
  rm as nodeRm,
  writeFile as nodeWriteFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type {
  StarMode,
  StarOwnerIdentity,
  StarRuntimeStatus,
  UnifiedAuthSnapshot,
  UnifiedAuthStarHandshakeReason,
  UnifiedAuthStatus,
  UnifiedAuthUser,
  UnifiedAuthWorkspace,
} from "../shared/types";
import type { HostHandshakeResult } from "./star-supervisor";

/**
 * Unified Login (Scheme B).
 *
 * The shell logs the user in exactly once, in `bayclawView`. This module turns
 * that live browser session into the credentials the rest of the desktop
 * experience needs:
 *
 *   1. a revocable, device-scoped `mul_` PAT,
 *   2. a `~/.multica/profiles/<profile>/config.json` the bundled CLI reads,
 *   3. a managed-Star integration file and a Star owner-identity handshake.
 *
 * It deliberately has no runtime `electron` import: filesystem, clock, cookies,
 * HTTP, and the Star handshake are all injected, so every unit test runs in a
 * plain Node environment. Raw PATs and cookies never enter a snapshot.
 */

const AUTH_COOKIE = "multica_auth";
const CSRF_COOKIES = ["multica_csrf_session", "multica_csrf"] as const;
const SESSION_COOKIE_NAMES = new Set<string>([
  AUTH_COOKIE,
  ...CSRF_COOKIES,
]);
const SAFE_PROFILE_NAME = /^[a-zA-Z0-9_-]{1,64}$/;
const CONTROL_CHARACTERS = /\p{Cc}/u;
const DEFAULT_EXPIRES_IN_DAYS = 90;
const DEFAULT_RENEW_LEAD_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DEBOUNCE_MS = 750;
const STATE_FILE_NAME = "unified-auth-state.json";
const INTEGRATION_FILE_NAME = "multica-integration.json";

/* -------------------------------------------------------------------------- */
/* Injected adapters                                                          */
/* -------------------------------------------------------------------------- */

export interface UnifiedAuthStat {
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

export interface UnifiedAuthFs {
  readFile(path: string, encoding: "utf8"): Promise<string>;
  writeFile(path: string, data: string, options: { mode?: number }): Promise<void>;
  mkdir(
    path: string,
    options: { recursive: boolean; mode?: number },
  ): Promise<unknown>;
  rename(oldPath: string, newPath: string): Promise<void>;
  rm(path: string, options: { force?: boolean }): Promise<void>;
  lstat(path: string): Promise<UnifiedAuthStat>;
}

const defaultFs: UnifiedAuthFs = {
  readFile: (path, encoding) => nodeReadFile(path, encoding),
  writeFile: (path, data, options) => nodeWriteFile(path, data, options),
  mkdir: (path, options) => nodeMkdir(path, options),
  rename: (oldPath, newPath) => nodeRename(oldPath, newPath),
  rm: (path, options) => nodeRm(path, options),
  lstat: (path) => nodeLstat(path),
};

function resolveFs(override?: Partial<UnifiedAuthFs>): UnifiedAuthFs {
  return { ...defaultFs, ...override };
}

export interface UnifiedAuthHttpResponse {
  status: number;
  body: string;
}

export interface UnifiedAuthHttpRequestOptions {
  method: "GET" | "POST" | "DELETE";
  headers?: Record<string, string>;
  body?: string;
  allowSelfSignedCert: boolean;
  expectedHost: string;
  timeoutMs?: number;
}

/** Structurally matches `ElectronNetTransport["requestJson"]`. */
export type UnifiedAuthRequestJson = (
  targetUrl: string,
  options: UnifiedAuthHttpRequestOptions,
) => Promise<UnifiedAuthHttpResponse>;

/* -------------------------------------------------------------------------- */
/* Shared helpers                                                             */
/* -------------------------------------------------------------------------- */

export interface SessionCookie {
  name: string;
  value: string;
}

export interface BayClawSession {
  authCookie: string;
  csrfToken: string;
  cookieHeader: string;
}

export type UnifiedAuthSessionUserResult =
  | { kind: "ok"; user: UnifiedAuthUser }
  | { kind: "unauthorized" }
  | { kind: "error"; error: string };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException)?.code ?? "";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(
  record: Record<string, unknown> | null,
  key: string,
): string | null {
  const value = record?.[key];
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function isSafeProfileName(profileName: string): boolean {
  return SAFE_PROFILE_NAME.test(profileName);
}

/** Strips trailing slashes and refuses anything but http(s). */
function normalizeBaseUrl(serverUrl: string): string | null {
  const raw = typeof serverUrl === "string" ? serverUrl.trim() : "";
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return url.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

function expectedHostFor(serverUrl: string): string {
  try {
    return new URL(serverUrl).host;
  } catch {
    return "";
  }
}

async function safeLstat(
  io: UnifiedAuthFs,
  target: string,
): Promise<UnifiedAuthStat | null> {
  try {
    return await io.lstat(target);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
}

async function readJsonFile(
  io: UnifiedAuthFs,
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
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function writeJsonAtomically(
  io: UnifiedAuthFs,
  target: string,
  value: Record<string, unknown>,
): Promise<void> {
  const tempPath = `${target}.${process.pid}.${randomUUID()}.tmp`;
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
    await io.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Rejects a symlink (or non-directory) anywhere along a path we will write. */
async function assertWritableDirectory(
  io: UnifiedAuthFs,
  target: string,
): Promise<void> {
  const stats = await safeLstat(io, target);
  if (!stats) return;
  if (stats.isSymbolicLink()) {
    throw new Error("Refusing to write through a symlinked directory.");
  }
  if (!stats.isDirectory()) {
    throw new Error("A parent path of the credentials file is not a directory.");
  }
}

async function readRegularJson(
  io: UnifiedAuthFs,
  target: string,
): Promise<{ exists: boolean; value: Record<string, unknown> | null }> {
  const stats = await safeLstat(io, target);
  if (!stats) return { exists: false, value: null };
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error("Refusing to read or write a non-regular credentials file.");
  }
  return { exists: true, value: await readJsonFile(io, target) };
}

/* -------------------------------------------------------------------------- */
/* Session cookies                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Picks out the BayClaw auth/CSRF cookies. `multica_csrf_session` wins over the
 * legacy `multica_csrf` for the `X-CSRF-Token` header. A session without
 * `multica_auth` is not signed in.
 */
export function extractBayClawSessionCookies(
  cookies: readonly SessionCookie[],
): BayClawSession | null {
  const byName = new Map<string, string>();
  for (const cookie of cookies) {
    if (!cookie || typeof cookie.name !== "string") continue;
    if (typeof cookie.value !== "string" || !cookie.value) continue;
    if (!SESSION_COOKIE_NAMES.has(cookie.name)) continue;
    byName.set(cookie.name, cookie.value);
  }
  const authCookie = byName.get(AUTH_COOKIE);
  if (!authCookie) return null;
  const csrfToken =
    byName.get("multica_csrf_session") ?? byName.get("multica_csrf") ?? "";
  const parts: string[] = [`${AUTH_COOKIE}=${authCookie}`];
  for (const name of ["multica_csrf", "multica_csrf_session"] as const) {
    const value = byName.get(name);
    if (value) parts.push(`${name}=${value}`);
  }
  return { authCookie, csrfToken, cookieHeader: parts.join("; ") };
}

/* -------------------------------------------------------------------------- */
/* Response validation                                                        */
/* -------------------------------------------------------------------------- */

function parseUser(raw: unknown): UnifiedAuthUser | null {
  if (!isPlainObject(raw)) return null;
  const id = nonEmptyString(raw, "id");
  const email = nonEmptyString(raw, "email");
  const name = nonEmptyString(raw, "name");
  if (!id || !email) return null;
  const user: UnifiedAuthUser = { id, email, name: name ?? email };
  const avatar = raw.avatar_url;
  if (typeof avatar === "string" && avatar.trim()) user.avatarUrl = avatar.trim();
  return user;
}

function parseWorkspaces(raw: unknown): UnifiedAuthWorkspace[] | null {
  if (!Array.isArray(raw)) return null;
  const workspaces: UnifiedAuthWorkspace[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) return null;
    const id = nonEmptyString(item, "id");
    const name = nonEmptyString(item, "name");
    const slug = nonEmptyString(item, "slug");
    if (!id || !name || !slug) return null;
    workspaces.push({ id, name, slug });
  }
  return workspaces;
}

function parseJsonBody(body: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(body);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isSuccess(status: number): boolean {
  return status >= 200 && status < 300;
}

/* -------------------------------------------------------------------------- */
/* Server flows                                                               */
/* -------------------------------------------------------------------------- */

export interface LinkDesktopSessionOptions {
  serverUrl: string;
  cookieHeader: string;
  csrfToken: string;
  deviceName: string;
  profileName: string;
  expiresInDays?: number;
  requestJson: UnifiedAuthRequestJson;
  allowSelfSignedCert: boolean;
  expectedHost?: string;
  timeoutMs?: number;
}

export type LinkDesktopSessionResult =
  | {
      kind: "linked";
      user: UnifiedAuthUser;
      workspaces: UnifiedAuthWorkspace[];
      defaultWorkspaceId: string;
      token: string;
      tokenId: string | null;
      tokenExpiresAt: string | null;
      /** True when the older `GET /api/me` + `POST /api/tokens` path was used. */
      fallback: boolean;
    }
  | { kind: "signed_out" }
  | { kind: "error"; error: string };

function sessionHeaders(
  options: Pick<LinkDesktopSessionOptions, "cookieHeader" | "csrfToken">,
  json: boolean,
): Record<string, string> {
  const headers: Record<string, string> = {
    Cookie: options.cookieHeader,
    Accept: "application/json",
  };
  if (options.csrfToken) headers["X-CSRF-Token"] = options.csrfToken;
  if (json) headers["Content-Type"] = "application/json";
  return headers;
}

/** Strictly validates the `/api/desktop/session-link` payload. */
function parseSessionLinkResponse(
  body: string,
): Extract<LinkDesktopSessionResult, { kind: "linked" }> | null {
  const record = parseJsonBody(body);
  if (!record) return null;
  const user = parseUser(record.user);
  const workspaces = parseWorkspaces(record.workspaces);
  const tokenRecord = record.token;
  if (!user || !workspaces || !isPlainObject(tokenRecord)) return null;
  const token = nonEmptyString(tokenRecord, "token");
  if (!token || !token.startsWith("mul_")) return null;
  const tokenId = nonEmptyString(tokenRecord, "id");
  const expiresRaw = tokenRecord.expires_at;
  const tokenExpiresAt =
    typeof expiresRaw === "string" && expiresRaw.trim()
      ? expiresRaw.trim()
      : null;
  const defaultWorkspaceId =
    nonEmptyString(record, "default_workspace_id") ??
    workspaces[0]?.id ??
    "";
  return {
    kind: "linked",
    user,
    workspaces,
    defaultWorkspaceId,
    token,
    tokenId,
    tokenExpiresAt,
    fallback: false,
  };
}

async function readSessionUser(
  options: LinkDesktopSessionOptions,
): Promise<UnifiedAuthSessionUserResult> {
  const base = normalizeBaseUrl(options.serverUrl);
  if (!base) return { kind: "error", error: "Invalid server URL." };
  try {
    const response = await options.requestJson(`${base}/api/me`, {
      method: "GET",
      headers: sessionHeaders(options, false),
      allowSelfSignedCert: options.allowSelfSignedCert,
      expectedHost: options.expectedHost ?? expectedHostFor(base),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
    if (response.status === 401 || response.status === 403) {
      return { kind: "unauthorized" };
    }
    if (!isSuccess(response.status)) {
      return { kind: "error", error: `HTTP ${response.status}` };
    }
    const user = parseUser(parseJsonBody(response.body));
    if (!user) return { kind: "error", error: "Malformed /api/me response." };
    return { kind: "ok", user };
  } catch (error) {
    return { kind: "error", error: errorMessage(error) };
  }
}

/**
 * Exchanges the live browser session for a device-scoped PAT. Older BayClaw
 * servers answer 404 for the unified endpoint, so the flow degrades to
 * `/api/me` + `/api/workspaces` + `/api/tokens` and still works there.
 */
export async function linkDesktopSessionWithServer(
  options: LinkDesktopSessionOptions,
): Promise<LinkDesktopSessionResult> {
  const base = normalizeBaseUrl(options.serverUrl);
  if (!base) return { kind: "error", error: "Invalid server URL." };
  if (!options.cookieHeader) return { kind: "signed_out" };
  if (!isSafeProfileName(options.profileName)) {
    return { kind: "error", error: "Invalid profile name." };
  }
  const expiresInDays = options.expiresInDays ?? DEFAULT_EXPIRES_IN_DAYS;
  const expectedHost = options.expectedHost ?? expectedHostFor(base);
  const requestOptions = {
    allowSelfSignedCert: options.allowSelfSignedCert,
    expectedHost,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  };
  const deviceName = options.deviceName.trim();

  let response: UnifiedAuthHttpResponse;
  try {
    response = await options.requestJson(`${base}/api/desktop/session-link`, {
      method: "POST",
      headers: sessionHeaders(options, true),
      body: JSON.stringify({
        device_name: deviceName,
        profile_name: options.profileName,
        expires_in_days: expiresInDays,
      }),
      ...requestOptions,
    });
  } catch (error) {
    return { kind: "error", error: errorMessage(error) };
  }

  if (response.status === 401 || response.status === 403) {
    return { kind: "signed_out" };
  }
  if (isSuccess(response.status)) {
    const parsed = parseSessionLinkResponse(response.body);
    return (
      parsed ?? { kind: "error", error: "Malformed session-link response." }
    );
  }
  if (response.status !== 404) {
    return { kind: "error", error: `HTTP ${response.status}` };
  }

  // ---- Fallback for servers without /api/desktop/session-link -------------
  const sessionUser = await readSessionUser(options);
  if (sessionUser.kind === "unauthorized") return { kind: "signed_out" };
  if (sessionUser.kind === "error") return sessionUser;

  let workspaces: UnifiedAuthWorkspace[];
  try {
    const workspacesResponse = await options.requestJson(
      `${base}/api/workspaces`,
      {
        method: "GET",
        headers: sessionHeaders(options, false),
        ...requestOptions,
      },
    );
    if (workspacesResponse.status === 401 || workspacesResponse.status === 403) {
      return { kind: "signed_out" };
    }
    if (!isSuccess(workspacesResponse.status)) {
      return { kind: "error", error: `HTTP ${workspacesResponse.status}` };
    }
    let rawWorkspaces: unknown;
    try {
      rawWorkspaces = JSON.parse(workspacesResponse.body);
    } catch {
      rawWorkspaces = null;
    }
    const parsed = parseWorkspaces(rawWorkspaces);
    if (!parsed) return { kind: "error", error: "Malformed /api/workspaces response." };
    workspaces = parsed;
  } catch (error) {
    return { kind: "error", error: errorMessage(error) };
  }

  let token: string;
  let tokenId: string | null;
  let tokenExpiresAt: string | null;
  try {
    const tokenResponse = await options.requestJson(`${base}/api/tokens`, {
      method: "POST",
      headers: sessionHeaders(options, true),
      body: JSON.stringify({
        name: `BayClaw Desktop (${options.profileName})`,
        expires_in_days: expiresInDays,
      }),
      ...requestOptions,
    });
    if (tokenResponse.status === 401 || tokenResponse.status === 403) {
      return { kind: "signed_out" };
    }
    if (!isSuccess(tokenResponse.status)) {
      return { kind: "error", error: `HTTP ${tokenResponse.status}` };
    }
    const record = parseJsonBody(tokenResponse.body);
    const raw = record ? nonEmptyString(record, "token") : null;
    if (!raw || !raw.startsWith("mul_")) {
      return { kind: "error", error: "Malformed token response." };
    }
    token = raw;
    tokenId = record ? nonEmptyString(record, "id") : null;
    const expiresRaw = record?.expires_at;
    tokenExpiresAt =
      typeof expiresRaw === "string" && expiresRaw.trim()
        ? expiresRaw.trim()
        : null;
  } catch (error) {
    return { kind: "error", error: errorMessage(error) };
  }

  return {
    kind: "linked",
    user: sessionUser.user,
    workspaces,
    defaultWorkspaceId: workspaces[0]?.id ?? "",
    token,
    tokenId,
    tokenExpiresAt,
    fallback: true,
  };
}

export interface UnlinkDesktopSessionOptions {
  serverUrl: string;
  cookieHeader: string;
  csrfToken: string;
  tokenId?: string | null;
  profileName: string;
  deviceName: string;
  requestJson: UnifiedAuthRequestJson;
  allowSelfSignedCert: boolean;
  expectedHost?: string;
  timeoutMs?: number;
}

export interface UnlinkDesktopSessionResult {
  ok: boolean;
  error?: string;
}

/**
 * Best-effort server-side revocation during logout. A 404 on the unified
 * endpoint falls back to `DELETE /api/tokens/<id>`; a network failure resolves
 * rather than throwing so local cleanup always runs.
 */
export async function unlinkDesktopSessionOnServer(
  options: UnlinkDesktopSessionOptions,
): Promise<UnlinkDesktopSessionResult> {
  const base = normalizeBaseUrl(options.serverUrl);
  if (!base) return { ok: false, error: "Invalid server URL." };
  const requestOptions = {
    allowSelfSignedCert: options.allowSelfSignedCert,
    expectedHost: options.expectedHost ?? expectedHostFor(base),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  };
  try {
    const response = await options.requestJson(
      `${base}/api/desktop/session-unlink`,
      {
        method: "POST",
        headers: sessionHeaders(options, true),
        body: JSON.stringify({
          ...(options.tokenId ? { token_id: options.tokenId } : {}),
          profile_name: options.profileName,
          device_name: options.deviceName.trim(),
        }),
        ...requestOptions,
      },
    );
    if (isSuccess(response.status)) return { ok: true };
    if (response.status !== 404) {
      return { ok: false, error: `HTTP ${response.status}` };
    }
    if (!options.tokenId) return { ok: true };
    const fallback = await options.requestJson(
      `${base}/api/tokens/${encodeURIComponent(options.tokenId)}`,
      {
        method: "DELETE",
        headers: sessionHeaders(options, false),
        ...requestOptions,
      },
    );
    if (isSuccess(fallback.status)) return { ok: true };
    if (fallback.status === 404) return { ok: true };
    return { ok: false, error: `HTTP ${fallback.status}` };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

export type RenewDesktopPatResult =
  | { status: "ok"; renewed: boolean; expiresAt: string }
  | { status: "unauthorized" }
  | { status: "error"; error: string };

export interface RenewDesktopPatOptions {
  serverUrl: string;
  token: string;
  requestJson: UnifiedAuthRequestJson;
  allowSelfSignedCert: boolean;
  expectedHost?: string;
  timeoutMs?: number;
}

export async function renewDesktopPat(
  options: RenewDesktopPatOptions,
): Promise<RenewDesktopPatResult> {
  const base = normalizeBaseUrl(options.serverUrl);
  if (!base) return { status: "error", error: "Invalid server URL." };
  if (!options.token) return { status: "unauthorized" };
  try {
    const response = await options.requestJson(
      `${base}/api/tokens/current/renew`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${options.token}`,
          Accept: "application/json",
        },
        allowSelfSignedCert: options.allowSelfSignedCert,
        expectedHost: options.expectedHost ?? expectedHostFor(base),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      },
    );
    if (response.status === 401) return { status: "unauthorized" };
    if (!isSuccess(response.status)) {
      return { status: "error", error: `HTTP ${response.status}` };
    }
    const record = parseJsonBody(response.body);
    if (!record) return { status: "error", error: "Malformed renew response." };
    const renewed = record.renewed === true;
    const expiresAt =
      typeof record.expires_at === "string" ? record.expires_at : "";
    return { status: "ok", renewed, expiresAt };
  } catch (error) {
    return { status: "error", error: errorMessage(error) };
  }
}

/* -------------------------------------------------------------------------- */
/* Local credentials                                                          */
/* -------------------------------------------------------------------------- */

export interface UnifiedCliPathOptions {
  homeDir?: string;
}

export function resolveUnifiedProfileDir(
  profileName: string,
  options: UnifiedCliPathOptions = {},
): string {
  return join(
    options.homeDir ?? homedir(),
    ".multica",
    "profiles",
    profileName,
  );
}

export function resolveUnifiedGlobalConfigPath(
  options: UnifiedCliPathOptions = {},
): string {
  return join(options.homeDir ?? homedir(), ".multica", "config.json");
}

export function resolveUnifiedCaCertPath(
  options: UnifiedCliPathOptions = {},
): string {
  return join(
    options.homeDir ?? homedir(),
    ".multica",
    "certs",
    "bayclaw-ca.pem",
  );
}

export function unifiedAuthStatePath(userDataDir: string): string {
  return join(userDataDir, STATE_FILE_NAME);
}

export interface WriteUnifiedCliCredentialsOptions extends UnifiedCliPathOptions {
  profileName: string;
  serverUrl: string;
  token: string;
  workspaceId?: string | null;
  deviceName?: string;
  caCertFile?: string | null;
  starDataDir?: string | null;
  cliBinary?: string | null;
  previousManagedGlobalTokenSha256?: string | null;
  fs?: Partial<UnifiedAuthFs>;
}

export interface WriteUnifiedCliCredentialsResult {
  profileConfigPath: string;
  tokenSha256: string;
  globalSeeded: boolean;
  globalManagedTokenSha256: string | null;
  integrationPath: string | null;
  integrationChanged: boolean;
  integrationSha256: string | null;
}

async function resolveExistingCaCert(
  io: UnifiedAuthFs,
  explicitPath: string | null | undefined,
  homeOptions: UnifiedCliPathOptions,
): Promise<string | null> {
  const candidate = explicitPath?.trim()
    ? explicitPath.trim()
    : resolveUnifiedCaCertPath(homeOptions);
  const stats = await safeLstat(io, candidate);
  if (!stats) return null;
  if (!stats.isFile() && !stats.isSymbolicLink()) return null;
  return candidate;
}

export interface EnsureManagedMulticaIntegrationOptions extends UnifiedCliPathOptions {
  starDataDir: string;
  cliBinary: string;
  profileName: string;
  serverUrl: string;
  workspaceId: string;
  caCertFile?: string | null;
  fs?: Partial<UnifiedAuthFs>;
}

export interface EnsureManagedMulticaIntegrationResult {
  integrationPath: string;
  integrationChanged: boolean;
  integrationSha256: string;
}

const NO_MANAGED_INTEGRATION = {
  integrationPath: null,
  integrationChanged: false,
  integrationSha256: null,
} as const;

export async function ensureManagedMulticaIntegrationFile(
  options: EnsureManagedMulticaIntegrationOptions,
): Promise<EnsureManagedMulticaIntegrationResult> {
  if (!isSafeProfileName(options.profileName)) throw new Error("Invalid profile name.");
  const base = normalizeBaseUrl(options.serverUrl);
  if (!base) throw new Error("Invalid server URL.");
  if (!options.workspaceId?.trim()) throw new Error("Missing workspace ID.");
  if (!options.starDataDir?.trim()) throw new Error("Missing Star data directory.");
  if (!options.cliBinary?.trim()) throw new Error("Missing Multica CLI binary.");

  const io = resolveFs(options.fs);
  const privateDir = join(options.starDataDir, "private");
  const integrationPath = join(privateDir, INTEGRATION_FILE_NAME);
  await assertWritableDirectory(io, options.starDataDir);
  await assertWritableDirectory(io, privateDir);
  const stats = await safeLstat(io, integrationPath);
  if (stats?.isSymbolicLink()) {
    throw new Error("Refusing to write the integration file through a symlink.");
  }
  if (stats && !stats.isFile()) {
    throw new Error("The integration file path is not a regular file.");
  }

  const caCertPath = await resolveExistingCaCert(io, options.caCertFile, options);
  const payload = {
    mode: "remote",
    binary: options.cliBinary,
    profile: options.profileName,
    serverUrl: base,
    webUrl: base,
    workspaceId: options.workspaceId,
    ...(caCertPath ? { caCertFile: caCertPath } : {}),
  };
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  const integrationSha256 = sha256(serialized);
  if (stats && (await io.readFile(integrationPath, "utf8")) === serialized) {
    return { integrationPath, integrationChanged: false, integrationSha256 };
  }
  await io.mkdir(privateDir, { recursive: true, mode: 0o700 });
  await writeJsonAtomically(io, integrationPath, payload);
  return { integrationPath, integrationChanged: true, integrationSha256 };
}

/**
 * Writes the CLI profile (0600) the bundled `multica` binary reads. Unrelated
 * user fields survive; the global config is seeded only when it is absent,
 * tokenless, or still holds the token this shell minted last time.
 */
export async function writeUnifiedCliCredentials(
  options: WriteUnifiedCliCredentialsOptions,
): Promise<WriteUnifiedCliCredentialsResult> {
  if (!isSafeProfileName(options.profileName)) {
    throw new Error("Invalid profile name.");
  }
  const base = normalizeBaseUrl(options.serverUrl);
  if (!base) throw new Error("Invalid server URL.");
  if (
    typeof options.token !== "string" ||
    !options.token ||
    CONTROL_CHARACTERS.test(options.token)
  ) {
    throw new Error("Invalid token.");
  }

  const io = resolveFs(options.fs);
  const homeOptions: UnifiedCliPathOptions = options.homeDir
    ? { homeDir: options.homeDir }
    : {};
  const multicaDir = join(options.homeDir ?? homedir(), ".multica");
  const profilesDir = join(multicaDir, "profiles");
  const profileDir = join(profilesDir, options.profileName);
  const profileConfigPath = join(profileDir, "config.json");
  const globalPath = join(multicaDir, "config.json");

  await assertWritableDirectory(io, multicaDir);
  await assertWritableDirectory(io, profilesDir);
  await assertWritableDirectory(io, profileDir);

  const profileExisting = await readRegularJson(io, profileConfigPath);
  const profileConfig: Record<string, unknown> = profileExisting.value
    ? { ...profileExisting.value }
    : {};
  profileConfig.server_url = base;
  profileConfig.app_url = base;
  profileConfig.token = options.token;
  if (options.workspaceId) profileConfig.workspace_id = options.workspaceId;
  if (options.deviceName?.trim()) {
    profileConfig.device_name = options.deviceName.trim();
  }
  const caCertPath = await resolveExistingCaCert(
    io,
    options.caCertFile,
    homeOptions,
  );
  if (caCertPath) {
    profileConfig.ca_cert_file = caCertPath;
  }

  await io.mkdir(profileDir, { recursive: true, mode: 0o700 });
  await writeJsonAtomically(io, profileConfigPath, profileConfig);

  const tokenSha256 = sha256(options.token);

  // ---- Global config: never clobber a token the user set by hand ----------
  let globalSeeded = false;
  let globalManagedTokenSha256: string | null = null;
  const globalStats = await safeLstat(io, globalPath);
  if (!globalStats || (!globalStats.isSymbolicLink() && globalStats.isFile())) {
    const globalExisting = globalStats
      ? await readRegularJson(io, globalPath)
      : { exists: false, value: null };
    const existingToken = nonEmptyString(globalExisting.value, "token");
    const existingSha = existingToken ? sha256(existingToken) : null;
    const previousManaged = options.previousManagedGlobalTokenSha256 ?? null;
    const shouldSeed =
      !globalExisting.exists ||
      !existingToken ||
      (previousManaged !== null && existingSha === previousManaged);
    if (shouldSeed) {
      const globalConfig: Record<string, unknown> = globalExisting.value
        ? { ...globalExisting.value }
        : {};
      globalConfig.server_url = base;
      globalConfig.app_url = base;
      globalConfig.token = options.token;
      if (options.workspaceId) {
        globalConfig.workspace_id = options.workspaceId;
      }
      if (caCertPath) globalConfig.ca_cert_file = caCertPath;
      await writeJsonAtomically(io, globalPath, globalConfig);
      globalSeeded = true;
      globalManagedTokenSha256 = tokenSha256;
    } else {
      globalManagedTokenSha256 = previousManaged;
    }
  }

  const { starDataDir, cliBinary, workspaceId } = options;
  const integration = starDataDir && cliBinary && workspaceId
    ? await ensureManagedMulticaIntegrationFile({ ...options, starDataDir, cliBinary, workspaceId })
    : NO_MANAGED_INTEGRATION;

  return {
    profileConfigPath,
    tokenSha256,
    globalSeeded,
    globalManagedTokenSha256,
    ...integration,
  };
}

export interface ClearUnifiedCliCredentialsOptions extends UnifiedCliPathOptions {
  profileName: string;
  trackedGlobalTokenSha256?: string | null;
  fs?: Partial<UnifiedAuthFs>;
}

export interface ClearUnifiedCliCredentialsResult {
  profileCleared: boolean;
  globalCleared: boolean;
}

/**
 * Removes only the `token` key, preserving `server_url`, `app_url`,
 * `ca_cert_file`, and every unrelated field. The global config is touched only
 * while it still holds the token this shell seeded.
 */
export async function clearUnifiedCliCredentials(
  options: ClearUnifiedCliCredentialsOptions,
): Promise<ClearUnifiedCliCredentialsResult> {
  if (!isSafeProfileName(options.profileName)) {
    return { profileCleared: false, globalCleared: false };
  }
  const io = resolveFs(options.fs);
  const multicaDir = join(options.homeDir ?? homedir(), ".multica");
  const profileConfigPath = join(
    multicaDir,
    "profiles",
    options.profileName,
    "config.json",
  );
  const globalPath = join(multicaDir, "config.json");

  let profileCleared = false;
  try {
    const profile = await readRegularJson(io, profileConfigPath);
    if (profile.value && nonEmptyString(profile.value, "token")) {
      const next = { ...profile.value };
      delete next.token;
      await writeJsonAtomically(io, profileConfigPath, next);
      profileCleared = true;
    }
  } catch {
    profileCleared = false;
  }

  let globalCleared = false;
  const tracked = options.trackedGlobalTokenSha256 ?? null;
  try {
    const global = await readRegularJson(io, globalPath);
    const existingToken = nonEmptyString(global.value, "token");
    if (
      existingToken &&
      tracked !== null &&
      sha256(existingToken) === tracked &&
      global.value
    ) {
      const next = { ...global.value };
      delete next.token;
      await writeJsonAtomically(io, globalPath, next);
      globalCleared = true;
    }
  } catch {
    globalCleared = false;
  }

  return { profileCleared, globalCleared };
}

/** Reads the profile token without ever returning it to a renderer. */
export async function readUnifiedProfileToken(
  options: UnifiedCliPathOptions & {
    profileName: string;
    fs?: Partial<UnifiedAuthFs>;
  },
): Promise<string | null> {
  if (!isSafeProfileName(options.profileName)) return null;
  const io = resolveFs(options.fs);
  const configPath = join(
    options.homeDir ?? homedir(),
    ".multica",
    "profiles",
    options.profileName,
    "config.json",
  );
  try {
    const profile = await readRegularJson(io, configPath);
    return nonEmptyString(profile.value, "token");
  } catch {
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/* Persisted state (metadata only)                                            */
/* -------------------------------------------------------------------------- */

export interface UnifiedAuthState {
  user: UnifiedAuthUser | null;
  workspaces: UnifiedAuthWorkspace[];
  activeWorkspaceId: string | null;
  profileName: string;
  patId: string | null;
  patSha256: string | null;
  globalManagedTokenSha256: string | null;
  tokenExpiresAt: string | null;
  lastSyncedAt: string | null;
  serverUrl: string;
}

export async function readUnifiedAuthState(
  userDataDir: string,
  fs?: Partial<UnifiedAuthFs>,
): Promise<UnifiedAuthState | null> {
  const io = resolveFs(fs);
  const record = await readJsonFile(io, unifiedAuthStatePath(userDataDir));
  if (!record) return null;
  const serverUrl = nonEmptyString(record, "serverUrl");
  const profileName = nonEmptyString(record, "profileName");
  if (!serverUrl || !profileName) return null;
  const workspaces = parseWorkspaces(record.workspaces) ?? [];
  return {
    user: parseUser(record.user),
    workspaces,
    activeWorkspaceId: nonEmptyString(record, "activeWorkspaceId"),
    profileName,
    patId: nonEmptyString(record, "patId"),
    patSha256: nonEmptyString(record, "patSha256"),
    globalManagedTokenSha256: nonEmptyString(
      record,
      "globalManagedTokenSha256",
    ),
    tokenExpiresAt: nonEmptyString(record, "tokenExpiresAt"),
    lastSyncedAt: nonEmptyString(record, "lastSyncedAt"),
    serverUrl,
  };
}

/**
 * Persists only metadata. The PAT itself lives exclusively in the 0600 CLI
 * profile; a state-file leak must not grant access.
 */
export async function writeUnifiedAuthState(
  userDataDir: string,
  state: UnifiedAuthState,
  fs?: Partial<UnifiedAuthFs>,
): Promise<void> {
  const io = resolveFs(fs);
  const target = unifiedAuthStatePath(userDataDir);
  await io.mkdir(dirname(target), { recursive: true, mode: 0o700 });
  const stats = await safeLstat(io, target);
  if (stats?.isSymbolicLink()) {
    throw new Error("Refusing to write the auth state through a symlink.");
  }
  await writeJsonAtomically(io, target, {
    user: state.user,
    workspaces: state.workspaces,
    activeWorkspaceId: state.activeWorkspaceId,
    profileName: state.profileName,
    patId: state.patId,
    patSha256: state.patSha256,
    globalManagedTokenSha256: state.globalManagedTokenSha256,
    tokenExpiresAt: state.tokenExpiresAt,
    lastSyncedAt: state.lastSyncedAt,
    serverUrl: state.serverUrl,
  });
}

/* -------------------------------------------------------------------------- */
/* Manager                                                                    */
/* -------------------------------------------------------------------------- */

export interface UnifiedAuthOwnerIdentityResult {
  ok: boolean;
  reason?: UnifiedAuthStarHandshakeReason;
}

export interface StarStartupHandshake {
  userId: string;
  result: UnifiedAuthOwnerIdentityResult;
}

/** Both startup and later syncs must confirm the same local session. */
export function starOwnerIdentityResult(
  handshake: HostHandshakeResult,
  cookiesApplied: boolean,
): UnifiedAuthOwnerIdentityResult {
  if (!handshake.ok) return { ok: false, reason: handshake.reason };
  if (handshake.ownerIdentitySynced === false) return { ok: false, reason: "identity" };
  if (!cookiesApplied) return { ok: false, reason: "cookies" };
  return { ok: true };
}

export interface UnifiedAuthIntegrationEvent {
  integrationPath: string | null;
  integrationSha256: string | null;
  changed: boolean;
  userId: string | null;
  accountSwitched: boolean;
}

export type StarMulticaIntegrationRestartAction = "none" | "deferred" | "immediate";

export function decideStarMulticaIntegrationRestart({
  starMode,
  starState,
  launchedIntegrationSha256,
  expectedIntegrationSha256,
  accountSwitched,
}: {
  starMode: StarMode;
  starState: StarRuntimeStatus["state"];
  launchedIntegrationSha256: string | null | undefined;
  expectedIntegrationSha256: string | null;
  accountSwitched: boolean;
}): StarMulticaIntegrationRestartAction {
  if (starMode !== "local") return "none";
  if (accountSwitched) {
    return starState === "running" || starState === "starting" ? "immediate" : "none";
  }
  if (starState === "running" && expectedIntegrationSha256 !== null &&
      launchedIntegrationSha256 !== undefined &&
      launchedIntegrationSha256 !== expectedIntegrationSha256) {
    return "deferred";
  }
  return "none";
}

export interface UnifiedAuthManagerOptions {
  serverUrl: string;
  profileName: string;
  deviceName: string;
  userDataDir: string;
  homeDir?: string;
  starDataDir?: string | null;
  cliBinary?: string | null;
  allowSelfSignedCert: boolean;
  expectedHost?: string;
  requestJson: UnifiedAuthRequestJson;
  /** Reads the `persist:bayclaw` session cookies from Electron. */
  getCookies: () => Promise<SessionCookie[]>;
  /** Pushes the identity into managed Star and applies cookies in the main process. */
  applyOwnerIdentity?: (
    identity: StarOwnerIdentity,
  ) => Promise<UnifiedAuthOwnerIdentityResult>;
  onChanged?: (snapshot: UnifiedAuthSnapshot) => void;
  onMulticaIntegrationChanged?: (event: UnifiedAuthIntegrationEvent) => void;
  /**
   * Main-process-only hook notified on login, renewal, sign-out, or unlink.
   * Never forward this value to any renderer or snapshot.
   */
  onAuthTokenChanged?: (pat: string | null, meta: { userId: string | null }) => void;
  /**
   * Returns true when the device is completely offline so transient missing
   * browser session cookies do not wipe a valid historical unified-auth cache.
   */
  isOffline?: () => boolean;
  fs?: Partial<UnifiedAuthFs>;
  now?: () => Date;
  expiresInDays?: number;
  renewLeadMs?: number;
  debounceMs?: number;
}

function emptySnapshot(
  serverUrl: string,
  profileName: string,
): UnifiedAuthSnapshot {
  return {
    status: "signed_out",
    user: null,
    workspaces: [],
    activeWorkspaceId: null,
    profileName,
    profileLinked: false,
    globalSeeded: false,
    starHandshake: "skipped",
    tokenExpiresAt: null,
    lastSyncedAt: null,
    serverUrl,
  };
}

function copySnapshot(snapshot: UnifiedAuthSnapshot): UnifiedAuthSnapshot {
  return {
    ...snapshot,
    user: snapshot.user ? { ...snapshot.user } : null,
    workspaces: snapshot.workspaces.map((workspace) => ({ ...workspace })),
  };
}

/**
 * Serializes every sync/clear path and coalesces rapid cookie writes. The
 * manager owns the credentials lifecycle; callers only supply the live browser
 * session and observe the read-only snapshot.
 */
export class UnifiedAuthManager {
  private readonly options: UnifiedAuthManagerOptions;
  private readonly io: UnifiedAuthFs;
  private readonly now: () => Date;
  private snapshot: UnifiedAuthSnapshot;
  private starRuntime?: Pick<StarRuntimeStatus, "mode" | "state">;
  private activePat: string | null = null;
  private expectedIntegrationSha256: string | null = null;
  private lastLinkedUserId: string | null = null;
  private inFlightSync: Promise<UnifiedAuthSnapshot> | null = null;
  private initialized = false;
  private chain: Promise<unknown> = Promise.resolve();
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(options: UnifiedAuthManagerOptions) {
    this.options = options;
    this.io = resolveFs(options.fs);
    this.now = options.now ?? (() => new Date());
    this.snapshot = emptySnapshot(options.serverUrl, options.profileName);
  }

  getSnapshot(): UnifiedAuthSnapshot {
    return copySnapshot(this.snapshot);
  }

  getExpectedMulticaIntegrationSha256(): string | null {
    return this.expectedIntegrationSha256;
  }

  /**
   * Main-process-only accessor for the currently active PAT (from memory or the
   * linked CLI profile). Never placed into `UnifiedAuthSnapshot`.
   */
  async getActivePat(): Promise<string | null> {
    if (this.disposed) return null;
    if (this.activePat) return this.activePat;
    if (
      this.snapshot.status === "unlinked" ||
      (this.initialized && this.snapshot.status === "signed_out")
    ) {
      return null;
    }
    const state = await readUnifiedAuthState(this.options.userDataDir, this.io);
    if (!state || state.serverUrl !== this.options.serverUrl || !state.user) {
      return null;
    }
    const token = await this.readProfileToken();
    if (token) this.activePat = token;
    return token;
  }

  /** Loads the persisted metadata so Settings shows the last known account. */
  initialize(): Promise<UnifiedAuthSnapshot> {
    return this.runExclusive(() => this.loadCachedAuth());
  }

  private async loadCachedAuth(): Promise<UnifiedAuthSnapshot> {
    if (this.disposed) return this.getSnapshot();
    this.initialized = true;
    const state = await readUnifiedAuthState(this.options.userDataDir, this.io);
    if (state && state.serverUrl === this.options.serverUrl && state.user) {
      const token = await this.readProfileToken();
      if (token) {
        this.expectedIntegrationSha256 = await this.refreshCachedIntegration(state, state.user.id);
      }
      if (this.disposed) return this.getSnapshot();
      this.updateActivePat(token, { userId: state.user.id, forceNotify: Boolean(token) });
      this.set({
        status: token ? "signed_in" : "signed_out",
        user: state.user,
        workspaces: state.workspaces,
        activeWorkspaceId: state.activeWorkspaceId,
        profileLinked: token !== null,
        tokenExpiresAt: state.tokenExpiresAt,
        lastSyncedAt: state.lastSyncedAt,
        serverUrl: state.serverUrl,
      });
      if (token && this.options.applyOwnerIdentity) this.deferStarHandshake();
    } else {
      this.updateActivePat(null);
    }
    return this.getSnapshot();
  }

  dispose(): void {
    this.disposed = true;
    this.activePat = null;
    this.lastLinkedUserId = null;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  /** Debounced entry point for cookie-change and navigation events. */
  scheduleSync(): void {
    if (this.disposed) return;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    const delay = this.options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      // Re-read cookies after any sync that may have captured the old session.
      void this.enqueueSync(false).catch(() => undefined);
    }, delay);
    this.debounceTimer.unref?.();
  }

  syncFromSession(
    options: { force?: boolean } = {},
  ): Promise<UnifiedAuthSnapshot> {
    if (!options.force && this.inFlightSync) return this.inFlightSync;
    // A Star-only retry should verify the live account without rotating a
    // working device token. A changed account still goes through session-link.
    const { status, profileLinked, starHandshake } = this.snapshot;
    const retryStar = status === "signed_in" && profileLinked &&
      (starHandshake === "fallback" || starHandshake === "pending");
    return this.enqueueSync(options.force === true && !retryStar);
  }

  private enqueueSync(force: boolean): Promise<UnifiedAuthSnapshot> {
    const sync = this.runExclusive(() => this.performSync(force)).finally(() => {
      if (this.inFlightSync === sync) this.inFlightSync = null;
    });
    this.inFlightSync = sync;
    return sync;
  }

  async ensureIntegrationBeforeStarStart(options?: { timeoutMs?: number }): Promise<void> {
    if (this.disposed || !this.options.starDataDir || !this.options.cliBinary) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      await Promise.race([
        this.prepareIntegrationForStarStart(() => timedOut),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve();
          }, options?.timeoutMs ?? 2500);
          timer.unref?.();
        }),
      ]);
    } catch {
      // Star can start while unified auth is unavailable.
    } finally {
      clearTimeout(timer);
    }
  }

  private async prepareIntegrationForStarStart(hasTimedOut: () => boolean): Promise<void> {
    const starDataDir = this.options.starDataDir;
    if (this.expectedIntegrationSha256 !== null && starDataDir) {
      const integrationPath = join(starDataDir, "private", INTEGRATION_FILE_NAME);
      const stats = await safeLstat(this.io, integrationPath).catch(() => null);
      if (stats && !stats.isSymbolicLink() && stats.isFile()) return;
    }
    if (this.inFlightSync) {
      await this.inFlightSync.catch(() => undefined);
      if (this.expectedIntegrationSha256 !== null || this.disposed || hasTimedOut()) return;
    }
    // Keep cached repairs ordered with account switches and credential clears.
    const cached = await this.runExclusive(async () => {
      if (this.disposed) return false;
      const state = await readUnifiedAuthState(this.options.userDataDir, this.io);
      if (!state?.user || state.serverUrl !== this.options.serverUrl ||
          !state.activeWorkspaceId || !await this.readProfileToken()) return false;
      const integration = await this.ensureIntegrationForState(state);
      if (this.disposed) return false;
      this.lastLinkedUserId ??= state.user.id;
      this.expectedIntegrationSha256 = integration.integrationSha256;
      if (hasTimedOut() && integration.integrationSha256 !== null) {
        this.notifyMulticaIntegration({
          integrationPath: integration.integrationPath,
          integrationSha256: integration.integrationSha256,
          changed: integration.integrationChanged,
          userId: state.user.id,
          accountSwitched: false,
        });
      }
      return true;
    });
    if (cached || this.disposed || hasTimedOut()) return;
    const cookies = await this.readCookies();
    if (!extractBayClawSessionCookies(cookies) || this.disposed || hasTimedOut()) return;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    await this.syncFromSession();
  }

  handleSessionCleared(): Promise<UnifiedAuthSnapshot> {
    this.inFlightSync = null;
    return this.runExclusive(() => this.performClear("signed_out"));
  }

  unlinkDevice(): Promise<UnifiedAuthSnapshot> {
    this.inFlightSync = null;
    return this.runExclusive(() => this.performClear("unlinked"));
  }

  renewIfNeeded(): Promise<UnifiedAuthSnapshot> {
    return this.runExclusive(async () => {
      const state = await readUnifiedAuthState(
        this.options.userDataDir,
        this.io,
      );
      const token = await this.readProfileToken();
      if (!state?.user || !token) {
        return this.performSync(false);
      }
      if (!this.tokenNeedsRenewal(state.tokenExpiresAt)) {
        await this.refreshCachedIntegration(state, state.user.id);
        this.updateActivePat(token, { userId: state.user.id });
        this.set({ status: "signed_in", profileLinked: true });
        if (this.snapshot.starHandshake === "fallback") await this.pushOwnerIdentity();
        return this.getSnapshot();
      }
      const cookies = await this.readCookies();
      const session = extractBayClawSessionCookies(cookies);
      const renewed = await this.renewStoredToken(token, state);
      if (renewed === "ok") {
        await this.refreshCachedIntegration(state, state.user.id);
        if (this.snapshot.starHandshake === "fallback") await this.pushOwnerIdentity();
        return this.getSnapshot();
      }
      if (renewed === "unauthorized" && session) {
        return this.performSync(true);
      }
      if (renewed === "unauthorized") {
        return this.performClear("signed_out");
      }
      this.set({ status: "error", error: "PAT renewal failed." });
      return this.getSnapshot();
    });
  }

  /* ---------------------------------------------------------------------- */

  private runExclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.chain.then(task, task);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private set(patch: Partial<UnifiedAuthSnapshot>): UnifiedAuthSnapshot {
    const next: UnifiedAuthSnapshot = { ...this.snapshot, ...patch };
    if (next.error === undefined) delete next.error;
    if (next.starHandshake !== "fallback") delete next.starHandshakeReason;
    this.snapshot = next;
    try {
      this.options.onChanged?.(copySnapshot(next));
    } catch {
      // A broken observer must not break credential maintenance.
    }
    return copySnapshot(next);
  }

  private updateActivePat(
    pat: string | null,
    options: { userId?: string; forceNotify?: boolean } = {},
  ): void {
    const normalized = typeof pat === "string" && pat.trim() ? pat.trim() : null;
    const changed = normalized !== this.activePat;
    this.activePat = normalized;
    if (!changed && !options.forceNotify) return;
    const normalizedUserId =
      normalized && typeof options.userId === "string" && options.userId.trim()
        ? options.userId.trim()
        : null;
    try {
      this.options.onAuthTokenChanged?.(normalized, {
        userId: normalizedUserId,
      });
    } catch {
      // A broken observer must not break credential maintenance.
    }
  }

  private async readCookies(): Promise<SessionCookie[]> {
    try {
      const cookies = await this.options.getCookies();
      return Array.isArray(cookies) ? cookies : [];
    } catch {
      return [];
    }
  }

  private async readProfileToken(): Promise<string | null> {
    return readUnifiedProfileToken({
      profileName: this.options.profileName,
      ...(this.options.homeDir ? { homeDir: this.options.homeDir } : {}),
      fs: this.io,
    });
  }

  private async ensureIntegrationForState(state: UnifiedAuthState) {
    const { starDataDir, cliBinary, homeDir, profileName, serverUrl } = this.options;
    if (!starDataDir || !cliBinary || !state.activeWorkspaceId) return NO_MANAGED_INTEGRATION;
    try {
      return await ensureManagedMulticaIntegrationFile({
        starDataDir,
        cliBinary,
        profileName,
        serverUrl: state.serverUrl || serverUrl,
        workspaceId: state.activeWorkspaceId,
        ...(homeDir ? { homeDir } : {}),
        fs: this.io,
      });
    } catch {
      return NO_MANAGED_INTEGRATION;
    }
  }

  private notifyMulticaIntegration(event: UnifiedAuthIntegrationEvent): void {
    this.expectedIntegrationSha256 = event.integrationSha256;
    try {
      this.options.onMulticaIntegrationChanged?.(event);
    } catch {
      // Integration observers must not interrupt authentication.
    }
  }

  private async refreshCachedIntegration(
    state: UnifiedAuthState,
    userId: string,
  ): Promise<string | null> {
    const integration = await this.ensureIntegrationForState(state);
    if (this.disposed) return null;
    this.lastLinkedUserId = userId;
    if (integration.integrationSha256 !== null) {
      this.notifyMulticaIntegration({
        integrationPath: integration.integrationPath,
        integrationSha256: integration.integrationSha256,
        changed: integration.integrationChanged,
        userId,
        accountSwitched: false,
      });
    }
    return integration.integrationSha256;
  }

  private expectedHost(): string {
    return (
      this.options.expectedHost ?? expectedHostFor(this.options.serverUrl)
    );
  }

  private tokenNeedsRenewal(expiresAt: string | null): boolean {
    if (!expiresAt) return false;
    const parsed = Date.parse(expiresAt);
    if (!Number.isFinite(parsed)) return false;
    const lead = this.options.renewLeadMs ?? DEFAULT_RENEW_LEAD_MS;
    return parsed - this.now().getTime() <= lead;
  }

  private linkOptions(session: BayClawSession): LinkDesktopSessionOptions {
    return {
      serverUrl: this.options.serverUrl,
      cookieHeader: session.cookieHeader,
      csrfToken: session.csrfToken,
      deviceName: this.options.deviceName,
      profileName: this.options.profileName,
      requestJson: this.options.requestJson,
      allowSelfSignedCert: this.options.allowSelfSignedCert,
      expectedHost: this.expectedHost(),
      ...(this.options.expiresInDays !== undefined
        ? { expiresInDays: this.options.expiresInDays }
        : {}),
    };
  }

  private async renewStoredToken(
    token: string,
    state: UnifiedAuthState,
  ): Promise<"ok" | "unauthorized" | "error"> {
    const result = await renewDesktopPat({
      serverUrl: this.options.serverUrl,
      token,
      requestJson: this.options.requestJson,
      allowSelfSignedCert: this.options.allowSelfSignedCert,
      expectedHost: this.expectedHost(),
    });
    if (result.status === "ok") {
      const tokenExpiresAt = result.expiresAt || state.tokenExpiresAt;
      if (tokenExpiresAt !== state.tokenExpiresAt) {
        await writeUnifiedAuthState(
          this.options.userDataDir,
          { ...state, tokenExpiresAt },
          this.io,
        ).catch(() => undefined);
      }
      this.updateActivePat(token, { userId: state.user?.id, forceNotify: true });
      this.set({
        status: "signed_in",
        profileLinked: true,
        tokenExpiresAt,
      });
      return "ok";
    }
    if (result.status === "unauthorized") return "unauthorized";
    // A transient renewal failure must not sign the user out while the token
    // is still valid; only an already-expired token is a hard error.
    const expiresAt = state.tokenExpiresAt ? Date.parse(state.tokenExpiresAt) : NaN;
    if (Number.isFinite(expiresAt) && expiresAt > this.now().getTime()) {
      this.set({ status: "signed_in", profileLinked: true });
      return "ok";
    }
    return "error";
  }

  /**
   * Startup can finish on either side of account linking. Reuse its handshake
   * only for the same owner, or send the newly linked owner once Star is ready.
   */
  async onStarRuntimeChanged(
    { mode, state }: Pick<StarRuntimeStatus, "mode" | "state">,
    startup?: StarStartupHandshake,
  ): Promise<void> {
    if (this.disposed || !this.options.applyOwnerIdentity) return;
    const runtime = { mode, state };
    this.starRuntime = runtime;
    const { status, user, profileLinked } = this.snapshot;
    if (status !== "signed_in" || !user || !profileLinked) return;
    if (this.deferStarHandshake()) return;
    if (startup?.userId === user.id) {
      this.recordStarHandshake(startup.result);
      return;
    }
    await this.runExclusive(async () => {
      if (this.starRuntime !== runtime || this.snapshot.user?.id !== user.id) return;
      await this.pushOwnerIdentity();
    });
  }

  private deferStarHandshake(): boolean {
    const runtime = this.starRuntime;
    if (runtime && runtime.mode !== "local") {
      if (this.snapshot.starHandshake !== "skipped") this.set({ starHandshake: "skipped" });
    } else if (!runtime || runtime.state === "running") {
      return false;
    } else if (runtime.state === "starting" || runtime.state === "installing" || runtime.state === "stopping") {
      if (this.snapshot.starHandshake !== "pending") this.set({ starHandshake: "pending" });
    } else {
      this.recordStarHandshake({ ok: false, reason: "unavailable" });
    }
    return true;
  }

  private recordStarHandshake(result: UnifiedAuthOwnerIdentityResult): void {
    this.set(result.ok
      ? { starHandshake: "ok" }
      : { starHandshake: "fallback", starHandshakeReason: result.reason ?? "unknown" });
  }

  private async pushOwnerIdentity(): Promise<void> {
    const { status, user, profileLinked } = this.snapshot;
    if (this.disposed || status !== "signed_in" || !user || !profileLinked) return;
    if (!this.options.applyOwnerIdentity || this.deferStarHandshake()) return;
    const runtime = this.starRuntime;
    if (this.snapshot.starHandshake !== "pending") this.set({ starHandshake: "pending" });
    let result: UnifiedAuthOwnerIdentityResult;
    try {
      result = await this.options.applyOwnerIdentity({
        userId: user.id,
        email: user.email,
        displayName: user.name,
      });
    } catch {
      result = { ok: false, reason: "unknown" };
    }
    if (!this.disposed && this.starRuntime === runtime) this.recordStarHandshake(result);
  }

  private async performSync(force: boolean): Promise<UnifiedAuthSnapshot> {
    if (this.disposed) return this.getSnapshot();
    this.initialized = true;
    const state = await readUnifiedAuthState(
      this.options.userDataDir,
      this.io,
    );
    const cookies = await this.readCookies();
    const session = extractBayClawSessionCookies(cookies);

    if (!session) {
      if (
        state?.user &&
        state.serverUrl === this.options.serverUrl &&
        this.options.isOffline?.() === true
      ) {
        const token = await this.readProfileToken();
        if (token) await this.refreshCachedIntegration(state, state.user.id);
        this.updateActivePat(token, { userId: state.user.id });
        this.set({
          status: "signed_in",
          user: state.user,
          workspaces: state.workspaces,
          activeWorkspaceId: state.activeWorkspaceId,
          profileLinked: token !== null,
          tokenExpiresAt: state.tokenExpiresAt,
          lastSyncedAt: state.lastSyncedAt,
          serverUrl: state.serverUrl,
        });
        const valid = !state.tokenExpiresAt || Date.parse(state.tokenExpiresAt) > this.now().getTime();
        if (token && valid && this.snapshot.starHandshake !== "ok") await this.pushOwnerIdentity();
        return this.getSnapshot();
      }
      if (state?.user) return this.performClear("signed_out");
      this.updateActivePat(null);
      this.set({
        status: "signed_out",
        user: null,
        workspaces: [],
        activeWorkspaceId: null,
        profileLinked: false,
        starHandshake: "skipped",
        tokenExpiresAt: null,
        lastSyncedAt: null,
        serverUrl: this.options.serverUrl,
      });
      return this.getSnapshot();
    }

    if (!force && state?.user && state.serverUrl === this.options.serverUrl) {
      const sessionUser = await readSessionUser(this.linkOptions(session));
      if (sessionUser.kind === "unauthorized") {
        return this.performClear("signed_out");
      }
      if (sessionUser.kind === "error") {
        // A transient failure must not rotate a working credential.
        const token = await this.readProfileToken();
        if (token) await this.refreshCachedIntegration(state, state.user.id);
        this.updateActivePat(token, { userId: state.user.id });
        this.set({
          status: "signed_in",
          user: state.user,
          workspaces: state.workspaces,
          activeWorkspaceId: state.activeWorkspaceId,
          profileLinked: token !== null,
          tokenExpiresAt: state.tokenExpiresAt,
          lastSyncedAt: state.lastSyncedAt,
          serverUrl: state.serverUrl,
          ...(this.snapshot.starHandshake === "fallback" ? { starHandshakeReason: "session" } : {}),
        });
        return this.getSnapshot();
      }
      // An account switch is exactly "same cookies, different user id".
      if (sessionUser.user.id === state.user.id) {
        const token = await this.readProfileToken();
        if (token && !this.tokenNeedsRenewal(state.tokenExpiresAt)) {
          await this.refreshCachedIntegration(state, state.user.id);
          this.updateActivePat(token, { userId: state.user.id });
          this.set({
            status: "signed_in",
            user: sessionUser.user,
            workspaces: state.workspaces,
            activeWorkspaceId: state.activeWorkspaceId,
            profileLinked: true,
            tokenExpiresAt: state.tokenExpiresAt,
            lastSyncedAt: state.lastSyncedAt,
            serverUrl: state.serverUrl,
          });
          await this.pushOwnerIdentity();
          return this.getSnapshot();
        }
        if (token) {
          const renewed = await this.renewStoredToken(token, state);
          if (renewed === "ok") {
            await this.refreshCachedIntegration(state, state.user.id);
            await this.pushOwnerIdentity();
            return this.getSnapshot();
          }
          if (renewed === "error") {
            this.set({ status: "error", error: "PAT renewal failed." });
            return this.getSnapshot();
          }
          // 401: fall through and mint a fresh PAT from the live session.
        }
      }
    }

    this.set({ status: "syncing", starHandshake: "pending" });
    const link = await linkDesktopSessionWithServer(this.linkOptions(session));
    if (link.kind === "signed_out") {
      return this.performClear("signed_out");
    }
    if (link.kind === "error") {
      this.set({ status: "error", error: link.error, starHandshake: "skipped" });
      return this.getSnapshot();
    }

    let credentials: WriteUnifiedCliCredentialsResult;
    if (this.disposed) return this.getSnapshot();
    try {
      credentials = await writeUnifiedCliCredentials({
        profileName: this.options.profileName,
        serverUrl: this.options.serverUrl,
        token: link.token,
        workspaceId: link.defaultWorkspaceId,
        deviceName: this.options.deviceName,
        ...(this.options.homeDir ? { homeDir: this.options.homeDir } : {}),
        ...(this.options.starDataDir
          ? { starDataDir: this.options.starDataDir }
          : {}),
        ...(this.options.cliBinary ? { cliBinary: this.options.cliBinary } : {}),
        previousManagedGlobalTokenSha256:
          state?.globalManagedTokenSha256 ?? null,
        fs: this.io,
      });
    } catch (error) {
      this.set({ status: "error", error: errorMessage(error) });
      return this.getSnapshot();
    }

    const syncedAt = this.now().toISOString();
    const nextState: UnifiedAuthState = {
      user: link.user,
      workspaces: link.workspaces,
      activeWorkspaceId: link.defaultWorkspaceId || null,
      profileName: this.options.profileName,
      patId: link.tokenId,
      patSha256: sha256(link.token),
      globalManagedTokenSha256: credentials.globalManagedTokenSha256,
      tokenExpiresAt: link.tokenExpiresAt,
      lastSyncedAt: syncedAt,
      serverUrl: this.options.serverUrl,
    };
    try {
      await writeUnifiedAuthState(
        this.options.userDataDir,
        nextState,
        this.io,
      );
    } catch (error) {
      this.set({ status: "error", error: errorMessage(error) });
      return this.getSnapshot();
    }

    const previousUserId = state?.user?.id ?? this.lastLinkedUserId;
    const accountSwitched = Boolean(previousUserId && previousUserId !== link.user.id);
    if (this.disposed) return this.getSnapshot();

    this.updateActivePat(link.token, { userId: link.user.id, forceNotify: true });
    this.set({
      status: "signed_in",
      user: link.user,
      workspaces: link.workspaces,
      activeWorkspaceId: nextState.activeWorkspaceId,
      profileName: this.options.profileName,
      profileLinked: true,
      globalSeeded: credentials.globalSeeded,
      starHandshake: this.options.applyOwnerIdentity ? "pending" : "skipped",
      tokenExpiresAt: link.tokenExpiresAt,
      lastSyncedAt: syncedAt,
      serverUrl: this.options.serverUrl,
    });
    this.lastLinkedUserId = link.user.id;
    this.notifyMulticaIntegration({
      integrationPath: credentials.integrationPath,
      integrationSha256: credentials.integrationSha256,
      changed: credentials.integrationChanged,
      userId: link.user.id,
      accountSwitched,
    });
    await this.pushOwnerIdentity();
    return this.getSnapshot();
  }

  private async performClear(
    status: Extract<UnifiedAuthStatus, "signed_out" | "unlinked">,
  ): Promise<UnifiedAuthSnapshot> {
    if (this.disposed) return this.getSnapshot();
    this.expectedIntegrationSha256 = null;
    this.initialized = true;
    this.updateActivePat(null, { forceNotify: true });
    const state = await readUnifiedAuthState(
      this.options.userDataDir,
      this.io,
    );
    if (state) {
      const cookies = await this.readCookies();
      const session = extractBayClawSessionCookies(cookies);
      if (session) {
        await unlinkDesktopSessionOnServer({
          serverUrl: state.serverUrl || this.options.serverUrl,
          cookieHeader: session.cookieHeader,
          csrfToken: session.csrfToken,
          tokenId: state.patId,
          profileName: state.profileName,
          deviceName: this.options.deviceName,
          requestJson: this.options.requestJson,
          allowSelfSignedCert: this.options.allowSelfSignedCert,
          expectedHost: this.expectedHost(),
        }).catch(() => undefined);
      }
      await clearUnifiedCliCredentials({
        profileName: state.profileName,
        ...(this.options.homeDir ? { homeDir: this.options.homeDir } : {}),
        trackedGlobalTokenSha256: state.globalManagedTokenSha256,
        fs: this.io,
      }).catch(() => undefined);
    }
    await this.io
      .rm(unifiedAuthStatePath(this.options.userDataDir), { force: true })
      .catch(() => undefined);
    this.set({
      status,
      user: null,
      workspaces: [],
      activeWorkspaceId: null,
      profileLinked: false,
      globalSeeded: false,
      starHandshake: "skipped",
      tokenExpiresAt: null,
      lastSyncedAt: null,
      serverUrl: this.options.serverUrl,
    });
    return this.getSnapshot();
  }
}
