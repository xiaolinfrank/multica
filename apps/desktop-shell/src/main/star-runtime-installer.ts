import { execFile as nodeExecFile } from "node:child_process";
import { createHash, verify as nodeVerify } from "node:crypto";
import fs from "node:fs";
import {
  chmod,
  copyFile as nodeCopyFile,
  link as nodeLink,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { isSameServerOrigin } from "../shared/url-protocol";
import type {
  NetworkTransportState,
  StarMode,
  StarRuntimeInstallProgress,
} from "../shared/types";
import { isSafeExternalUrl } from "./window-security";
import { assertOpenClawRollbackSafe, readOpenClawHost } from "./star-openclaw-state";
import {
  compareSemver,
  parseSemver,
  resolveSameOriginUpdateUrl,
  sha256Equals,
  type UpdateHttpFetcher,
  type UpdateResponseStream,
  type UpdateStreamOpener,
} from "./updater";

export type { StarRuntimeInstallProgress };

/**
 * Installs the shared, managed Star (HelixHelm) runtime into
 * `runtimeRoot/releases/<version>` and flips a `current.json` pointer to it.
 *
 * The module has no runtime `"electron"` import: every network, process, and
 * filesystem side effect is injectable, so Vitest exercises the real logic
 * without Electron or a user runtime.
 */

export const DEFAULT_STAR_RUNTIME_MANIFEST_PATH = "/downloads/star-runtime/latest.json";
export const MAX_STAR_RUNTIME_MANIFEST_BYTES = 128 * 1024;
export const MAX_STAR_RUNTIME_ARCHIVE_BYTES = 1_500 * 1024 * 1024;
export const MAX_STAR_RUNTIME_REDIRECTS = 3;
export const DEFAULT_STAR_RUNTIME_MANIFEST_TIMEOUT_MS = 8000;
export const DEFAULT_STAR_RUNTIME_DOWNLOAD_TIMEOUT_MS = 600_000;

const CONTROL_CHARACTERS = /\p{Cc}/u;
const SHA256_PATTERN = /^[0-9a-f]{64}$/i;
const ED25519_SIGNATURE_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const MAX_NOTES_LENGTH = 2000;

export type StarRuntimeTargetKey = "darwin-arm64" | "darwin-x64" | "win32-x64";

const SUPPORTED_TARGETS: readonly StarRuntimeTargetKey[] = [
  "darwin-arm64",
  "darwin-x64",
  "win32-x64",
];

export const STAR_RUNTIME_BASE_COMPONENTS = ["channels", "node", "openclaw", "tools"] as const;
export type StarRuntimeBaseComponent = (typeof STAR_RUNTIME_BASE_COMPONENTS)[number];

const STAR_RUNTIME_OVERLAY_COMPONENTS = new Set([
  "application", "bin", "bundled-skills", "native-skills", "runtime-manifest.json",
]);

export interface StarRuntimeOverlayTarget {
  url: string;
  sha256: string;
  size: number;
  baseKey: string;
  baseComponents: StarRuntimeBaseComponent[];
  kind?: "tar.gz" | "zip";
  signature?: string;
}

export interface StarRuntimeTarget {
  nodeVersion?: string;
  openclawVersion?: string;
  url: string;
  sha256: string;
  size: number;
  kind?: "tar.gz" | "zip";
  signature?: string;
  overlay?: StarRuntimeOverlayTarget;
}

export interface StarRuntimeManifest {
  schemaVersion?: number;
  version: string;
  publishedAt?: string;
  notes?: string;
  minShellVersion?: string;
  nodeVersion?: string;
  openclawVersion?: string;
  targets: Partial<Record<StarRuntimeTargetKey, StarRuntimeTarget>>;
}

export interface StarRuntimeCurrentPointer {
  schemaVersion: 1;
  version: string;
  runtimeDir: string;
  sha256: string;
  installedAt: string;
  previousVersion?: string;
  previousRuntimeDir?: string;
  /** Additive: lets a rollback restore the previous release's checksum. */
  previousSha256?: string;
}

/** Shape of `<releaseDir>/runtime-manifest.json`. */
export interface StarRuntimeReleaseManifest {
  schemaVersion?: number;
  version: string;
  target?: string;
  nodeVersion?: string;
  openclawVersion?: string;
  baseKey?: string;
  baseComponents?: StarRuntimeBaseComponent[];
  entry: { node: string; gateway: string; workbench: string };
}

/** Absolute paths resolved from a validated release manifest. */
export interface StarRuntimeEntryPaths {
  node: string;
  gateway: string;
  workbench: string;
}

/* -------------------------------------------------------------------------- */
/* Injectable filesystem and process adapters                                 */
/* -------------------------------------------------------------------------- */

export interface StarInstallerStat {
  nlink?: number;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

export interface StarInstallerFs {
  readFile(path: string, encoding: "utf8"): Promise<string>;
  writeFile(path: string, data: string, options: { mode?: number }): Promise<void>;
  mkdir(
    path: string,
    options: { recursive: boolean; mode?: number },
  ): Promise<unknown>;
  rename(oldPath: string, newPath: string): Promise<void>;
  rm(
    path: string,
    options: { recursive?: boolean; force?: boolean },
  ): Promise<void>;
  lstat(path: string): Promise<StarInstallerStat>;
  readdir(path: string): Promise<string[]>;
  chmod(path: string, mode: number): Promise<void>;
  link(existingPath: string, newPath: string): Promise<void>;
  copyFile(src: string, dest: string): Promise<void>;
}

const defaultFs: StarInstallerFs = {
  readFile: (path, encoding) => readFile(path, encoding),
  writeFile: (path, data, options) => writeFile(path, data, options),
  mkdir: (path, options) => mkdir(path, options),
  rename: (oldPath, newPath) => rename(oldPath, newPath),
  rm: (path, options) => rm(path, options),
  lstat: (path) => lstat(path),
  readdir: (path) => readdir(path),
  chmod: (path, mode) => chmod(path, mode),
  link: nodeLink,
  copyFile: nodeCopyFile,
};

function resolveFs(override?: Partial<StarInstallerFs>): StarInstallerFs {
  return { ...defaultFs, ...override };
}

export type StarInstallerExecFile = (
  file: string,
  args: string[],
  callback: (error: Error | null, stdout?: string, stderr?: string) => void,
) => void;

const defaultExecFile: StarInstallerExecFile = (file, args, callback) => {
  nodeExecFile(
    file,
    args,
    { maxBuffer: 64 * 1024 * 1024, windowsHide: true },
    (error, stdout, stderr) => {
      callback(
        error ?? null,
        typeof stdout === "string" ? stdout : "",
        typeof stderr === "string" ? stderr : "",
      );
    },
  );
};

function runExecFile(
  impl: StarInstallerExecFile,
  file: string,
  args: string[],
): Promise<string> {
  return new Promise<string>((resolvePromise, rejectPromise) => {
    impl(file, args, (error, stdout) => {
      if (error) rejectPromise(error);
      else resolvePromise(typeof stdout === "string" ? stdout : "");
    });
  });
}

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException)?.code ?? "";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/* -------------------------------------------------------------------------- */
/* Manifest parsing and update checks                                         */
/* -------------------------------------------------------------------------- */

/** Maps the running platform/arch onto a manifest target key, or null. */
export function resolveStarRuntimeTargetKey(
  platform: NodeJS.Platform,
  arch: string,
): StarRuntimeTargetKey | null {
  if (platform === "darwin" && arch === "arm64") return "darwin-arm64";
  if (platform === "darwin" && arch === "x64") return "darwin-x64";
  if (platform === "win32" && arch === "x64") return "win32-x64";
  return null;
}

/** Builds the manifest URL, refusing a cross-origin or non-http(s) server. */
export function buildStarRuntimeManifestUrl(
  serverUrl: string,
  manifestPath: string = DEFAULT_STAR_RUNTIME_MANIFEST_PATH,
): string | null {
  if (!isSafeExternalUrl(serverUrl)) return null;
  if (typeof manifestPath !== "string") return null;
  if (!manifestPath.startsWith("/") || manifestPath.startsWith("//")) return null;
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

function isBaseComponent(value: unknown): value is StarRuntimeBaseComponent {
  return STAR_RUNTIME_BASE_COMPONENTS.some((component) => component === value);
}

function parseBaseMetadata(record: Record<string, unknown>) {
  const { baseKey, baseComponents } = record;
  if (typeof baseKey !== "string" || !SHA256_PATTERN.test(baseKey)) return null;
  if (!Array.isArray(baseComponents) || !baseComponents.every(isBaseComponent)) return null;
  const components = new Set(baseComponents);
  if (components.size !== baseComponents.length || !components.has("node") || !components.has("openclaw")) {
    return null;
  }
  return {
    baseKey: baseKey.toLowerCase(),
    baseComponents: STAR_RUNTIME_BASE_COMPONENTS.filter((component) => components.has(component)),
  };
}

function parseOverlayTarget(raw: unknown, serverUrl: string): StarRuntimeOverlayTarget | null {
  if (!isPlainObject(raw)) return null;
  const url = resolveSameOriginUpdateUrl(raw.url, serverUrl);
  const { sha256, size, kind, signature } = raw;
  const base = parseBaseMetadata(raw);
  if (!url || !base || typeof sha256 !== "string" || !SHA256_PATTERN.test(sha256)) return null;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0 || size > MAX_STAR_RUNTIME_ARCHIVE_BYTES) {
    return null;
  }
  if (kind !== undefined && kind !== "tar.gz" && kind !== "zip") return null;
  if (signature !== undefined) {
    if (typeof signature !== "string" || !ED25519_SIGNATURE_PATTERN.test(signature)) return null;
    const bytes = Buffer.from(signature, "base64");
    const encoded = bytes.toString("base64");
    if (bytes.length !== 64 || (signature !== encoded && signature !== encoded.replace(/=+$/, ""))) return null;
  }
  return {
    url,
    sha256: sha256.toLowerCase(),
    size,
    ...base,
    ...(kind === undefined ? {} : { kind }),
    ...(signature === undefined ? {} : { signature }),
  };
}

/**
 * Validates a Star runtime feed. Every target URL must stay on the configured
 * server; a target that violates the contract is dropped rather than poisoning
 * the whole feed, and a structurally broken document returns null.
 */
export function parseStarRuntimeManifest(
  raw: unknown,
  serverUrl: string,
): StarRuntimeManifest | null {
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!isPlainObject(parsed)) return null;
  if (parsed.schemaVersion !== undefined && parsed.schemaVersion !== 1) return null;

  const version = typeof parsed.version === "string" ? parsed.version.trim() : "";
  if (!version || !parseSemver(version)) return null;

  const targetsRaw = parsed.targets;
  if (!isPlainObject(targetsRaw)) return null;

  const minShellVersion = optionalString(parsed, "minShellVersion");
  if (parsed.minShellVersion !== undefined && (!minShellVersion || !parseSemver(minShellVersion))) return null;
  const nodeVersion = optionalString(parsed, "nodeVersion");
  const openclawVersion = optionalString(parsed, "openclawVersion");
  const targets: Partial<Record<StarRuntimeTargetKey, StarRuntimeTarget>> = {};
  for (const key of SUPPORTED_TARGETS) {
    const entry = targetsRaw[key];
    if (!isPlainObject(entry)) continue;

    const url = resolveSameOriginUpdateUrl(entry.url, serverUrl);
    if (!url) continue;

    const sha256 = typeof entry.sha256 === "string" ? entry.sha256.trim().toLowerCase() : "";
    if (!SHA256_PATTERN.test(sha256)) continue;

    if (
      typeof entry.size !== "number" ||
      !Number.isSafeInteger(entry.size) ||
      entry.size <= 0 ||
      entry.size > MAX_STAR_RUNTIME_ARCHIVE_BYTES
    ) {
      continue;
    }

    let kind: "tar.gz" | "zip" | undefined;
    if (entry.kind !== undefined) {
      if (entry.kind !== "tar.gz" && entry.kind !== "zip") continue;
      kind = entry.kind;
    }

    const entryNode = optionalString(entry, "nodeVersion");
    const entryHost = optionalString(entry, "openclawVersion");
    if ((entry.nodeVersion !== undefined && !entryNode) ||
        (entry.openclawVersion !== undefined && !entryHost)) continue;
    const targetNode = entryNode ?? nodeVersion;
    const targetHost = entryHost ?? openclawVersion;
    if ((entry.minShellVersion !== undefined && entry.minShellVersion !== minShellVersion) ||
        (nodeVersion && nodeVersion !== targetNode) || (openclawVersion && openclawVersion !== targetHost)) continue;
    const target: StarRuntimeTarget = { url, sha256, size: entry.size };
    if (targetNode) target.nodeVersion = targetNode;
    if (targetHost) target.openclawVersion = targetHost;
    if (kind) target.kind = kind;
    const signature = optionalString(entry, "signature");
    if (signature) target.signature = signature;
    const overlay = parseOverlayTarget(entry.overlay, serverUrl);
    if (overlay) target.overlay = overlay;
    targets[key] = target;
  }

  const manifest: StarRuntimeManifest = { version, targets };
  const publishedAt = optionalString(parsed, "publishedAt");
  if (publishedAt) manifest.publishedAt = publishedAt;
  const notes = optionalString(parsed, "notes");
  if (notes) manifest.notes = notes.slice(0, MAX_NOTES_LENGTH);
  if (minShellVersion) manifest.minShellVersion = minShellVersion;
  if (nodeVersion) manifest.nodeVersion = nodeVersion;
  if (openclawVersion) manifest.openclawVersion = openclawVersion;
  return manifest;
}

