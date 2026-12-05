import { execFile as nodeExecFile, spawn as nodeSpawn } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { isSameServerOrigin } from "../shared/url-protocol";
import { shouldScopeInsecureTls } from "./server-config";
import { isSafeExternalUrl } from "./window-security";

export const UPDATE_MANIFEST_PATH = "/downloads/shell/latest.json";
export const MAX_MANIFEST_BYTES = 128 * 1024;
export const MAX_UPDATE_BYTES = 512 * 1024 * 1024;
export const MAX_REDIRECTS = 3;
export const DEFAULT_MANIFEST_TIMEOUT_MS = 8000;
export const DEFAULT_DOWNLOAD_TIMEOUT_MS = 300_000;

const CONTROL_CHARACTERS = /\p{Cc}/u;
const SHA256_PATTERN = /^[0-9a-f]{64}$/i;
const MAX_NOTES_LENGTH = 2000;

const SUPPORTED_TARGET_KEYS: readonly UpdateTargetKey[] = [
  "darwin-arm64",
  "darwin-x64",
  "win32-x64",
];

export type UpdateTargetKind = "macos-zip" | "windows-nsis";
export type UpdateTargetKey = "darwin-arm64" | "darwin-x64" | "win32-x64";

export interface UpdateTarget {
  url: string;
  sha256: string;
  size?: number;
  kind: UpdateTargetKind;
  fallbackUrl?: string;
}

export interface UpdateManifest {
  version: string;
  publishedAt?: string;
  notes?: string;
  targets: Partial<Record<UpdateTargetKey, UpdateTarget>>;
}

export interface AvailableUpdate {
  currentVersion: string;
  version: string;
  publishedAt?: string;
  notes: string;
  targetKey: UpdateTargetKey;
  target: UpdateTarget;
}

export type UpdateCheckResult =
  | { status: "update-available"; update: AvailableUpdate }
  | { status: "up-to-date"; currentVersion: string; latestVersion: string }
  | {
      status: "unsupported-platform";
      currentVersion: string;
      latestVersion: string;
      targetKey: string;
    }
  | { status: "not-configured" }
  | { status: "error"; error: string };

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

const SEMVER_PATTERN = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

function hasLeadingZero(value: string): boolean {
  return value.length > 1 && value.startsWith("0");
}

/** Strict SemVer 2.0.0 parsing; returns null for anything a packager might typo. */
export function parseSemver(raw: string): ParsedSemver | null {
  if (typeof raw !== "string") return null;
  if (raw.trim() !== raw) return null;

  const match = SEMVER_PATTERN.exec(raw);
  if (!match) return null;

  const major = match[1];
  const minor = match[2];
  const patch = match[3];
  if (
    major === undefined ||
    minor === undefined ||
    patch === undefined ||
    hasLeadingZero(major) ||
    hasLeadingZero(minor) ||
    hasLeadingZero(patch)
  ) {
    return null;
  }

  const prerelease = match[4] ? match[4].split(".") : [];
  for (const identifier of prerelease) {
    if (identifier.length === 0) return null;
    if (/^\d+$/.test(identifier) && hasLeadingZero(identifier)) return null;
  }

  return {
    major: Number(major),
    minor: Number(minor),
    patch: Number(patch),
    prerelease,
  };
}

function comparePrerelease(a: string[], b: string[]): number {
  if (a.length === 0 && b.length === 0) return 0;
  // A stable release has higher precedence than any prerelease of it.
  if (a.length === 0) return 1;
  if (b.length === 0) return -1;

  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const left = a[index] as string;
    const right = b[index] as string;
    const leftNumeric = /^\d+$/.test(left);
    const rightNumeric = /^\d+$/.test(right);
    if (leftNumeric && rightNumeric) {
      const delta = Number(left) - Number(right);
      if (delta !== 0) return delta < 0 ? -1 : 1;
      continue;
    }
    if (leftNumeric) return -1;
    if (rightNumeric) return 1;
    if (left !== right) return left < right ? -1 : 1;
  }

  if (a.length === b.length) return 0;
  return a.length < b.length ? -1 : 1;
}

/** SemVer precedence: -1, 0, 1, or null when either version is unparsable. */
export function compareSemver(a: string, b: string): number | null {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (!left || !right) return null;

  for (const key of ["major", "minor", "patch"] as const) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1;
  }
  return comparePrerelease(left.prerelease, right.prerelease);
}