function validPointer(value: unknown): StarRuntimeCurrentPointer | null {
  if (!isPlainObject(value)) return null;
  if (value.schemaVersion !== 1) return null;
  const version = typeof value.version === "string" ? value.version.trim() : "";
  if (!version || !parseSemver(version)) return null;
  const runtimeDir = typeof value.runtimeDir === "string" ? value.runtimeDir.trim() : "";
  if (!runtimeDir) return null;
  const sha256 = typeof value.sha256 === "string" ? value.sha256.trim().toLowerCase() : "";
  if (!SHA256_PATTERN.test(sha256)) return null;
  const installedAt = typeof value.installedAt === "string" ? value.installedAt.trim() : "";
  if (!installedAt) return null;

  const pointer: StarRuntimeCurrentPointer = {
    schemaVersion: 1,
    version,
    runtimeDir,
    sha256,
    installedAt,
  };
  const previousVersion = optionalString(value, "previousVersion");
  if (previousVersion && parseSemver(previousVersion)) {
    pointer.previousVersion = previousVersion;
  }
  const previousRuntimeDir = optionalString(value, "previousRuntimeDir");
  if (previousRuntimeDir) pointer.previousRuntimeDir = previousRuntimeDir;
  const previousSha256 = optionalString(value, "previousSha256");
  if (previousSha256 && SHA256_PATTERN.test(previousSha256)) {
    pointer.previousSha256 = previousSha256.toLowerCase();
  }
  return pointer;
}

/** Reads `<runtimeRoot>/current.json`, tolerating a missing or corrupt file. */
export async function readStarRuntimeCurrent(
  runtimeRoot: string,
  ioOverride?: Partial<StarInstallerFs>,
): Promise<StarRuntimeCurrentPointer | null> {
  const io = resolveFs(ioOverride);
  let raw: string;
  try {
    raw = await io.readFile(join(runtimeRoot, "current.json"), "utf8");
  } catch {
    return null;
  }
  try {
    return validPointer(JSON.parse(raw));
  } catch {
    return null;
  }
}

export type StarRuntimeCheckResult =
  | {
      status: "install-available" | "update-available";
      currentVersion: string | null;
      version: string;
      notes: string;
      targetKey: StarRuntimeTargetKey;
      target: StarRuntimeTarget;
    }
  | { status: "up-to-date"; currentVersion: string; latestVersion: string }
  | { status: "unsupported-platform"; latestVersion: string; targetKey: string }
  | {
      status: "incompatible-shell";
      latestVersion: string;
      minShellVersion: string;
      shellVersion: string;
    }
  | { status: "error"; error: string };

export interface CheckStarRuntimeUpdateOptions {
  serverUrl: string;
  allowSelfSignedCert: boolean;
  runtimeRoot: string;
  shellVersion: string;
  /** The caller found a current pointer without usable runtime entry points. */
  repairMissingRuntime?: boolean;
  platform?: NodeJS.Platform;
  arch?: string;
  manifestPath?: string;
  timeoutMs?: number;
  fetchImpl: UpdateHttpFetcher;
  fs?: Partial<StarInstallerFs>;
}

export interface ShouldAutoUpdateStarRuntimeOptions {
  starEnabled: boolean;
  mode: StarMode;
  /** When omitted the shell honors automatic updates by default. */
  autoUpdate?: boolean;
  currentlyInstalled: boolean;
  checkStatus: StarRuntimeCheckResult["status"];
  installInProgress: boolean;
  /** Optional active network transport state; DERP relay skips silent large downloads. */
  networkState?: NetworkTransportState;
}

/**
 * True only for a managed, installed Star runtime that the feed reports as
 * behind, when automatic updates are not opted out, no install is running, and
 * traffic is not flowing through a DERP relay (manual updates remain allowed).
 * Attached and remote modes are never touched by the updater.
 */
export function shouldAutoUpdateStarRuntime(
  options: ShouldAutoUpdateStarRuntimeOptions,
): boolean {
  return (
    options.starEnabled &&
    options.mode === "local" &&
    options.autoUpdate !== false &&
    options.currentlyInstalled &&
    options.checkStatus === "update-available" &&
    !options.installInProgress &&
    options.networkState !== "tsnet_derp"
  );
}

function isRedirectStatus(status: number): boolean {
  return (
    status === 301 || status === 302 || status === 303 || status === 307 || status === 308
  );
}

function hostOf(serverUrl: string): string {
  try {
    return new URL(serverUrl).host;
  } catch {
    return "";
  }
}

/** Fetches the feed through same-origin redirects and evaluates it. */
export async function checkStarRuntimeUpdate(
  options: CheckStarRuntimeUpdateOptions,
): Promise<StarRuntimeCheckResult> {
  const manifestUrl = buildStarRuntimeManifestUrl(
    options.serverUrl,
    options.manifestPath ?? DEFAULT_STAR_RUNTIME_MANIFEST_PATH,
  );
  if (!manifestUrl) {
    return { status: "error", error: "The Star runtime feed URL is not configured." };
  }

  const timeoutMs =
    typeof options.timeoutMs === "number" && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_STAR_RUNTIME_MANIFEST_TIMEOUT_MS;

  let targetUrl = manifestUrl;
  try {
    for (let hop = 0; hop <= MAX_STAR_RUNTIME_REDIRECTS; hop += 1) {
      const response = await options.fetchImpl(targetUrl, {
        maxBytes: MAX_STAR_RUNTIME_MANIFEST_BYTES,
        timeoutMs,
        allowSelfSignedCert: options.allowSelfSignedCert,
        expectedHost: hostOf(options.serverUrl),
      });

      if (isRedirectStatus(response.status)) {
        const location = response.location ?? null;
        if (!location) return { status: "error", error: `HTTP ${response.status}` };
        const next = resolveSameOriginUpdateUrl(location, options.serverUrl);
        if (!next) {
          return {
            status: "error",
            error: "Star runtime manifest redirected to another origin",
          };
        }
        targetUrl = next;
        continue;
      }

      if (response.status === 404) {
        return {
          status: "error",
          error: "This server does not publish a Star runtime feed.",
        };
      }
      if (response.status < 200 || response.status >= 300) {
        return { status: "error", error: `HTTP ${response.status}` };
      }

      const manifest = parseStarRuntimeManifest(response.body, options.serverUrl);
      if (!manifest) {
        return { status: "error", error: "Invalid Star runtime manifest" };
      }

      if (manifest.minShellVersion) {
        const comparison = compareSemver(options.shellVersion, manifest.minShellVersion);
        if (comparison === null || comparison < 0) {
          return {
            status: "incompatible-shell",
            latestVersion: manifest.version,
            minShellVersion: manifest.minShellVersion,
            shellVersion: options.shellVersion,
          };
        }
      }

      const targetKey = resolveStarRuntimeTargetKey(
        options.platform ?? process.platform,
        options.arch ?? process.arch,
      );
      const target = targetKey ? manifest.targets[targetKey] : undefined;
      if (!targetKey || !target) {
        return {
          status: "unsupported-platform",
          latestVersion: manifest.version,
          targetKey: `${options.platform ?? process.platform}-${options.arch ?? process.arch}`,
        };
      }

      const current = await readStarRuntimeCurrent(options.runtimeRoot, options.fs);
      if (!current) {
        return {
          status: "install-available",
          currentVersion: null,
          version: manifest.version,
          notes: manifest.notes ?? "",
          targetKey,
          target,
        };
      }

      const comparison = compareSemver(manifest.version, current.version);
      if (comparison === null) {
        return { status: "error", error: "Invalid version comparison" };
      }
      if (comparison <= 0 && !options.repairMissingRuntime) {
        return {
          status: "up-to-date",
          currentVersion: current.version,
          latestVersion: manifest.version,
        };
      }

      return {
        status: "update-available",
        currentVersion: current.version,
        version: manifest.version,
        notes: manifest.notes ?? "",
        targetKey,
        target,
      };
    }
    return { status: "error", error: "Too many redirects" };
  } catch (error) {
    return { status: "error", error: errorMessage(error) };
  }
}