/** Maps the running platform/arch onto the manifest's target key, or null. */
export function resolveUpdateTargetKey(
  platform: NodeJS.Platform,
  arch: string,
): UpdateTargetKey | null {
  if (platform === "darwin" && arch === "arm64") return "darwin-arm64";
  if (platform === "darwin" && arch === "x64") return "darwin-x64";
  if (platform === "win32" && arch === "x64") return "win32-x64";
  return null;
}

function isRootRelativePath(value: string): boolean {
  return value.startsWith("/") && !value.startsWith("//");
}

/** Builds the manifest URL, refusing a cross-origin or non-http(s) server. */
export function buildUpdateManifestUrl(
  serverUrl: string,
  manifestPath: string = UPDATE_MANIFEST_PATH,
): string | null {
  if (!isSafeExternalUrl(serverUrl)) return null;
  if (typeof manifestPath !== "string") return null;
  if (!isRootRelativePath(manifestPath)) return null;
  if (CONTROL_CHARACTERS.test(manifestPath)) return null;

  let resolved: URL;
  try {
    resolved = new URL(manifestPath, serverUrl);
  } catch {
    return null;
  }

  const value = resolved.toString();
  if (!isSameServerOrigin(value, serverUrl)) return null;
  if (!isSafeExternalUrl(value)) return null;
  return value;
}

/**
 * Resolves a manifest-supplied artifact URL. Root-relative paths and absolute
 * URLs are both accepted, but only when the result stays on the configured
 * server: protocol-relative, backslash host tricks, and foreign origins fail.
 */
export function resolveSameOriginUpdateUrl(
  rawUrl: unknown,
  serverUrl: string,
): string | null {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (CONTROL_CHARACTERS.test(trimmed)) return null;
  if (!isSafeExternalUrl(serverUrl)) return null;

  if (trimmed.startsWith("/")) {
    if (!isRootRelativePath(trimmed)) return null;
    let resolved: URL;
    try {
      resolved = new URL(trimmed, serverUrl);
    } catch {
      return null;
    }
    const value = resolved.toString();
    if (!isSameServerOrigin(value, serverUrl)) return null;
    if (!isSafeExternalUrl(value)) return null;
    return value;
  }

  if (!isSafeExternalUrl(trimmed)) return null;
  let value: string;
  try {
    value = new URL(trimmed).toString();
  } catch {
    return null;
  }
  if (!isSameServerOrigin(value, serverUrl)) return null;
  return value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function expectedKindForTargetKey(key: UpdateTargetKey): UpdateTargetKind {
  return key === "win32-x64" ? "windows-nsis" : "macos-zip";
}

/**
 * Parses and sanitizes an update manifest. Individual targets that violate the
 * contract (wrong kind, invalid checksum, foreign URL, bad size) are dropped
 * instead of poisoning the whole feed; a broken document returns null.
 */
export function parseUpdateManifest(
  raw: string,
  serverUrl: string,
): UpdateManifest | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;

  const version = typeof parsed.version === "string" ? parsed.version.trim() : "";
  if (!version || !parseSemver(version)) return null;

  const targetsRaw = parsed.targets;
  if (!isPlainObject(targetsRaw)) return null;

  const targets: Partial<Record<UpdateTargetKey, UpdateTarget>> = {};
  for (const key of SUPPORTED_TARGET_KEYS) {
    const entry = targetsRaw[key];
    if (!isPlainObject(entry)) continue;

    const url = resolveSameOriginUpdateUrl(entry.url, serverUrl);
    if (!url) continue;

    const sha256 = typeof entry.sha256 === "string" ? entry.sha256.trim() : "";
    if (!SHA256_PATTERN.test(sha256)) continue;

    if (entry.kind !== expectedKindForTargetKey(key)) continue;

    let size: number | undefined;
    if (entry.size !== undefined) {
      if (
        typeof entry.size !== "number" ||
        !Number.isSafeInteger(entry.size) ||
        entry.size <= 0 ||
        entry.size > MAX_UPDATE_BYTES
      ) {
        continue;
      }
      size = entry.size;
    }

    let fallbackUrl: string | undefined;
    if (entry.fallbackUrl !== undefined) {
      if (typeof entry.fallbackUrl !== "string") continue;
      const resolvedFallback = resolveSameOriginUpdateUrl(entry.fallbackUrl, serverUrl);
      if (!resolvedFallback) {
        // A non-empty but unsafe fallback rejects the target; an empty one
        // simply means the author omitted the optional field.
        if (entry.fallbackUrl.trim() !== "") continue;
      } else {
        fallbackUrl = resolvedFallback;
      }
    }

    const target: UpdateTarget = {
      url,
      sha256: sha256.toLowerCase(),
      kind: expectedKindForTargetKey(key),
    };
    if (size !== undefined) target.size = size;
    if (fallbackUrl !== undefined) target.fallbackUrl = fallbackUrl;
    targets[key] = target;
  }

  const manifest: UpdateManifest = { version, targets };
  if (typeof parsed.publishedAt === "string") {
    const publishedAt = parsed.publishedAt.trim();
    if (publishedAt) manifest.publishedAt = publishedAt;
  }
  if (typeof parsed.notes === "string") {
    const notes = parsed.notes.trim().slice(0, MAX_NOTES_LENGTH);
    if (notes) manifest.notes = notes;
  }
  return manifest;
}

const MAC_APP_BUNDLE_PATTERN = /^(.*\.app)\/Contents\/MacOS\/[^/]+$/;

/** Extracts `/Applications/BayClaw.app` from its Mach-O executable path. */
export function resolveMacAppBundlePath(execPath: string): string | null {
  if (typeof execPath !== "string") return null;
  const match = MAC_APP_BUNDLE_PATTERN.exec(execPath);
  return match?.[1] ?? null;
}

/** Gatekeeper translocation and mounted DMG volumes are read-only. */
export function isReadOnlyMacVolumePath(appBundlePath: string): boolean {
  if (typeof appBundlePath !== "string") return false;
  return (
    appBundlePath.startsWith("/Volumes/") ||
    appBundlePath.includes("/AppTranslocation/")
  );
}

export type AccessSyncFn = (targetPath: string, mode: number) => void;

export interface InPlaceReplacementResult {
  ok: boolean;
  reason?: string;
}

/**
 * An in-place swap needs write access to both the bundle and its parent folder.
 * A translocated or DMG-mounted bundle can never be replaced where it sits.
 */
export function canReplaceMacAppInPlace(
  appBundlePath: string,
  accessSyncFn: AccessSyncFn = fs.accessSync,
): InPlaceReplacementResult {
  if (isReadOnlyMacVolumePath(appBundlePath)) {
    return { ok: false, reason: "translocated_or_volume" };
  }
  try {
    accessSyncFn(appBundlePath, fs.constants.W_OK);
    accessSyncFn(path.dirname(appBundlePath), fs.constants.W_OK);
  } catch {
    return { ok: false, reason: "not_writable" };
  }
  return { ok: true };
}

/**
 * The detached swap script. Every path arrives through a positional argument,
 * so no manifest value is ever interpolated into shell syntax.
 */
export const MACOS_APPLY_UPDATE_SCRIPT = `#!/bin/sh
OLD_PID="$1"
TARGET_APP="$2"
NEW_APP="$3"
WORK_DIR="$4"

i=0
while [ "$i" -lt 150 ]; do
  if ! kill -0 "$OLD_PID" 2>/dev/null; then
    break
  fi
  sleep 0.2
  i=$((i + 1))
done

if kill -0 "$OLD_PID" 2>/dev/null; then
  rm -rf "$WORK_DIR"
  exit 1
fi

BACKUP="$TARGET_APP.bayclaw-backup.$$"
if ! mv "$TARGET_APP" "$BACKUP"; then
  exit 1
fi

if mv "$NEW_APP" "$TARGET_APP"; then
  /usr/bin/xattr -cr "$TARGET_APP" 2>/dev/null || true
  rm -rf "$BACKUP"
else
  mv "$BACKUP" "$TARGET_APP"
  exit 1
fi

rm -rf "$WORK_DIR"
/usr/bin/open -n "$TARGET_APP"
`;

/** NSIS silent in-place update flags; portable installs show the wizard. */
export function buildWindowsInstallerArgs(options: { isPortable: boolean }): string[] {
  return options.isPortable ? [] : ["--updated", "--force-run", "/S"];
}