/* -------------------------------------------------------------------------- */
/* Signature and streaming download verification                              */
/* -------------------------------------------------------------------------- */

/**
 * Verifies a detached Ed25519 signature. Invalid keys, malformed signatures,
 * and verification failures all return false instead of throwing.
 */
export function verifyEd25519Signature(
  filePathOrBuffer: string | Buffer,
  signatureBase64: string,
  publicKeyPem: string,
): boolean {
  const signature = typeof signatureBase64 === "string" ? signatureBase64.trim() : "";
  if (!signature || !ED25519_SIGNATURE_PATTERN.test(signature)) return false;
  if (typeof publicKeyPem !== "string" || !publicKeyPem.includes("PUBLIC KEY")) {
    return false;
  }

  let data: Buffer;
  try {
    data =
      typeof filePathOrBuffer === "string"
        ? fs.readFileSync(filePathOrBuffer)
        : filePathOrBuffer;
  } catch {
    return false;
  }
  const signatureBuffer = Buffer.from(signature, "base64");
  if (signatureBuffer.length === 0) return false;

  try {
    return nodeVerify(null, data, publicKeyPem, signatureBuffer);
  } catch {
    return false;
  }
}

export interface DownloadStarRuntimeProgress {
  receivedBytes: number;
  totalBytes: number;
  percent: number | null;
}

export interface DownloadStarRuntimeOptions {
  url: string;
  serverUrl: string;
  allowSelfSignedCert: boolean;
  expectedSha256: string;
  expectedSize?: number;
  destinationPath: string;
  timeoutMs?: number;
  onProgress?: (info: DownloadStarRuntimeProgress) => void;
  openStreamImpl: UpdateStreamOpener;
  signatureBase64?: string;
  publicKeyPem?: string;
  readFileImpl?: (path: string) => Buffer;
}

export interface VerifiedStarRuntimeArchive {
  filePath: string;
  bytes: number;
  sha256: string;
}

/**
 * Streams an archive to disk while hashing it, then verifies the advertised
 * SHA-256, the exact size when given, and an optional Ed25519 signature. Any
 * failure removes the partial file before throwing.
 */