/** Constant-time comparison of two SHA-256 digests rendered as hex. */
export function sha256Equals(actualHex: string, expectedHex: string): boolean {
  if (typeof actualHex !== "string" || typeof expectedHex !== "string") return false;
  if (!SHA256_PATTERN.test(actualHex) || !SHA256_PATTERN.test(expectedHex)) return false;
  const actual = Buffer.from(actualHex, "hex");
  const expected = Buffer.from(expectedHex, "hex");
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

function hostOf(serverUrl: string): string {
  try {
    return new URL(serverUrl).host;
  } catch {
    return "";
  }
}

function isRedirectStatus(status: number): boolean {
  return (
    status === 301 || status === 302 || status === 303 || status === 307 || status === 308
  );
}

function normalizeLocation(value: string | string[] | undefined): string | null {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.length > 0) return value[0] ?? null;
  return null;
}

export interface UpdateHttpResponse {
  status: number;
  body: string;
  location?: string | null;
}

export interface UpdateHttpRequestOptions {
  maxBytes: number;
  timeoutMs: number;
  allowSelfSignedCert: boolean;
  expectedHost: string;
}

export type UpdateHttpFetcher = (
  url: string,
  options: UpdateHttpRequestOptions,
) => Promise<UpdateHttpResponse>;

const defaultUpdateFetcher: UpdateHttpFetcher = (targetUrl, options) => {
  return new Promise<UpdateHttpResponse>((resolve, reject) => {
    const parsed = new URL(targetUrl);
    const insecure = shouldScopeInsecureTls(
      targetUrl,
      options.expectedHost,
      options.allowSelfSignedCert,
    );
    const agent = insecure
      ? new https.Agent({ rejectUnauthorized: false, keepAlive: false })
      : undefined;

    const onResponse = (response: http.IncomingMessage): void => {
      const status = response.statusCode ?? 0;
      const location = normalizeLocation(response.headers.location);
      if (isRedirectStatus(status) && location) {
        response.resume();
        resolve({ status, body: "", location });
        return;
      }

      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > options.maxBytes) {
          response.destroy(new Error("Response exceeds the maximum size"));
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => {
        resolve({ status, body: Buffer.concat(chunks).toString("utf8"), location });
      });
      response.on("error", reject);
    };

    const request =
      parsed.protocol === "https:"
        ? https.get(targetUrl, { agent, timeout: options.timeoutMs }, onResponse)
        : http.get(targetUrl, { timeout: options.timeoutMs }, onResponse);

    request.on("timeout", () => request.destroy(new Error("Request timed out")));
    request.on("error", reject);
  });
};

export interface CheckForUpdatesOptions {
  serverUrl: string;
  allowSelfSignedCert: boolean;
  currentVersion: string;
  platform?: NodeJS.Platform;
  arch?: string;
  manifestPath?: string;
  timeoutMs?: number;
  fetchImpl?: UpdateHttpFetcher;
}

function evaluateManifest(
  manifest: UpdateManifest,
  currentVersion: string,
  platform: NodeJS.Platform,
  arch: string,
): UpdateCheckResult {
  const comparison = compareSemver(manifest.version, currentVersion);
  if (comparison === null) {
    return { status: "error", error: "Invalid version comparison" };
  }
  if (comparison <= 0) {
    return {
      status: "up-to-date",
      currentVersion,
      latestVersion: manifest.version,
    };
  }

  const targetKey = resolveUpdateTargetKey(platform, arch);
  const target = targetKey ? manifest.targets[targetKey] : undefined;
  if (!targetKey || !target) {
    return {
      status: "unsupported-platform",
      currentVersion,
      latestVersion: manifest.version,
      targetKey: `${platform}-${arch}`,
    };
  }

  const update: AvailableUpdate = {
    currentVersion,
    version: manifest.version,
    notes: manifest.notes ?? "",
    targetKey,
    target,
  };
  if (manifest.publishedAt) update.publishedAt = manifest.publishedAt;
  return { status: "update-available", update };
}