export async function downloadAndVerifyStarRuntime(
  options: DownloadStarRuntimeOptions,
): Promise<VerifiedStarRuntimeArchive> {
  const initialUrl = resolveSameOriginUpdateUrl(options.url, options.serverUrl);
  if (!initialUrl) {
    throw new Error("Star runtime download URL is not a same-origin http(s) URL");
  }
  if (!SHA256_PATTERN.test(options.expectedSha256)) {
    throw new Error("Invalid expected SHA-256 checksum");
  }
  if ((options.signatureBase64 ?? "") !== "" && !options.publicKeyPem) {
    throw new Error("A signature requires a public key");
  }

  const timeoutMs =
    typeof options.timeoutMs === "number" && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_STAR_RUNTIME_DOWNLOAD_TIMEOUT_MS;

  let openedStream: UpdateResponseStream | null = null;
  try {
    let targetUrl = initialUrl;
    for (let hop = 0; hop <= MAX_STAR_RUNTIME_REDIRECTS; hop += 1) {
      const outcome = await options.openStreamImpl(targetUrl, {
        timeoutMs,
        allowSelfSignedCert: options.allowSelfSignedCert,
        expectedHost: hostOf(options.serverUrl),
      });
      if ("redirect" in outcome) {
        const next = resolveSameOriginUpdateUrl(outcome.redirect, options.serverUrl);
        if (!next) {
          throw new Error("Star runtime download redirected to another origin");
        }
        targetUrl = next;
        continue;
      }
      openedStream = outcome.stream;
      break;
    }
    if (!openedStream) {
      throw new Error("Too many redirects while downloading the Star runtime");
    }

    const stream: UpdateResponseStream = openedStream;
    const headerLength = Number(stream.headers["content-length"]);
    const totalBytes =
      options.expectedSize ??
      (Number.isFinite(headerLength) && headerLength > 0 ? headerLength : 0);
    const fileStream = fs.createWriteStream(options.destinationPath, { mode: 0o600 });
    const hash = createHash("sha256");
    let receivedBytes = 0;

    await new Promise<void>((resolvePromise, rejectPromise) => {
      let settled = false;
      const settle = (error?: Error): void => {
        if (settled) return;
        settled = true;
        stream.destroy();
        fileStream.destroy();
        if (error) rejectPromise(error);
        else resolvePromise();
      };

      stream.start({
        onData: (chunk) => {
          if (settled) return;
          receivedBytes += chunk.length;
          if (receivedBytes > MAX_STAR_RUNTIME_ARCHIVE_BYTES) {
            settle(new Error("Star runtime archive exceeds the maximum size"));
            return;
          }
          hash.update(chunk);
          options.onProgress?.({
            receivedBytes,
            totalBytes,
            percent:
              totalBytes > 0
                ? Math.min(100, Math.floor((receivedBytes / totalBytes) * 100))
                : null,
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
      throw new Error("Downloaded Star runtime size mismatch");
    }
    if (!sha256Equals(actualHex, options.expectedSha256)) {
      throw new Error("Star runtime SHA-256 checksum mismatch");
    }
    if (options.signatureBase64 && options.publicKeyPem) {
      const readFileImpl = options.readFileImpl ?? ((path: string) => fs.readFileSync(path));
      const verified = verifyEd25519Signature(
        readFileImpl(options.destinationPath),
        options.signatureBase64,
        options.publicKeyPem,
      );
      if (!verified) throw new Error("Star runtime signature verification failed");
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

/* -------------------------------------------------------------------------- */
/* Archive inspection and extraction                                          */
/* -------------------------------------------------------------------------- */

export type ArchiveEntryInspection =
  | { ok: true }
  | { ok: false; error: string };

/** Rejects absolute entry names and any `..` traversal in a tar listing. */
export function inspectArchiveEntries(listing: string): ArchiveEntryInspection {
  if (typeof listing !== "string") {
    return { ok: false, error: "The archive listing is unreadable." };
  }
  for (const rawLine of listing.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const entry = line.replace(/\\/g, "/").replace(/\/+$/, "");
    if (!entry) continue;
    if (entry.startsWith("/") || entry.startsWith("//") || /^[a-zA-Z]:/.test(entry)) {
      return { ok: false, error: `The archive contains an absolute path: ${entry}` };
    }
    if (entry.split("/").includes("..")) {
      return { ok: false, error: `The archive contains a path traversal entry: ${entry}` };
    }
  }
  return { ok: true };
}

export function inspectOverlayArchiveEntries(listing: string): ArchiveEntryInspection {
  const inspection = inspectArchiveEntries(listing);
  if (!inspection.ok) return inspection;

  for (const line of listing.split(/\r?\n/)) {
    const component = line.trim().replace(/\\/g, "/").split("/").find((part) => part && part !== ".");
    if (!component) continue;
    if (!STAR_RUNTIME_OVERLAY_COMPONENTS.has(component)) {
      return { ok: false, error: `The overlay archive contains an unexpected component: ${component}` };
    }
  }
  return { ok: true };
}

function isPathInside(root: string, candidate: string): boolean {
  const normalizedRoot = resolve(root);
  const normalizedCandidate = resolve(candidate);
  return (
    normalizedCandidate === normalizedRoot ||
    normalizedCandidate.startsWith(`${normalizedRoot}${sep}`)
  );
}

/** Rejects `..`, absolute paths, and control characters in a manifest entry. */
export function isSafeRelativeEntry(raw: string): boolean {
  if (typeof raw !== "string") return false;
  const value = raw.trim();
  if (!value) return false;
  if (CONTROL_CHARACTERS.test(value)) return false;
  if (value.startsWith("/") || value.startsWith("\\")) return false;
  if (/^[a-zA-Z]:/.test(value)) return false;
  const parts = value.replace(/\\/g, "/").split("/");
  return parts.every((part) => part !== "..");
}

/**
 * Validates `<releaseDir>/runtime-manifest.json` and resolves its declared
 * entry points. Every entry must stay inside `releaseDir`.
 */
export function validateStarRuntimeManifestFile(
  raw: unknown,
  releaseDir: string,
): { manifest: StarRuntimeReleaseManifest; entry: StarRuntimeEntryPaths } | null {
  if (!isPlainObject(raw)) return null;
  if (raw.schemaVersion !== undefined && raw.schemaVersion !== 1) return null;

  const version = typeof raw.version === "string" ? raw.version.trim() : "";
  if (!version || !parseSemver(version)) return null;

  const entryRaw = raw.entry;
  if (!isPlainObject(entryRaw)) return null;
  const node = typeof entryRaw.node === "string" ? entryRaw.node.trim() : "";
  const gateway = typeof entryRaw.gateway === "string" ? entryRaw.gateway.trim() : "";
  const workbench = typeof entryRaw.workbench === "string" ? entryRaw.workbench.trim() : "";
  if (!node || !gateway || !workbench) return null;
  if (
    !isSafeRelativeEntry(node) ||
    !isSafeRelativeEntry(gateway) ||
    !isSafeRelativeEntry(workbench)
  ) {
    return null;
  }

  const resolvedEntry: StarRuntimeEntryPaths = {
    node: resolve(releaseDir, node),
    gateway: resolve(releaseDir, gateway),
    workbench: resolve(releaseDir, workbench),
  };
  if (
    !isPathInside(releaseDir, resolvedEntry.node) ||
    !isPathInside(releaseDir, resolvedEntry.gateway) ||
    !isPathInside(releaseDir, resolvedEntry.workbench)
  ) {
    return null;
  }

  const manifest: StarRuntimeReleaseManifest = {
    version,
    entry: { node, gateway, workbench },
    ...parseBaseMetadata(raw),
  };
  if (raw.schemaVersion !== undefined) manifest.schemaVersion = 1;
  const target = optionalString(raw, "target");
  if (target) manifest.target = target;
  const nodeVersion = optionalString(raw, "nodeVersion");
  if (nodeVersion) manifest.nodeVersion = nodeVersion;
  const openclawVersion = optionalString(raw, "openclawVersion");
  if (openclawVersion) manifest.openclawVersion = openclawVersion;
  return { manifest, entry: resolvedEntry };
}

/** Recursively refuses any symbolic link in the extracted tree. */
async function assertNoSymlinks(io: StarInstallerFs, root: string): Promise<void> {
  const entries = await io.readdir(root);
  for (const name of entries) {
    const target = join(root, name);
    const stats = await io.lstat(target);
    if (stats.isSymbolicLink()) {
      throw new Error(`The archive extracted a symbolic link: ${name}`);
    }
    if (stats.isDirectory()) await assertNoSymlinks(io, target);
  }
}

async function readReleaseMetadata(io: StarInstallerFs, releaseDir: string) {
  let raw: unknown;
  try {
    raw = JSON.parse(await io.readFile(join(releaseDir, "runtime-manifest.json"), "utf8"));
  } catch {
    throw new Error("The archive has no readable runtime-manifest.json");
  }
  const validated = validateStarRuntimeManifestFile(raw, releaseDir);
  if (!validated) {
    throw new Error("runtime-manifest.json declares an invalid entry point");
  }
  return validated;
}

async function readReleaseManifest(
  io: StarInstallerFs,
  releaseDir: string,
): Promise<{ manifest: StarRuntimeReleaseManifest; entry: StarRuntimeEntryPaths }> {
  const validated = await readReleaseMetadata(io, releaseDir);
  for (const key of ["node", "gateway", "workbench"] as const) {
    const target = validated.entry[key];
    let stats: StarInstallerStat;
    try {
      stats = await io.lstat(target);
    } catch {
      throw new Error(`runtime-manifest.json entry is missing: ${key}`);
    }
    if (!stats.isFile()) {
      throw new Error(`runtime-manifest.json entry is not a file: ${key}`);
    }
  }
  return validated;
}

/**
 * Resolves Windows' built-in bsdtar (`%SystemRoot%\System32\tar.exe`), which
 * handles `.zip` archives natively even when Git Bash's GNU `tar.exe` precedes
 * System32 on PATH.
 */
export function resolveTarExecutable(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (platform !== "win32") return "tar";
  const systemRoot = (env.SystemRoot || env.WINDIR || "C:\\Windows").replace(/[\\/]+$/, "");
  return `${systemRoot}\\System32\\tar.exe`;
}

export interface ExtractStarRuntimeArchiveOptions {
  platform?: NodeJS.Platform;
  kind?: "tar.gz" | "zip";
  execFileImpl?: StarInstallerExecFile;
  fs?: Partial<StarInstallerFs>;
  env?: NodeJS.ProcessEnv;
}

export interface ExtractedStarRuntime {
  releaseDir: string;
  manifest: StarRuntimeReleaseManifest;
  entry: StarRuntimeEntryPaths;
}

/**
 * Inspects, extracts, and verifies a Star runtime archive. `tar`/`ditto` are
 * invoked with argv arrays only; no archive name is ever interpolated into a
 * shell string. A symbolic link or escaping entry aborts the extraction.
 */
export async function extractStarRuntimeArchive(
  archivePath: string,
  destDir: string,
  options: ExtractStarRuntimeArchiveOptions = {},
): Promise<ExtractedStarRuntime> {
  const io = resolveFs(options.fs);
  await extractArchiveTree(archivePath, destDir, options, io, inspectArchiveEntries);
  const { manifest, entry } = await readReleaseManifest(io, destDir);
  return { releaseDir: destDir, manifest, entry };
}

async function extractArchiveTree(
  archivePath: string,
  destDir: string,
  options: ExtractStarRuntimeArchiveOptions,
  io: StarInstallerFs,
  inspect: (listing: string) => ArchiveEntryInspection,
): Promise<void> {
  const platform = options.platform ?? process.platform;
  const execFileImpl = options.execFileImpl ?? defaultExecFile;
  const tarCommand = resolveTarExecutable(platform, options.env);
  const kind = options.kind ?? (archivePath.toLowerCase().endsWith(".zip") ? "zip" : "tar.gz");

  const listing = await runExecFile(
    execFileImpl,
    tarCommand,
    kind === "tar.gz" ? ["-tzf", archivePath] : ["-tf", archivePath],
  );
  const inspection = inspect(listing);
  if (!inspection.ok) throw new Error(inspection.error);

  await io.mkdir(destDir, { recursive: true, mode: 0o700 });
  if (kind === "tar.gz") {
    await runExecFile(execFileImpl, tarCommand, ["-xzf", archivePath, "-C", destDir]);
  } else if (platform === "darwin") {
    await runExecFile(execFileImpl, "/usr/bin/ditto", ["-x", "-k", archivePath, destDir]);
  } else {
    await runExecFile(execFileImpl, tarCommand, ["-xf", archivePath, "-C", destDir]);
  }

  await assertNoSymlinks(io, destDir);
}

/* -------------------------------------------------------------------------- */
/* Install, rollback, and rollback detection                                  */
/* -------------------------------------------------------------------------- */

function randomSuffix(): string {
  return `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

async function writeCurrentPointer(
  io: StarInstallerFs,
  runtimeRoot: string,
  pointer: StarRuntimeCurrentPointer,
): Promise<void> {
  const target = join(runtimeRoot, "current.json");
  const suffix = randomSuffix();
  const tempPath = `${target}.${suffix}.tmp`;
  try {
    await io.writeFile(tempPath, `${JSON.stringify(pointer, null, 2)}\n`, { mode: 0o600 });
    try {
      await io.rename(tempPath, target);
    } catch (firstError) {
      const code = errorCode(firstError);
      if (code !== "EEXIST" && code !== "EPERM" && code !== "EACCES") {
        throw firstError;
      }
      const backupPath = `${target}.${suffix}.bak`;
      let backedUp = false;
      try {
        await io.rename(target, backupPath);
        backedUp = true;
      } catch (backupError) {
        if (errorCode(backupError) !== "ENOENT") throw firstError;
      }
      try {
        await io.rename(tempPath, target);
      } catch (retryError) {
        if (backedUp) await io.rename(backupPath, target).catch(() => undefined);
        throw retryError;
      }
      if (backedUp) await io.rm(backupPath, { force: true }).catch(() => undefined);
    }
  } catch (error) {
    await io.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
  await io.chmod(target, 0o600).catch(() => undefined);
}

export interface InstallStarRuntimeOptions {
  runtimeRoot: string;
  serverUrl: string;
  allowSelfSignedCert: boolean;
  version: string;
  target: StarRuntimeTarget;
  onProgress?: (progress: StarRuntimeInstallProgress) => void;
  openStreamImpl: UpdateStreamOpener;
  platform?: NodeJS.Platform;
  now?: () => Date;
  fs?: Partial<StarInstallerFs>;
  execFileImpl?: StarInstallerExecFile;
  signaturePublicKeyPem?: string;
  timeoutMs?: number;
}

export type InstallStarRuntimeResult =
  | { ok: true; pointer: StarRuntimeCurrentPointer; installMode?: "full" | "overlay" }
  | { ok: false; error: string };

function resolveArchiveKind(target: Pick<StarRuntimeTarget, "kind" | "url">): "tar.gz" | "zip" {
  if (target.kind) return target.kind;
  const pathname = target.url.toLowerCase().split(/[?#]/)[0] ?? "";
  return pathname.endsWith(".zip") ? "zip" : "tar.gz";
}

async function isRealDirectory(io: StarInstallerFs, path: string): Promise<boolean> {
  const stats = await io.lstat(path);
  return stats.isDirectory() && !stats.isSymbolicLink();
}

async function findMatchingStarRuntimeBase({
  previous, overlay, releasesDir, io,
}: {
  previous: StarRuntimeCurrentPointer | null;
  overlay: StarRuntimeOverlayTarget;
  releasesDir: string;
  io: StarInstallerFs;
}): Promise<{ donorDir: string; manifest: StarRuntimeReleaseManifest } | null> {
  if (!previous || !(await isRealDirectory(io, releasesDir).catch(() => false))) return null;
  for (const candidate of [previous.runtimeDir, previous.previousRuntimeDir]) {
    if (!candidate) continue;
    const donorDir = resolve(candidate);
    // Releases are direct children, so a donor path cannot traverse a symlink in between.
    if (dirname(donorDir) !== resolve(releasesDir)) continue;
    try {
      if (!(await isRealDirectory(io, donorDir))) continue;
      const manifestStat = await io.lstat(join(donorDir, "runtime-manifest.json"));
      if (!manifestStat.isFile() || manifestStat.isSymbolicLink()) continue;
      const { manifest } = await readReleaseMetadata(io, donorDir);
      if (manifest.baseKey !== overlay.baseKey) continue;
      if (manifest.baseComponents?.join(",") !== overlay.baseComponents.join(",")) continue;
      const components = await Promise.all(
        overlay.baseComponents.map((component) => isRealDirectory(io, join(donorDir, component))),
      );
      if (components.every(Boolean)) return { donorDir, manifest };
    } catch {
      // An unusable current release can still have a usable rollback release.
    }
  }
  return null;
}

const LINK_FALLBACK_CODES = new Set(["EXDEV", "EPERM", "EACCES", "ENOTSUP", "ENOSYS", "EMLINK"]);

async function cloneBaseComponentTree({
  donorDir, destDir, component, platform, io, execFileImpl, useFileAdapters,
}: {
  donorDir: string;
  destDir: string;
  component: StarRuntimeBaseComponent;
  platform: NodeJS.Platform;
  io: StarInstallerFs;
  execFileImpl: StarInstallerExecFile;
  useFileAdapters: boolean;
}): Promise<void> {
  if (!isBaseComponent(component)) throw new Error("Invalid Star runtime base component");
  const src = join(donorDir, component);
  const dst = join(destDir, component);
  if (!isPathInside(donorDir, src) || !isPathInside(destDir, dst) || !(await isRealDirectory(io, src))) {
    throw new Error(`Invalid Star runtime base directory: ${component}`);
  }

  if (platform === "darwin" && !useFileAdapters) {
    await assertNoSymlinks(io, src);
    try {
      await runExecFile(execFileImpl, "/bin/cp", ["-cRp", src, dst]);
    } catch {
      await io.rm(dst, { recursive: true, force: true });
      await runExecFile(execFileImpl, "/bin/cp", ["-pR", src, dst]);
    }
    return;
  }

  let useHardlinks = true;
  async function cloneDirectory(source: string, destination: string, inPlugin = false): Promise<void> {
    await io.mkdir(destination, { recursive: false });
    const names = await io.readdir(source);
    // OpenClaw validates plugin files as single-link files. Hardlinking a
    // plugin into an update also invalidates the currently running release.
    const copyPlugin = inPlugin || names.includes("openclaw.plugin.json");
    for (const name of names) {
      const sourceEntry = join(source, name);
      const destEntry = join(destination, name);
      const stats = await io.lstat(sourceEntry);
      if (stats.isSymbolicLink() || (!stats.isDirectory() && !stats.isFile())) {
        throw new Error(`Invalid entry in Star runtime base component: ${component}/${name}`);
      }
      if (stats.isDirectory()) {
        await cloneDirectory(sourceEntry, destEntry, copyPlugin);
        continue;
      }
      if (useHardlinks && !copyPlugin) {
        try {
          await io.link(sourceEntry, destEntry);
          continue;
        } catch (error) {
          if (!LINK_FALLBACK_CODES.has(errorCode(error))) throw error;
          useHardlinks = false;
        }
      }
      await io.copyFile(sourceEntry, destEntry);
    }
  }
  await cloneDirectory(src, dst);
}

/**
 * Downloads, verifies, extracts, and switches `<runtimeRoot>/current.json` to
 * the new release. The previous release stays on disk so `rollbackStarRuntime`
 * can restore it. Any failure leaves the existing pointer untouched.
 */
export async function installStarRuntime(
  options: InstallStarRuntimeOptions,
): Promise<InstallStarRuntimeResult> {
  const io = resolveFs(options.fs);
  const now = options.now ?? (() => new Date());
  const platform = options.platform ?? process.platform;
  const report = (progress: StarRuntimeInstallProgress): void => {
    options.onProgress?.(progress);
  };

  if (!parseSemver(options.version)) {
    return { ok: false, error: "Invalid Star runtime version" };
  }

  const releasesDir = join(options.runtimeRoot, "releases");
  const releaseDir = join(releasesDir, options.version);
  const tmpDir = join(options.runtimeRoot, "tmp");
  const execFileImpl = options.execFileImpl ?? defaultExecFile;

  async function installArchive(update?: { overlay: StarRuntimeOverlayTarget; donorDir: string }) {
    const target = update?.overlay ?? options.target;
    const suffix = randomSuffix();
    const kind = resolveArchiveKind(target);
    const extractDir = join(tmpDir, `star-runtime-${options.version}-${suffix}`);
    const archivePath = `${extractDir}.${kind}`;
    const downloadMessage = `Downloading Star runtime v${options.version}${update ? " incremental update" : ""}…`;
    const downloading = (percent: number | null) => report({
      stage: "downloading", percent, message: downloadMessage, version: options.version,
    });

    try {
      downloading(0);
      await downloadAndVerifyStarRuntime({
        url: target.url,
        serverUrl: options.serverUrl,
        allowSelfSignedCert: options.allowSelfSignedCert,
        expectedSha256: target.sha256,
        expectedSize: target.size,
        destinationPath: archivePath,
        openStreamImpl: options.openStreamImpl,
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.signaturePublicKeyPem && target.signature
          ? { signatureBase64: target.signature, publicKeyPem: options.signaturePublicKeyPem }
          : {}),
        onProgress: ({ percent }) => downloading(percent),
      });
      report({
        stage: "verifying",
        percent: 100,
        message: "Verifying the Star runtime checksum…",
        version: options.version,
      });
      report({
        stage: "extracting",
        percent: null,
        message: update ? "Extracting Star runtime update…" : "Extracting the Star runtime…",
        version: options.version,
      });
      const extractOptions = { platform, kind, execFileImpl };
      await extractArchiveTree(
        archivePath, extractDir, extractOptions, io,
        update ? inspectOverlayArchiveEntries : inspectArchiveEntries,
      );

      if (update) {
        const entries = await io.readdir(extractDir);
        if (!entries.every((name) => STAR_RUNTIME_OVERLAY_COMPONENTS.has(name))) {
          throw new Error("The extracted update contains an unexpected component");
        }
        const { manifest } = await readReleaseMetadata(io, extractDir);
        if (manifest.version !== options.version || manifest.baseKey !== update.overlay.baseKey ||
            manifest.baseComponents?.join(",") !== update.overlay.baseComponents.join(",")) {
          throw new Error("The extracted update does not match the announced version and base");
        }
        report({
          stage: "extracting",
          percent: null,
          message: "Assembling Star runtime from local base…",
          version: options.version,
        });
        for (const component of update.overlay.baseComponents) {
          await cloneBaseComponentTree({
            donorDir: update.donorDir, destDir: extractDir, component, platform, io, execFileImpl,
            useFileAdapters: Boolean(options.fs?.link || options.fs?.copyFile),
          });
        }
      }
      const { manifest } = await readReleaseManifest(io, extractDir);
      if (manifest.version !== options.version ||
          (options.target.nodeVersion && manifest.nodeVersion !== options.target.nodeVersion) ||
          (options.target.openclawVersion && manifest.openclawVersion !== options.target.openclawVersion)) {
        throw new Error("The extracted runtime does not match the announced version");
      }
      if (options.target.openclawVersion) {
        const host = await readOpenClawHost(extractDir, io);
        if (host?.version !== options.target.openclawVersion) {
          throw new Error("The bundled OpenClaw package does not match the announced version");
        }
        const sdk = join(extractDir, "channels", "node_modules", "openclaw");
        if (await isRealDirectory(io, sdk).catch((error) => {
          if (errorCode(error) === "ENOENT") return false;
          throw error;
        })) {
          const pkg = JSON.parse(await io.readFile(join(sdk, "package.json"), "utf8"));
          if (pkg?.name !== "openclaw" || pkg.version !== host.version) {
            throw new Error("The bundled channel SDK does not match OpenClaw");
          }
        }
      }

      report({
        stage: "switching",
        percent: null,
        message: "Switching to the new Star runtime…",
        version: options.version,
      });
      const previous = await readStarRuntimeCurrent(options.runtimeRoot, options.fs);
      const pointer: StarRuntimeCurrentPointer = {
        schemaVersion: 1,
        version: options.version,
        runtimeDir: releaseDir,
        sha256: options.target.sha256,
        installedAt: now().toISOString(),
      };
      if (previous?.runtimeDir === releaseDir) {
        if (previous.previousVersion && previous.previousRuntimeDir) {
          pointer.previousVersion = previous.previousVersion;
          pointer.previousRuntimeDir = previous.previousRuntimeDir;
          if (previous.previousSha256) pointer.previousSha256 = previous.previousSha256;
        }
      } else if (previous) {
        pointer.previousVersion = previous.version;
        pointer.previousRuntimeDir = previous.runtimeDir;
        pointer.previousSha256 = previous.sha256;
      }
      await activateStarRuntimeRelease(io, options.runtimeRoot, extractDir, pointer, suffix);
      return pointer;
    } finally {
      await io.rm(archivePath, { force: true }).catch(() => undefined);
      await io.rm(extractDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  try {
    await io.mkdir(releasesDir, { recursive: true, mode: 0o700 });
    await io.mkdir(tmpDir, { recursive: true, mode: 0o700 });

    let pointer: StarRuntimeCurrentPointer | undefined;
    const overlay = options.target.overlay;
    if (overlay) {
      const previous = await readStarRuntimeCurrent(options.runtimeRoot, options.fs);
      const base = await findMatchingStarRuntimeBase({ previous, overlay, releasesDir, io });
      if (base) {
        try {
          pointer = await installArchive({ overlay, donorDir: base.donorDir });
        } catch {
          // The full archive can repair an unusable overlay or local base.
        }
      }
    }
    const installMode = pointer ? "overlay" : "full";
    pointer ??= await installArchive();

    report({
      stage: "ready",
      percent: 100,
      message: `Star runtime v${options.version} is ready.`,
      version: options.version,
    });
    return { ok: true, pointer, installMode };
  } catch (error) {
    report({
      stage: "error",
      percent: null,
      message: errorMessage(error),
      version: options.version,
    });
    return { ok: false, error: errorMessage(error) };
  }
}

async function activateStarRuntimeRelease(
  io: StarInstallerFs,
  runtimeRoot: string,
  extractDir: string,
  pointer: StarRuntimeCurrentPointer,
  suffix: string,
): Promise<void> {
  const releaseDir = pointer.runtimeDir;
  const backupDir = `${releaseDir}.bak-${suffix}`;
  let movedExisting = false;
  try {
    await io.rename(releaseDir, backupDir);
    movedExisting = true;
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
  try {
    await io.rename(extractDir, releaseDir);
    try {
      await writeCurrentPointer(io, runtimeRoot, pointer);
    } catch (error) {
      await io.rename(releaseDir, extractDir);
      throw error;
    }
  } catch (error) {
    if (movedExisting) await io.rename(backupDir, releaseDir);
    throw error;
  }
  if (movedExisting) await io.rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
}

async function releaseDirIsValid(
  io: StarInstallerFs,
  releaseDir: string,
): Promise<boolean> {
  try {
    if (!(await isRealDirectory(io, releaseDir))) return false;
    await readReleaseManifest(io, releaseDir);
    return true;
  } catch {
    return false;
  }
}

async function assertBundledPluginManifestsSafe(io: StarInstallerFs, releaseDir: string): Promise<void> {
  async function pluginEntry(path: string) {
    const stats = await io.lstat(path).catch((error: unknown) => {
      if (errorCode(error) === "ENOENT") return null;
      throw error;
    });
    if (stats?.isSymbolicLink()) throw new Error("The previous Star runtime has a symlink in its plugin paths.");
    return stats;
  }

  async function inspectPackage(path: string) {
    if (!(await pluginEntry(path))?.isDirectory()) return;
    const manifest = await pluginEntry(join(path, "openclaw.plugin.json"));
    if (manifest?.isFile() && (manifest.nlink ?? 1) > 1) {
      throw new Error("The previous Star runtime has a hard-linked OpenClaw plugin manifest and cannot be restored.");
    }
  }

  async function inspectPackageRoot(segments: readonly string[]) {
    let current = releaseDir;
    for (const segment of segments) {
      current = join(current, segment);
      if (!(await pluginEntry(current))?.isDirectory()) return;
    }
    // Check only direct packages and scoped packages, without walking dependencies.
    for (const name of await io.readdir(current)) {
      const path = join(current, name);
      if (!name.startsWith("@")) {
        await inspectPackage(path);
      } else if ((await pluginEntry(path))?.isDirectory()) {
        for (const member of await io.readdir(path)) await inspectPackage(join(path, member));
      }
    }
  }

  await inspectPackageRoot(["channels", "node_modules"]);
  await inspectPackageRoot(["openclaw", "extensions"]);
  await inspectPackageRoot(["openclaw", "node_modules", "openclaw", "extensions"]);
}

async function assertStarRuntimeRollbackSafe(
  io: StarInstallerFs, dataDir: string, currentDir: string, previousDir: string,
): Promise<void> {
  await assertBundledPluginManifestsSafe(io, previousDir);
  await assertOpenClawRollbackSafe(dataDir, currentDir, previousDir, io);
}

interface StarRollbackOptions {
  dataDir?: string;
  fs?: Partial<StarInstallerFs>;
  now?: () => Date;
}

/** Only offer a rollback if the previous runtime can open the managed stores and load its channel plugins. */
export async function canRollbackStarRuntime(
  runtimeRoot: string,
  { dataDir = join(dirname(runtimeRoot), "star-data"), fs: ioOverride }: StarRollbackOptions = {},
): Promise<boolean> {
  const io = resolveFs(ioOverride);
  const current = await readStarRuntimeCurrent(runtimeRoot, ioOverride);
  if (!current?.previousVersion || !current.previousRuntimeDir || !(await releaseDirIsValid(io, current.previousRuntimeDir))) return false;
  try {
    await assertStarRuntimeRollbackSafe(io, dataDir, current.runtimeDir, current.previousRuntimeDir);
    return true;
  } catch {
    return false;
  }
}

/**
 * Swaps `current.json` back to the recorded previous release. The rolled-back
 * release becomes the new "previous" entry, so a rollback is reversible.
 */
export async function rollbackStarRuntime(
  runtimeRoot: string,
  { dataDir = join(dirname(runtimeRoot), "star-data"), fs: ioOverride, now = () => new Date() }: StarRollbackOptions = {},
): Promise<InstallStarRuntimeResult> {
  const io = resolveFs(ioOverride);
  const current = await readStarRuntimeCurrent(runtimeRoot, ioOverride);
  if (!current) return { ok: false, error: "No installed Star runtime was found." };
  const previousVersion = current.previousVersion;
  const previousDir = current.previousRuntimeDir;
  if (!previousVersion || !previousDir) {
    return { ok: false, error: "There is no previous Star runtime to roll back to." };
  }
  if (!(await releaseDirIsValid(io, previousDir))) {
    return {
      ok: false,
      error: "The previous Star runtime is incomplete and cannot be restored.",
    };
  }

  const pointer: StarRuntimeCurrentPointer = {
    schemaVersion: 1,
    version: previousVersion,
    runtimeDir: previousDir,
    sha256: current.previousSha256 ?? current.sha256,
    installedAt: now().toISOString(),
    previousVersion: current.version,
    previousRuntimeDir: current.runtimeDir,
    previousSha256: current.sha256,
  };
  try {
    await assertStarRuntimeRollbackSafe(io, dataDir, current.runtimeDir, previousDir);
    await writeCurrentPointer(io, runtimeRoot, pointer);
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
  return { ok: true, pointer };
}