/** Reads `${serverUrl}/downloads/shell/latest.json` through same-origin redirects. */
export async function checkForUpdates(
  options: CheckForUpdatesOptions,
): Promise<UpdateCheckResult> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;

  const manifestUrl = buildUpdateManifestUrl(
    options.serverUrl,
    options.manifestPath ?? UPDATE_MANIFEST_PATH,
  );
  if (!manifestUrl) return { status: "not-configured" };

  const fetcher = options.fetchImpl ?? defaultUpdateFetcher;
  const timeoutMs =
    typeof options.timeoutMs === "number" && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_MANIFEST_TIMEOUT_MS;

  let targetUrl = manifestUrl;
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const response = await fetcher(targetUrl, {
        maxBytes: MAX_MANIFEST_BYTES,
        timeoutMs,
        allowSelfSignedCert: options.allowSelfSignedCert,
        expectedHost: hostOf(options.serverUrl),
      });

      if (isRedirectStatus(response.status)) {
        const location = response.location ?? null;
        if (!location) {
          return { status: "error", error: `HTTP ${response.status}` };
        }
        const next = resolveSameOriginUpdateUrl(location, options.serverUrl);
        if (!next) {
          return {
            status: "error",
            error: "Update manifest redirected to another origin",
          };
        }
        targetUrl = next;
        continue;
      }

      if (response.status === 404) return { status: "not-configured" };
      if (response.status < 200 || response.status >= 300) {
        return { status: "error", error: `HTTP ${response.status}` };
      }

      const manifest = parseUpdateManifest(response.body, options.serverUrl);
      if (!manifest) return { status: "error", error: "Invalid update manifest" };
      return evaluateManifest(manifest, options.currentVersion, platform, arch);
    }
    return { status: "error", error: "Too many redirects" };
  } catch (error) {
    return {
      status: "error",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export interface DownloadProgressInfo {
  receivedBytes: number;
  totalBytes: number;
}

export interface DownloadAndVerifyUpdateOptions {
  url: string;
  serverUrl: string;
  allowSelfSignedCert: boolean;
  expectedSha256: string;
  expectedSize?: number;
  destinationPath: string;
  timeoutMs?: number;
  onProgress?: (info: DownloadProgressInfo) => void;
  /** Streaming transport override; defaults to the Node http/https opener. */
  openStreamImpl?: UpdateStreamOpener;
}

export interface VerifiedUpdateFile {
  filePath: string;
  bytes: number;
  sha256: string;
}

export interface UpdateResponseStreamHandlers {
  onData: (chunk: Buffer) => void;
  onEnd: () => void;
  onError: (error: Error) => void;
}

export interface UpdateResponseStream {
  headers: Record<string, string | string[] | undefined>;
  start: (handlers: UpdateResponseStreamHandlers) => void;
  destroy: () => void;
  pause?: () => void;
  resume?: () => void;
}

export interface UpdateStreamRequestOptions {
  timeoutMs: number;
  allowSelfSignedCert: boolean;
  expectedHost: string;
}

export type UpdateStreamOpenResult =
  | { redirect: string }
  | { stream: UpdateResponseStream };

export type UpdateStreamOpener = (
  targetUrl: string,
  options: UpdateStreamRequestOptions,
) => Promise<UpdateStreamOpenResult>;

/**
 * Adapts a paused Node response to `UpdateResponseStream`. The response is
 * paused before any listener is attached, so chunks that arrive while the
 * caller prepares its destination file are held by the socket instead of
 * dropped by a "data" handler that does not exist yet.
 */
function wrapNodeResponseStream(
  response: http.IncomingMessage,
): UpdateResponseStream {
  response.pause();
  let ended = false;
  let started = false;
  let destroyed = false;
  let earlyError: Error | null = null;
  let earlyClosedIncomplete = false;
  let handlers: UpdateResponseStreamHandlers | null = null;

  response.on("error", (error: Error) => {
    if (destroyed) return;
    if (handlers) handlers.onError(error);
    else earlyError = error;
  });
  response.on("close", () => {
    if (destroyed || ended || response.complete) return;
    if (handlers) {
      handlers.onError(
        new Error("Download connection closed before transfer completed"),
      );
    } else {
      earlyClosedIncomplete = true;
    }
  });

  return {
    headers: response.headers,
    start(nextHandlers) {
      if (started || destroyed) return;
      started = true;
      handlers = nextHandlers;
      if (earlyError) {
        handlers.onError(earlyError);
        return;
      }
      if (earlyClosedIncomplete) {
        handlers.onError(
          new Error("Download connection closed before transfer completed"),
        );
        return;
      }
      response.on("data", (chunk: Buffer) => {
        if (!destroyed) handlers?.onData(chunk);
      });
      response.on("end", () => {
        ended = true;
        if (!destroyed) handlers?.onEnd();
      });
      response.resume();
    },
    destroy() {
      destroyed = true;
      response.destroy();
    },
    pause() {
      response.pause();
    },
    resume() {
      response.resume();
    },
  };
}

function openUpdateStream(
  targetUrl: string,
  options: UpdateStreamRequestOptions,
): Promise<UpdateStreamOpenResult> {
  return new Promise<UpdateStreamOpenResult>((resolve, reject) => {
    const parsed = new URL(targetUrl);
    const insecure = shouldScopeInsecureTls(
      targetUrl,
      options.expectedHost,
      options.allowSelfSignedCert,
    );
    const agent = insecure
      ? new https.Agent({ rejectUnauthorized: false, keepAlive: false })
      : undefined;

    const onResponse = (response: http.IncomingMessage): void => {
      const status = response.statusCode ?? 0;
      const location = normalizeLocation(response.headers.location);
      if (isRedirectStatus(status) && location) {
        response.resume();
        resolve({ redirect: location });
        return;
      }
      if (status < 200 || status >= 300) {
        response.resume();
        reject(new Error(`HTTP ${status}`));
        return;
      }
      resolve({ stream: wrapNodeResponseStream(response) });
    };

    const request =
      parsed.protocol === "https:"
        ? https.get(targetUrl, { agent, timeout: options.timeoutMs }, onResponse)
        : http.get(targetUrl, { timeout: options.timeoutMs }, onResponse);

    request.on("timeout", () => request.destroy(new Error("Download timed out")));
    request.on("error", reject);
  });
}

/**
 * Streams an artifact to disk while hashing it, then verifies the advertised
 * SHA-256 and size. Any failure removes the partial file before throwing.
 */
export async function downloadAndVerifyUpdate(
  options: DownloadAndVerifyUpdateOptions,
): Promise<VerifiedUpdateFile> {
  const initialUrl = resolveSameOriginUpdateUrl(options.url, options.serverUrl);
  if (!initialUrl) {
    throw new Error("Update download URL is not a same-origin http(s) URL");
  }
  if (!SHA256_PATTERN.test(options.expectedSha256)) {
    throw new Error("Invalid expected SHA-256 checksum");
  }

  const timeoutMs =
    typeof options.timeoutMs === "number" && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_DOWNLOAD_TIMEOUT_MS;
  const requestOptions: UpdateStreamRequestOptions = {
    timeoutMs,
    allowSelfSignedCert: options.allowSelfSignedCert,
    expectedHost: hostOf(options.serverUrl),
  };
  const openStream = options.openStreamImpl ?? openUpdateStream;

  let openedStream: UpdateResponseStream | null = null;
  try {
    let targetUrl = initialUrl;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const outcome = await openStream(targetUrl, requestOptions);
      if ("redirect" in outcome) {
        const next = resolveSameOriginUpdateUrl(outcome.redirect, options.serverUrl);
        if (!next) throw new Error("Update download redirected to another origin");
        targetUrl = next;
        continue;
      }
      openedStream = outcome.stream;
      break;
    }
    if (!openedStream) throw new Error("Too many redirects while downloading the update");

    const stream: UpdateResponseStream = openedStream;
    const headerLength = Number(stream.headers["content-length"]);
    const totalBytes =
      options.expectedSize ??
      (Number.isFinite(headerLength) && headerLength > 0 ? headerLength : 0);
    const fileStream = fs.createWriteStream(options.destinationPath, { mode: 0o600 });
    const hash = createHash("sha256");
    let receivedBytes = 0;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const settle = (error?: Error): void => {
        if (settled) return;
        settled = true;
        stream.destroy();
        fileStream.destroy();
        if (error) reject(error);
        else resolve();
      };

      stream.start({
        onData: (chunk) => {
          if (settled) return;
          receivedBytes += chunk.length;
          if (receivedBytes > MAX_UPDATE_BYTES) {
            settle(new Error("Update exceeds the maximum size"));
            return;
          }
          hash.update(chunk);
          options.onProgress?.({
            receivedBytes,
            totalBytes,
          });
          if (!fileStream.write(chunk) && stream.pause && stream.resume) {
            stream.pause();
            fileStream.once("drain", () => stream.resume?.());
          }
        },
        onEnd: () => fileStream.end(),
        onError: (error) => settle(error),
      });
      fileStream.on("error", (error) => settle(error));
      fileStream.on("finish", () => settle());
    });

    const actualHex = hash.digest("hex");
    if (options.expectedSize !== undefined && options.expectedSize !== receivedBytes) {
      throw new Error("Downloaded size mismatch");
    }
    if (!sha256Equals(actualHex, options.expectedSha256)) {
      throw new Error("SHA-256 checksum mismatch");
    }

    return {
      filePath: options.destinationPath,
      bytes: receivedBytes,
      sha256: actualHex,
    };
  } catch (error) {
    fs.rmSync(options.destinationPath, { force: true });
    throw error;
  }
}

export type ExecFileImpl = (
  file: string,
  args: string[],
  callback: (error: Error | null) => void,
) => void;

const defaultExecFile: ExecFileImpl = (file, args, callback) => {
  nodeExecFile(file, args, (error) => {
    callback(error ?? null);
  });
};

export interface SpawnedProcess {
  unref: () => void;
}

export type SpawnImpl = (
  command: string,
  args: string[],
  options: { detached: boolean; stdio: "ignore"; windowsHide?: boolean },
) => SpawnedProcess;

const defaultSpawn: SpawnImpl = (command, args, options) => nodeSpawn(command, args, options);

function runExecFile(
  impl: ExecFileImpl,
  file: string,
  args: string[],
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    impl(file, args, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function isDirectory(targetPath: string): boolean {
  try {
    return fs.statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

function findExtractedApp(extractDir: string): string | null {
  const preferred = path.join(extractDir, "BayClaw.app");
  if (isDirectory(preferred)) return preferred;

  let entries: string[];
  try {
    entries = fs.readdirSync(extractDir);
  } catch {
    return null;
  }

  const apps = entries
    .filter((entry) => entry.endsWith(".app"))
    .map((entry) => path.join(extractDir, entry))
    .filter(isDirectory);
  return apps.length === 1 ? (apps[0] as string) : null;
}

export interface StageAndLaunchMacUpdateOptions {
  zipPath: string;
  appBundlePath: string;
  workDir: string;
  pid?: number;
  execFileImpl?: ExecFileImpl;
  spawnImpl?: SpawnImpl;
}

export interface StageAndLaunchMacUpdateResult {
  scriptPath: string;
  newAppPath: string;
}

/** Unpacks the downloaded zip and hands the swap to a detached helper script. */
export async function stageAndLaunchMacUpdate(
  options: StageAndLaunchMacUpdateOptions,
): Promise<StageAndLaunchMacUpdateResult> {
  const execFileImpl = options.execFileImpl ?? defaultExecFile;
  const spawnImpl = options.spawnImpl ?? defaultSpawn;

  const extractDir = path.join(options.workDir, "extracted");
  fs.mkdirSync(extractDir, { recursive: true, mode: 0o700 });

  await runExecFile(execFileImpl, "/usr/bin/ditto", [
    "-x",
    "-k",
    options.zipPath,
    extractDir,
  ]);

  const newAppPath = findExtractedApp(extractDir);
  if (!newAppPath) {
    throw new Error("The update archive did not contain a macOS application bundle");
  }
  if (!isDirectory(path.join(newAppPath, "Contents", "MacOS"))) {
    throw new Error("The extracted application bundle is incomplete");
  }

  try {
    await runExecFile(execFileImpl, "/usr/bin/xattr", ["-cr", newAppPath]);
  } catch {
    // xattr is best-effort; a quarantined bundle still launches.
  }

  const scriptPath = path.join(options.workDir, "apply-update.sh");
  fs.writeFileSync(scriptPath, MACOS_APPLY_UPDATE_SCRIPT, { mode: 0o700 });
  fs.chmodSync(scriptPath, 0o700);

  const child = spawnImpl(
    "/bin/sh",
    [
      scriptPath,
      String(options.pid ?? process.pid),
      options.appBundlePath,
      newAppPath,
      options.workDir,
    ],
    { detached: true, stdio: "ignore" },
  );
  child.unref();

  return { scriptPath, newAppPath };
}

export interface LaunchWindowsUpdateOptions {
  installerPath: string;
  isPortable: boolean;
  spawnImpl?: SpawnImpl;
}

/** Launches the NSIS installer detached from this (soon to exit) process. */
export function launchWindowsUpdate(options: LaunchWindowsUpdateOptions): void {
  const spawnImpl = options.spawnImpl ?? defaultSpawn;
  const args = buildWindowsInstallerArgs({ isPortable: options.isPortable });
  const child = spawnImpl(options.installerPath, args, {
    detached: true,
    stdio: "ignore",
    windowsHide: false,
  });
  child.unref();
}
