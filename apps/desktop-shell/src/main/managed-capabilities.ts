import { randomBytes } from "node:crypto";
import {
  lstat as nodeLstat,
  mkdir as nodeMkdir,
  readFile as nodeReadFile,
  rename as nodeRename,
  unlink as nodeUnlink,
  writeFile as nodeWriteFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type {
  ManagedAiModelDescriptor,
  ManagedAiQuotaSummary,
  ManagedCapabilitiesServerConfig,
  ManagedCapabilitiesSnapshot,
  ManagedImageModelDescriptor,
  StarCapabilitiesConfig,
  StarCapabilityMode,
  StarVoiceAvailability,
} from "../shared/types";
import { coerceStarCapabilities, defaultStarCapabilities } from "./config";
import { DEFAULT_IMAGE_TIMEOUT_MS, type LocalAiProxyUpstreamConfig } from "./local-ai-proxy";

const CACHE_FILE_NAME = "managed-capabilities-cache.json";
const BACKUP_FILE_NAME = "managed-capabilities-backup.json";
const MANAGED_PROVIDER_ID = "bayclaw-managed";
const MANAGED_MODEL_PREFIX = `${MANAGED_PROVIDER_ID}/`;
const MANAGED_SEARCH_PLUGIN_ID = "helixhelm-managed-search";
const MANAGED_IMAGE_PLUGIN_ID = "helixhelm-managed-image";
const CONTROL_CHARACTERS = /\p{Cc}/u;

/** Default native context window (1M) applied when a managed model omits one. */
export const DEFAULT_STAR_CONTEXT_WINDOW = 1_000_000;
/**
 * Default effective runtime/compaction cap (500k) written to OpenClaw's
 * per-model `contextTokens` so proactive compaction triggers within 500k while
 * preserving the 1M `contextWindow` metadata.
 */
export const DEFAULT_STAR_COMPACTION_TOKENS = 500_000;
/** Highest OpenClaw thinking level seeded when `agents.defaults.thinkingDefault` is unset. */
export const DEFAULT_STAR_THINKING_LEVEL = "ultra";

/* -------------------------------------------------------------------------- */
/* Injected adapters                                                          */
/* -------------------------------------------------------------------------- */

export interface ManagedCapabilitiesStat {
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

export interface ManagedCapabilitiesFs {
  readFile(path: string, encoding: "utf8"): Promise<string>;
  writeFile(path: string, data: string, options: { mode?: number }): Promise<void>;
  mkdir(
    path: string,
    options: { recursive: boolean; mode?: number },
  ): Promise<unknown>;
  rename(oldPath: string, newPath: string): Promise<void>;
  unlink(path: string): Promise<void>;
  lstat(path: string): Promise<ManagedCapabilitiesStat>;
}

const defaultFs: ManagedCapabilitiesFs = {
  readFile: (path, encoding) => nodeReadFile(path, encoding),
  writeFile: (path, data, options) => nodeWriteFile(path, data, options),
  mkdir: (path, options) => nodeMkdir(path, options),
  rename: (oldPath, newPath) => nodeRename(oldPath, newPath),
  unlink: (path) => nodeUnlink(path),
  lstat: (path) => nodeLstat(path),
};

function resolveFs(
  override?: Partial<ManagedCapabilitiesFs>,
): ManagedCapabilitiesFs {
  return { ...defaultFs, ...override };
}

export interface ManagedCapabilitiesHttpRequestOptions {
  method: "GET" | "POST" | "DELETE";
  headers?: Record<string, string>;
  body?: string;
  allowSelfSignedCert: boolean;
  expectedHost: string;
  timeoutMs?: number;
}

export interface ManagedCapabilitiesHttpResponse {
  status: number;
  body: string;
}

/** Structurally matches `ElectronNetTransport["requestJson"]`. */
export type ManagedCapabilitiesRequestJson = (
  targetUrl: string,
  options: ManagedCapabilitiesHttpRequestOptions,
) => Promise<ManagedCapabilitiesHttpResponse>;

/* -------------------------------------------------------------------------- */
/* Shared helpers                                                             */
/* -------------------------------------------------------------------------- */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException)?.code ?? "";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function expectedHostFor(serverUrl: string): string {
  try {
    return new URL(serverUrl).host;
  } catch {
    return "";
  }
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function sanitizePath(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (
    !trimmed ||
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    CONTROL_CHARACTERS.test(trimmed) ||
    trimmed.includes("?") ||
    trimmed.includes("#")
  ) {
    return fallback;
  }
  if (trimmed.split("/").includes("..")) return fallback;
  return trimmed;
}

function nonNegativeInt(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback;
}

async function safeLstat(
  io: ManagedCapabilitiesFs,
  target: string,
): Promise<ManagedCapabilitiesStat | null> {
  try {
    return await io.lstat(target);
  } catch {
    return null;
  }
}

async function assertNotSymlink(
  io: ManagedCapabilitiesFs,
  target: string,
): Promise<void> {
  const stats = await safeLstat(io, target);
  if (stats?.isSymbolicLink()) {
    throw new Error(`Refusing to read or write through symlink: ${target}`);
  }
}

async function writeJsonAtomically(
  io: ManagedCapabilitiesFs,
  targetPath: string,
  payload: unknown,
): Promise<void> {
  await assertNotSymlink(io, targetPath);
  await io.mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });
  const suffix = randomBytes(4).toString("hex");
  const tempPath = `${targetPath}.${process.pid}.${Date.now()}.${suffix}.tmp`;
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  await io.writeFile(tempPath, serialized, { mode: 0o600 });
  try {
    await io.rename(tempPath, targetPath);
  } catch (error) {
    // Windows refuses to rename over an existing file.
    try {
      await io.unlink(targetPath);
      await io.rename(tempPath, targetPath);
    } catch {
      await io.unlink(tempPath).catch(() => undefined);
      throw error;
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Server config parsing & fetching                                           */
/* -------------------------------------------------------------------------- */

function parseModelDescriptor(raw: unknown): ManagedAiModelDescriptor | null {
  if (!isPlainObject(raw)) return null;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!id || CONTROL_CHARACTERS.test(id)) return null;
  const name =
    typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : id;
  const model: ManagedAiModelDescriptor = { id, name };
  if (typeof raw.api === "string" && raw.api.trim()) {
    model.api = raw.api.trim();
  }
  if (
    typeof raw.contextWindow === "number" &&
    Number.isFinite(raw.contextWindow) &&
    raw.contextWindow > 0
  ) {
    model.contextWindow = Math.floor(raw.contextWindow);
  }
  if (
    typeof raw.contextTokens === "number" &&
    Number.isFinite(raw.contextTokens) &&
    raw.contextTokens > 0
  ) {
    const parsedTokens = Math.floor(raw.contextTokens);
    model.contextTokens =
      typeof model.contextWindow === "number"
        ? Math.min(parsedTokens, model.contextWindow)
        : parsedTokens;
  }
  if (typeof raw.reasoning === "boolean") {
    model.reasoning = raw.reasoning;
  }
  if (Array.isArray(raw.input)) {
    const inputs = raw.input
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter(Boolean);
    if (inputs.length > 0) model.input = inputs;
  }
  return model;
}

function parseQuotaSummary(raw: unknown): ManagedAiQuotaSummary {
  const record = isPlainObject(raw) ? raw : {};
  const dailyImageLimit = nonNegativeInt(record.dailyImageLimit, -1);
  const usedImagesToday = nonNegativeInt(record.usedImagesToday, -1);
  return {
    dailyTokenLimit: nonNegativeInt(record.dailyTokenLimit, 0),
    usedTokensToday: nonNegativeInt(record.usedTokensToday, 0),
    dailySearchLimit: nonNegativeInt(record.dailySearchLimit, 0),
    usedSearchesToday: nonNegativeInt(record.usedSearchesToday, 0),
    ...(dailyImageLimit >= 0 ? { dailyImageLimit } : {}),
    ...(usedImagesToday >= 0 ? { usedImagesToday } : {}),
  };
}

function parseUsageMetering(raw: unknown): ManagedCapabilitiesServerConfig["usageMetering"] {
  if (!isPlainObject(raw)) return undefined;
  const { enabled, idempotency, retryWindowSeconds } = raw;
  if (
    typeof enabled !== "boolean" ||
    typeof idempotency !== "boolean" ||
    typeof retryWindowSeconds !== "number" ||
    !Number.isSafeInteger(retryWindowSeconds) ||
    retryWindowSeconds <= 0
  ) {
    return undefined;
  }
  return { enabled, idempotency, retryWindowSeconds };
}

function parseImageConfig(raw: unknown): ManagedCapabilitiesServerConfig["imageGen"] {
  const config = isPlainObject(raw) ? raw : {};
  const defaults = isPlainObject(config.defaults) ? config.defaults : {};
  const models: ManagedImageModelDescriptor[] = [];
  if (Array.isArray(config.models)) {
    for (const item of config.models) {
      if (!isPlainObject(item)) continue;
      const id = typeof item.id === "string" ? item.id.trim() : "";
      if (!id || CONTROL_CHARACTERS.test(id)) continue;
      const model: ManagedImageModelDescriptor = {
        id,
        name: (typeof item.name === "string" && item.name.trim()) || id,
      };
      for (const key of ["default", "supportsEdit"] as const) {
        if (typeof item[key] === "boolean") model[key] = item[key];
      }
      for (const key of ["sizes", "qualities", "outputFormats"] as const) {
        if (Array.isArray(item[key])) {
          model[key] = item[key]
            .filter((value): value is string => typeof value === "string")
            .map((value) => value.trim())
            .filter(Boolean);
        }
      }
      const maxCount = nonNegativeInt(item.maxCount);
      if (maxCount > 0) model.maxCount = maxCount;
      models.push(model);
    }
  }
  const fallbackModel = typeof config.fallbackModel === "string" ? config.fallbackModel.trim() : "";
  return {
    enabled: config.enabled === true,
    defaultModel: typeof config.defaultModel === "string" ? config.defaultModel.trim() : "",
    models,
    defaults: {
      size: (typeof defaults.size === "string" && defaults.size.trim()) || "1024x1024",
      quality: (typeof defaults.quality === "string" && defaults.quality.trim()) || "medium",
      outputFormat: (typeof defaults.outputFormat === "string" && defaults.outputFormat.trim()) || "png",
    },
    fallbackConfigured: config.fallbackConfigured === true,
    ...(fallbackModel ? { fallbackModel } : {}),
    dailyLimit: nonNegativeInt(config.dailyLimit),
    usedToday: nonNegativeInt(config.usedToday),
  };
}

function parseAsrConfig(raw: unknown): ManagedCapabilitiesServerConfig["asr"] {
  if (!isPlainObject(raw) || typeof raw.enabled !== "boolean") {
    return { enabled: false };
  }
  // Keep the missing-ASR default distinguishable when re-reading cached config.
  const maxSessionSeconds = nonNegativeInt(raw.maxSessionSeconds, -1);
  if (maxSessionSeconds < 0) return { enabled: false };
  return {
    enabled: raw.enabled,
    maxSessionSeconds,
    dailySeconds: nonNegativeInt(raw.dailySeconds),
    usedSecondsToday: nonNegativeInt(raw.usedSecondsToday),
  };
}

export function getStarVoiceAvailability(
  snapshot: ManagedCapabilitiesSnapshot,
  hasPat: boolean,
  isOffline: boolean,
): StarVoiceAvailability {
  if (!hasPat) return { enabled: false, reason: "signed_out" };
  if (isOffline || snapshot.status === "offline") {
    return { enabled: false, reason: "offline" };
  }
  const server = snapshot.server;
  if (!server || server.asr.maxSessionSeconds === undefined) {
    return { enabled: false, reason: "asr_not_configured" };
  }
  if (server.asr.enabled) {
    return { enabled: true, maxSessionSeconds: server.asr.maxSessionSeconds };
  }
  if (!server.enabled) return { enabled: false, reason: "ai_gateway_disabled" };
  if (!server.userEnabled) return { enabled: false, reason: "policy_disabled" };
  return { enabled: false, reason: "asr_not_configured" };
}

/** Validates and normalizes the JSON returned by `GET /api/desktop/managed-config`. */
export function parseManagedCapabilitiesServerConfig(
  raw: unknown,
): ManagedCapabilitiesServerConfig | null {
  if (!isPlainObject(raw)) return null;
  const enabled = raw.enabled === true;
  const userEnabled = raw.userEnabled !== false;
  const policyRevision =
    typeof raw.policyRevision === "string" ? raw.policyRevision.trim() : "";
  const usageMetering = parseUsageMetering(raw.usageMetering);

  const rawEndpoints = isPlainObject(raw.endpoints) ? raw.endpoints : {};
  const rawLlm = isPlainObject(raw.llm) ? raw.llm : {};
  const rawEmbedding = isPlainObject(raw.embedding) ? raw.embedding : {};
  const rawWebSearch = isPlainObject(raw.webSearch) ? raw.webSearch : {};

  const models: ManagedAiModelDescriptor[] = [];
  if (Array.isArray(rawLlm.models)) {
    for (const item of rawLlm.models) {
      const parsed = parseModelDescriptor(item);
      if (parsed) models.push(parsed);
    }
  }

  return {
    schemaVersion: 1,
    enabled,
    userEnabled,
    policyRevision,
    ...(usageMetering ? { usageMetering } : {}),
    endpoints: {
      llmBasePath: sanitizePath(rawEndpoints.llmBasePath, "/api/ai/v1"),
      embeddingBasePath: sanitizePath(
        rawEndpoints.embeddingBasePath,
        "/api/ai/v1",
      ),
      searchPath: sanitizePath(rawEndpoints.searchPath, "/api/ai/search"),
      imageBasePath: sanitizePath(rawEndpoints.imageBasePath, "/api/ai/v1"),
      usagePath: sanitizePath(rawEndpoints.usagePath, "/api/ai/usage/me"),
    },
    llm: {
      enabled: rawLlm.enabled === true,
      defaultModel:
        typeof rawLlm.defaultModel === "string"
          ? rawLlm.defaultModel.trim()
          : "",
      models,
    },
    embedding: {
      enabled: rawEmbedding.enabled === true,
      model:
        typeof rawEmbedding.model === "string" ? rawEmbedding.model.trim() : "",
      dimensions: nonNegativeInt(rawEmbedding.dimensions, 0),
    },
    webSearch: {
      enabled: rawWebSearch.enabled === true,
      provider:
        typeof rawWebSearch.provider === "string"
          ? rawWebSearch.provider.trim()
          : "",
      ...(typeof rawWebSearch.upstream === "string"
        ? { upstream: rawWebSearch.upstream.trim() }
        : {}),
      ...(typeof rawWebSearch.fallbackConfigured === "boolean"
        ? { fallbackConfigured: rawWebSearch.fallbackConfigured }
        : {}),
    },
    imageGen: parseImageConfig(raw.imageGen),
    asr: parseAsrConfig(raw.asr),
    quota: parseQuotaSummary(raw.quota),
  };
}

export interface FetchManagedCapabilitiesConfigOptions {
  serverUrl: string;
  pat: string;
  allowSelfSignedCert: boolean;
  expectedHost?: string;
  timeoutMs?: number;
  requestJson: ManagedCapabilitiesRequestJson;
}

export type FetchManagedCapabilitiesConfigResult =
  | { kind: "ok"; config: ManagedCapabilitiesServerConfig }
  | { kind: "unauthorized" }
  | { kind: "error"; error: string };

/** Fetches `GET ${serverUrl}/api/desktop/managed-config` with Bearer PAT auth. */
export async function fetchManagedCapabilitiesConfig(
  options: FetchManagedCapabilitiesConfigOptions,
): Promise<FetchManagedCapabilitiesConfigResult> {
  const base = options.serverUrl.trim().replace(/\/+$/, "");
  if (!base) {
    return { kind: "error", error: "Server URL is not configured." };
  }
  const token = options.pat.trim();
  if (!token) {
    return { kind: "unauthorized" };
  }

  const targetUrl = `${base}/api/desktop/managed-config`;
  let response: ManagedCapabilitiesHttpResponse;
  try {
    response = await options.requestJson(targetUrl, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
      },
      allowSelfSignedCert: options.allowSelfSignedCert,
      expectedHost: options.expectedHost?.trim() || expectedHostFor(base),
      ...(options.timeoutMs !== undefined
        ? { timeoutMs: options.timeoutMs }
        : {}),
    });
  } catch (error) {
    return { kind: "error", error: errorMessage(error) };
  }

  if (response.status === 401) {
    return { kind: "unauthorized" };
  }
  if (response.status < 200 || response.status >= 300) {
    return {
      kind: "error",
      error: `Managed config request failed with HTTP ${response.status}.`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(response.body);
  } catch {
    return { kind: "error", error: "Managed config response is not valid JSON." };
  }

  const config = parseManagedCapabilitiesServerConfig(parsed);
  if (!config) {
    return { kind: "error", error: "Managed config payload is invalid." };
  }
  return { kind: "ok", config };
}

/* -------------------------------------------------------------------------- */
/* Non-secret offline cache                                                   */
/* -------------------------------------------------------------------------- */

export interface ManagedCapabilitiesCacheRecord {
  schemaVersion: 1;
  serverUrl: string;
  lastSyncedAt: string;
  server: ManagedCapabilitiesServerConfig;
}

export function managedCapabilitiesCachePath(userDataDir: string): string {
  return join(userDataDir, CACHE_FILE_NAME);
}

export async function readManagedCapabilitiesCache(
  userDataDir: string,
  expectedServerUrl: string,
  fs?: Partial<ManagedCapabilitiesFs>,
): Promise<ManagedCapabilitiesCacheRecord | null> {
  const io = resolveFs(fs);
  const path = managedCapabilitiesCachePath(userDataDir);
  try {
    await assertNotSymlink(io, path);
    const raw = await io.readFile(path, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) return null;
    const serverUrl =
      typeof parsed.serverUrl === "string" ? parsed.serverUrl.trim() : "";
    if (!serverUrl || serverUrl !== expectedServerUrl.trim().replace(/\/+$/, "")) {
      return null;
    }
    const lastSyncedAt =
      typeof parsed.lastSyncedAt === "string" ? parsed.lastSyncedAt.trim() : "";
    const server = parseManagedCapabilitiesServerConfig(parsed.server);
    if (!server || !lastSyncedAt) return null;
    return {
      schemaVersion: 1,
      serverUrl,
      lastSyncedAt,
      server,
    };
  } catch {
    return null;
  }
}

/**
 * Persists only non-secret server capability metadata so offline restarts can
 * render cached state. Never writes PATs or `localAiToken`.
 */
export async function writeManagedCapabilitiesCache(
  userDataDir: string,
  record: ManagedCapabilitiesCacheRecord,
  fs?: Partial<ManagedCapabilitiesFs>,
): Promise<void> {
  const io = resolveFs(fs);
  const path = managedCapabilitiesCachePath(userDataDir);
  await writeJsonAtomically(io, path, {
    schemaVersion: 1,
    serverUrl: record.serverUrl.trim().replace(/\/+$/, ""),
    lastSyncedAt: record.lastSyncedAt,
    server: record.server,
  });
}

/* -------------------------------------------------------------------------- */
/* Non-destructive layered merge of openclaw.json                             */
/* -------------------------------------------------------------------------- */

export interface EmbeddingSignature {
  provider: string;
  model: string;
  dimensions: number | null;
}

export interface ManagedCapabilitiesBackup {
  schemaVersion: 1;
  hasPreviousDefaultModel: boolean;
  previousDefaultModel: unknown;
  hasPreviousMemorySearch: boolean;
  previousMemorySearch: Record<string, unknown> | null;
  hasPreviousWebSearch: boolean;
  previousWebSearch: Record<string, unknown> | null;
  hasPreviousImageModel: boolean;
  previousImageModel: unknown;
  lastEffectiveEmbedding: EmbeddingSignature | null;
}

export function openClawConfigPath(starDataDir: string): string {
  return join(starDataDir, "openclaw", "openclaw.json");
}

async function supportsPluginUsageMetering(
  io: ManagedCapabilitiesFs,
  plugins: Record<string, unknown>,
  pluginId: string,
  capability: "webSearch" | "imageGen",
): Promise<boolean> {
  const paths = isPlainObject(plugins.load) ? plugins.load.paths : undefined;
  if (!Array.isArray(paths)) return false;
  const candidates = new Set(paths.filter((path): path is string =>
    typeof path === "string" && basename(path) === pluginId,
  ));
  const [pluginDir] = candidates;
  if (candidates.size !== 1 || !pluginDir || !isAbsolute(pluginDir)) return false;

  // The runtime launcher updates these paths on startup. Check the active release
  // as well, since a restart after rollback can still have the old paths in config.
  const releaseDir = dirname(dirname(dirname(pluginDir)));
  const releasesDir = dirname(releaseDir);
  if (
    basename(releasesDir) !== "releases" ||
    resolve(pluginDir) !== join(releaseDir, "application", "native-plugins", pluginId)
  ) return false;

  try {
    const current: unknown = JSON.parse(await io.readFile(join(dirname(releasesDir), "current.json"), "utf8"));
    if (
      !isPlainObject(current) ||
      current.schemaVersion !== 1 ||
      typeof current.runtimeDir !== "string" ||
      !isAbsolute(current.runtimeDir) ||
      resolve(current.runtimeDir) !== releaseDir
    ) return false;

    const manifestPath = join(pluginDir, "openclaw.plugin.json");
    const stats = await io.lstat(manifestPath);
    if (!stats.isFile() || stats.isSymbolicLink()) return false;
    const manifest: unknown = JSON.parse(await io.readFile(manifestPath, "utf8"));
    if (
      !isPlainObject(manifest) ||
      manifest.id !== pluginId ||
      !isPlainObject(manifest.configSchema) ||
      !isPlainObject(manifest.configSchema.properties)
    ) return false;

    const config = manifest.configSchema.properties[capability];
    if (!isPlainObject(config) || !isPlainObject(config.properties)) return false;
    const metering = config.properties.usageMetering;
    return isPlainObject(metering) && metering.type === "boolean";
  } catch {
    return false;
  }
}

export function managedCapabilitiesBackupPath(starDataDir: string): string {
  return join(starDataDir, "private", BACKUP_FILE_NAME);
}

function emptyBackup(): ManagedCapabilitiesBackup {
  return {
    schemaVersion: 1,
    hasPreviousDefaultModel: false,
    previousDefaultModel: null,
    hasPreviousMemorySearch: false,
    previousMemorySearch: null,
    hasPreviousWebSearch: false,
    previousWebSearch: null,
    hasPreviousImageModel: false,
    previousImageModel: null,
    lastEffectiveEmbedding: null,
  };
}

function parseEmbeddingSignature(raw: unknown): EmbeddingSignature | null {
  if (!isPlainObject(raw)) return null;
  const provider = typeof raw.provider === "string" ? raw.provider.trim() : "";
  const model = typeof raw.model === "string" ? raw.model.trim() : "";
  const dimensions =
    typeof raw.dimensions === "number" &&
    Number.isFinite(raw.dimensions) &&
    raw.dimensions > 0
      ? Math.floor(raw.dimensions)
      : null;
  if (!provider && !model) return null;
  return { provider, model, dimensions };
}

function embeddingSignatureFromMemorySearch(
  memorySearch: unknown,
): EmbeddingSignature | null {
  if (!isPlainObject(memorySearch)) return null;
  const provider =
    typeof memorySearch.provider === "string" ? memorySearch.provider.trim() : "";
  const model =
    typeof memorySearch.model === "string" ? memorySearch.model.trim() : "";
  if (!provider && !model) return null;
  return { provider, model, dimensions: null };
}

function sameEmbeddingSignature(
  a: EmbeddingSignature | null,
  b: EmbeddingSignature | null,
): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return (
    a.provider === b.provider &&
    a.model === b.model &&
    a.dimensions === b.dimensions
  );
}

function formatEmbeddingLabel(sig: EmbeddingSignature | null): string {
  if (!sig || (!sig.provider && !sig.model)) {
    return "个人配置（未指定）";
  }
  const base =
    sig.provider && sig.model
      ? `${sig.provider}/${sig.model}`
      : sig.model || sig.provider;
  return sig.dimensions ? `${base} (${sig.dimensions}d)` : base;
}

function buildEmbeddingReindexNotice(
  previous: EmbeddingSignature,
  next: EmbeddingSignature | null,
): string {
  return `已切换记忆向量模型（原 ${formatEmbeddingLabel(previous)} → 新 ${formatEmbeddingLabel(next)}），向量维度可能变化，请在星舵维护中执行重建记忆索引以确保检索准确。`;
}

async function readBackup(
  io: ManagedCapabilitiesFs,
  backupPath: string,
): Promise<{ exists: boolean; backup: ManagedCapabilitiesBackup }> {
  await assertNotSymlink(io, backupPath);
  let raw: string;
  try {
    raw = await io.readFile(backupPath, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return { exists: false, backup: emptyBackup() };
    }
    throw error;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      return { exists: true, backup: emptyBackup() };
    }
    return {
      exists: true,
      backup: {
        schemaVersion: 1,
        hasPreviousDefaultModel: parsed.hasPreviousDefaultModel === true,
        previousDefaultModel:
          parsed.previousDefaultModel !== undefined
            ? parsed.previousDefaultModel
            : null,
        hasPreviousMemorySearch: parsed.hasPreviousMemorySearch === true,
        previousMemorySearch: isPlainObject(parsed.previousMemorySearch)
          ? cloneJson(parsed.previousMemorySearch)
          : null,
        hasPreviousWebSearch: parsed.hasPreviousWebSearch === true,
        previousWebSearch: isPlainObject(parsed.previousWebSearch)
          ? cloneJson(parsed.previousWebSearch)
          : null,
        hasPreviousImageModel: parsed.hasPreviousImageModel === true && parsed.previousImageModel !== undefined,
        previousImageModel: parsed.previousImageModel ?? null,
        lastEffectiveEmbedding: parseEmbeddingSignature(
          parsed.lastEffectiveEmbedding,
        ),
      },
    };
  } catch {
    return { exists: true, backup: emptyBackup() };
  }
}

function ensurePlainChild(
  parent: Record<string, unknown>,
  key: string,
): Record<string, unknown> {
  const existing = parent[key];
  if (isPlainObject(existing)) return existing;
  const created: Record<string, unknown> = {};
  parent[key] = created;
  return created;
}

function isManagedModelRef(value: unknown): boolean {
  return typeof value === "string" && value.startsWith(MANAGED_MODEL_PREFIX);
}

export interface ApplyManagedCapabilitiesOptions {
  starDataDir: string;
  modes: StarCapabilitiesConfig;
  server: ManagedCapabilitiesServerConfig | null;
  aiProxyPort: number | null;
  localAiToken: string | null;
  signedIn: boolean;
  fs?: Partial<ManagedCapabilitiesFs>;
}

export interface ApplyManagedCapabilitiesResult {
  changed: boolean;
  embeddingChanged: boolean;
  embeddingReindexNotice: string | null;
}

/**
 * Applies managed AI capabilities onto `${starDataDir}/openclaw/openclaw.json`
 * non-destructively while maintaining `${starDataDir}/private/managed-capabilities-backup.json`
 * so switching back to BYOK restores the user's prior pointers intact.
 */
export async function applyManagedCapabilitiesToOpenClawConfig(
  options: ApplyManagedCapabilitiesOptions,
): Promise<ApplyManagedCapabilitiesResult> {
  const io = resolveFs(options.fs);
  const configPath = openClawConfigPath(options.starDataDir);
  const backupPath = managedCapabilitiesBackupPath(options.starDataDir);

  await assertNotSymlink(io, configPath);

  let configExisted = false;
  let originalConfig: Record<string, unknown> = {};
  try {
    const raw = await io.readFile(configPath, "utf8");
    configExisted = true;
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      throw new Error("openclaw.json root must be a JSON object.");
    }
    originalConfig = parsed;
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      throw error;
    }
  }

  const { exists: backupExisted, backup: originalBackup } = await readBackup(
    io,
    backupPath,
  );

  const nextConfig = cloneJson(originalConfig);
  const nextBackup = cloneJson(originalBackup);

  const hasLiveProxy =
    typeof options.aiProxyPort === "number" &&
    options.aiProxyPort > 0 &&
    typeof options.localAiToken === "string" &&
    options.localAiToken.trim().length > 0;
  const serverActive =
    options.signedIn &&
    options.server !== null &&
    options.server.enabled === true &&
    options.server.userEnabled === true &&
    hasLiveProxy;
  const usageMetering = options.server?.usageMetering;
  const advertisesIdempotency = usageMetering?.enabled === true && usageMetering.idempotency === true;

  // 1. models.providers["bayclaw-managed"]
  // OpenClaw resolves both chat models and `memory.search.provider = "bayclaw-managed"`
  // through `models.providers["bayclaw-managed"]`, so keep the provider whenever
  // either managed LLM or managed Embedding is active on the server.
  if (
    serverActive &&
    options.server &&
    (options.server.llm.enabled || options.server.embedding.enabled)
  ) {
    const modelsSection = ensurePlainChild(nextConfig, "models");
    const providers = ensurePlainChild(modelsSection, "providers");
    const providerModels = options.server.llm.enabled
      ? options.server.llm.models.map((model) => {
          const contextWindow =
            typeof model.contextWindow === "number"
              ? model.contextWindow
              : DEFAULT_STAR_CONTEXT_WINDOW;
          const contextTokens =
            typeof model.contextTokens === "number"
              ? Math.min(model.contextTokens, contextWindow)
              : contextWindow > DEFAULT_STAR_COMPACTION_TOKENS
                ? DEFAULT_STAR_COMPACTION_TOKENS
                : undefined;
          return {
            id: model.id,
            name: model.name,
            ...(model.api ? { api: model.api } : {}),
            contextWindow,
            ...(contextTokens !== undefined ? { contextTokens } : {}),
            ...(typeof model.reasoning === "boolean"
              ? { reasoning: model.reasoning }
              : {}),
            ...(Array.isArray(model.input) ? { input: [...model.input] } : {}),
            compat: { sendSessionAffinityHeaders: true },
          };
        })
      : [];
    providers[MANAGED_PROVIDER_ID] = {
      api: "openai-completions",
      baseUrl: `http://127.0.0.1:${options.aiProxyPort}/v1`,
      apiKey: options.localAiToken,
      models: providerModels,
    };
  } else if (
    isPlainObject(nextConfig.models) &&
    isPlainObject(nextConfig.models.providers) &&
    MANAGED_PROVIDER_ID in nextConfig.models.providers
  ) {
    delete nextConfig.models.providers[MANAGED_PROVIDER_ID];
  }

  // 2. LLM default model pointer (modes.llm)
  if (
    options.modes.llm === "managed" &&
    serverActive &&
    options.server &&
    options.server.llm.enabled &&
    options.server.llm.defaultModel
  ) {
    const agents = ensurePlainChild(nextConfig, "agents");
    const defaults = ensurePlainChild(agents, "defaults");
    const currentModel = defaults.model;
    if (!isManagedModelRef(currentModel)) {
      if (currentModel !== undefined) {
        nextBackup.hasPreviousDefaultModel = true;
        nextBackup.previousDefaultModel = cloneJson(currentModel);
      } else if (!nextBackup.hasPreviousDefaultModel) {
        nextBackup.previousDefaultModel = null;
      }
    }
    defaults.model = `${MANAGED_MODEL_PREFIX}${options.server.llm.defaultModel}`;
  } else if (options.modes.llm === "byok") {
    if (
      isPlainObject(nextConfig.agents) &&
      isPlainObject(nextConfig.agents.defaults) &&
      isManagedModelRef(nextConfig.agents.defaults.model)
    ) {
      if (
        nextBackup.hasPreviousDefaultModel &&
        nextBackup.previousDefaultModel !== undefined &&
        nextBackup.previousDefaultModel !== null
      ) {
        nextConfig.agents.defaults.model = cloneJson(
          nextBackup.previousDefaultModel,
        );
      } else {
        delete nextConfig.agents.defaults.model;
      }
    }
  }

  // 2b. Default thinking level — seed the highest level when unset, without
  // overriding an explicit user choice or creating a stray file before Star
  // is initialized.
  if (configExisted || serverActive) {
    const agents = ensurePlainChild(nextConfig, "agents");
    const defaults = ensurePlainChild(agents, "defaults");
    if (
      typeof defaults.thinkingDefault !== "string" ||
      !defaults.thinkingDefault.trim()
    ) {
      defaults.thinkingDefault = DEFAULT_STAR_THINKING_LEVEL;
    }
  }

  // 3. Embedding vector model (modes.embedding) + dimension change notice
  const existingMemorySearch =
    isPlainObject(nextConfig.memory) && isPlainObject(nextConfig.memory.search)
      ? nextConfig.memory.search
      : null;

  const previousEffectiveEmbedding =
    nextBackup.lastEffectiveEmbedding ??
    embeddingSignatureFromMemorySearch(existingMemorySearch);

  let embeddingChanged = false;
  let embeddingReindexNotice: string | null = null;

  if (
    options.modes.embedding === "managed" &&
    serverActive &&
    options.server &&
    options.server.embedding.enabled &&
    options.server.embedding.model
  ) {
    const memory = ensurePlainChild(nextConfig, "memory");
    const currentSearch = isPlainObject(memory.search) ? memory.search : {};
    if (currentSearch.provider !== MANAGED_PROVIDER_ID) {
      if (Object.keys(currentSearch).length > 0) {
        nextBackup.hasPreviousMemorySearch = true;
        nextBackup.previousMemorySearch = cloneJson(currentSearch);
      } else if (!nextBackup.hasPreviousMemorySearch) {
        nextBackup.previousMemorySearch = null;
      }
    }
    const nextSearch: Record<string, unknown> = {
      ...currentSearch,
      enabled: true,
      provider: MANAGED_PROVIDER_ID,
      model: options.server.embedding.model,
    };
    delete nextSearch.remote;
    memory.search = nextSearch;

    const nextEffectiveEmbedding: EmbeddingSignature = {
      provider: MANAGED_PROVIDER_ID,
      model: options.server.embedding.model,
      dimensions:
        options.server.embedding.dimensions > 0
          ? options.server.embedding.dimensions
          : null,
    };

    if (
      previousEffectiveEmbedding &&
      !sameEmbeddingSignature(previousEffectiveEmbedding, nextEffectiveEmbedding)
    ) {
      embeddingChanged = true;
      embeddingReindexNotice = buildEmbeddingReindexNotice(
        previousEffectiveEmbedding,
        nextEffectiveEmbedding,
      );
    }
    nextBackup.lastEffectiveEmbedding = nextEffectiveEmbedding;
  } else if (options.modes.embedding === "byok") {
    if (existingMemorySearch?.provider === MANAGED_PROVIDER_ID) {
      const memory = ensurePlainChild(nextConfig, "memory");
      if (
        nextBackup.hasPreviousMemorySearch &&
        nextBackup.previousMemorySearch
      ) {
        memory.search = cloneJson(nextBackup.previousMemorySearch);
      } else {
        const cleaned = { ...existingMemorySearch };
        delete cleaned.provider;
        delete cleaned.model;
        memory.search = cleaned;
      }

      const nextEffectiveEmbedding = embeddingSignatureFromMemorySearch(
        memory.search,
      );
      if (
        previousEffectiveEmbedding &&
        !sameEmbeddingSignature(
          previousEffectiveEmbedding,
          nextEffectiveEmbedding,
        )
      ) {
        embeddingChanged = true;
        embeddingReindexNotice = buildEmbeddingReindexNotice(
          previousEffectiveEmbedding,
          nextEffectiveEmbedding,
        );
      }
      nextBackup.lastEffectiveEmbedding = nextEffectiveEmbedding;
    }
  }

  // 4. Web search (modes.webSearch) — never touch helixhelm-aliyun-search!
  const existingWebSearch =
    isPlainObject(nextConfig.tools) &&
    isPlainObject(nextConfig.tools.web) &&
    isPlainObject(nextConfig.tools.web.search)
      ? nextConfig.tools.web.search
      : null;

  if (
    options.modes.webSearch === "managed" &&
    serverActive &&
    options.server &&
    options.server.webSearch.enabled
  ) {
    const tools = ensurePlainChild(nextConfig, "tools");
    const web = ensurePlainChild(tools, "web");
    const currentSearch = isPlainObject(web.search) ? web.search : {};
    if (currentSearch.provider !== MANAGED_PROVIDER_ID) {
      if (Object.keys(currentSearch).length > 0) {
        nextBackup.hasPreviousWebSearch = true;
        nextBackup.previousWebSearch = cloneJson(currentSearch);
      } else if (!nextBackup.hasPreviousWebSearch) {
        nextBackup.previousWebSearch = null;
      }
    }
    web.search = {
      ...currentSearch,
      enabled: true,
      provider: MANAGED_PROVIDER_ID,
    };

    const plugins = ensurePlainChild(nextConfig, "plugins");
    const entries = ensurePlainChild(plugins, "entries");
    const metering = advertisesIdempotency &&
      await supportsPluginUsageMetering(io, plugins, MANAGED_SEARCH_PLUGIN_ID, "webSearch");
    entries[MANAGED_SEARCH_PLUGIN_ID] = {
      enabled: true,
      config: {
        webSearch: {
          endpoint: `http://127.0.0.1:${options.aiProxyPort}/search`,
          apiKey: options.localAiToken,
          ...(metering ? { usageMetering: true } : {}),
        },
      },
    };
  } else {
    const byok = options.modes.webSearch === "byok";
    if (byok && existingWebSearch?.provider === MANAGED_PROVIDER_ID) {
      const tools = ensurePlainChild(nextConfig, "tools");
      const web = ensurePlainChild(tools, "web");
      if (nextBackup.hasPreviousWebSearch && nextBackup.previousWebSearch) {
        web.search = cloneJson(nextBackup.previousWebSearch);
      } else {
        const cleaned = { ...existingWebSearch };
        delete cleaned.provider;
        web.search = cleaned;
      }
    }
    const searchPlugin = isPlainObject(nextConfig.plugins) && isPlainObject(nextConfig.plugins.entries)
      ? nextConfig.plugins.entries[MANAGED_SEARCH_PLUGIN_ID]
      : null;
    if (isPlainObject(searchPlugin)) {
      searchPlugin.enabled = false;
      if (isPlainObject(searchPlugin.config) && isPlainObject(searchPlugin.config.webSearch)) {
        if (!byok) searchPlugin.config.webSearch.apiKey = "";
        delete searchPlugin.config.webSearch.usageMetering;
      }
    }
  }

  // 4b. Image generation (modes.imageGen)
  const imageGen = options.server?.imageGen;
  const existingMediaModels =
    isPlainObject(nextConfig.agents) &&
    isPlainObject(nextConfig.agents.defaults) &&
    isPlainObject(nextConfig.agents.defaults.mediaModels)
      ? nextConfig.agents.defaults.mediaModels
      : null;
  const currentImage = existingMediaModels?.image;
  const hasManagedImage = isManagedModelRef(
    isPlainObject(currentImage) ? currentImage.primary : currentImage,
  );

  if (options.modes.imageGen === "managed" && serverActive && imageGen?.enabled && imageGen.defaultModel) {
    if (!hasManagedImage) {
      nextBackup.hasPreviousImageModel = currentImage !== undefined;
      nextBackup.previousImageModel = currentImage !== undefined ? cloneJson(currentImage) : null;
    }
    const defaults = ensurePlainChild(ensurePlainChild(nextConfig, "agents"), "defaults");
    const mediaModels = ensurePlainChild(defaults, "mediaModels");
    const { defaultModel, fallbackModel } = imageGen;
    mediaModels.image = {
      primary: `${MANAGED_MODEL_PREFIX}${defaultModel}`,
      ...(fallbackModel && fallbackModel !== defaultModel
        ? { fallbacks: [`${MANAGED_MODEL_PREFIX}${fallbackModel}`] }
        : {}),
      timeoutMs: DEFAULT_IMAGE_TIMEOUT_MS,
    };
    const plugins = ensurePlainChild(nextConfig, "plugins");
    const entries = ensurePlainChild(plugins, "entries");
    const metering = advertisesIdempotency &&
      await supportsPluginUsageMetering(io, plugins, MANAGED_IMAGE_PLUGIN_ID, "imageGen");
    entries[MANAGED_IMAGE_PLUGIN_ID] = {
      enabled: true,
      config: {
        imageGen: {
          baseUrl: `http://127.0.0.1:${options.aiProxyPort}/v1`,
          apiKey: options.localAiToken,
          defaultModel,
          models: imageGen.models,
          defaultSize: imageGen.defaults.size,
          defaultQuality: imageGen.defaults.quality,
          defaultOutputFormat: imageGen.defaults.outputFormat,
          ...(metering ? { usageMetering: true } : {}),
          ...(fallbackModel ? { fallbackModel } : {}),
        },
      },
    };
  } else {
    if (existingMediaModels && hasManagedImage) {
      if (nextBackup.hasPreviousImageModel) {
        existingMediaModels.image = cloneJson(nextBackup.previousImageModel);
      } else {
        delete existingMediaModels.image;
      }
    }
    const imagePlugin = isPlainObject(nextConfig.plugins) && isPlainObject(nextConfig.plugins.entries)
      ? nextConfig.plugins.entries[MANAGED_IMAGE_PLUGIN_ID]
      : null;
    if (isPlainObject(imagePlugin)) {
      imagePlugin.enabled = false;
      if (isPlainObject(imagePlugin.config) && isPlainObject(imagePlugin.config.imageGen)) {
        imagePlugin.config.imageGen.apiKey = "";
        delete imagePlugin.config.imageGen.usageMetering;
      }
    }
  }

  // 5. Atomic write-back only when JSON actually changed.
  const prevConfigJson = JSON.stringify(originalConfig);
  const nextConfigJson = JSON.stringify(nextConfig);
  const configChanged =
    prevConfigJson !== nextConfigJson &&
    (configExisted || Object.keys(nextConfig).length > 0);

  const prevBackupJson = JSON.stringify(originalBackup);
  const nextBackupJson = JSON.stringify(nextBackup);
  const backupChanged =
    prevBackupJson !== nextBackupJson &&
    (backupExisted ||
      nextBackup.hasPreviousDefaultModel ||
      nextBackup.hasPreviousMemorySearch ||
      nextBackup.hasPreviousWebSearch ||
      nextBackup.hasPreviousImageModel ||
      nextBackup.lastEffectiveEmbedding !== null);

  if (backupChanged) {
    await writeJsonAtomically(io, backupPath, nextBackup);
  }
  if (configChanged) {
    await writeJsonAtomically(io, configPath, nextConfig);
  }

  return {
    changed: configChanged,
    embeddingChanged,
    embeddingReindexNotice,
  };
}

/* -------------------------------------------------------------------------- */
/* Controller                                                                 */
/* -------------------------------------------------------------------------- */

export interface ManagedCapabilitiesProxyInfo {
  port: number | null;
  token: string | null;
  baseUrl: string | null;
}

type AuthChangeSource = "auth" | "auth_renew";

export interface ManagedCapabilitiesControllerOptions {
  serverUrl: string;
  allowSelfSignedCert: boolean;
  expectedHost?: string;
  caCertPath?: string | null;
  userDataDir: string;
  starDataDir: string | null;
  initialModes?: Partial<StarCapabilitiesConfig>;
  getPat: () => Promise<string | null>;
  getLocalProxyInfo: () => ManagedCapabilitiesProxyInfo;
  onUpdateProxyUpstream?: (config: LocalAiProxyUpstreamConfig | null) => void;
  onUpdateProxyAuthToken?: (pat: string | null, options?: { abortInFlight?: boolean }) => void;
  requestJson: ManagedCapabilitiesRequestJson;
  persistModes?: (modes: StarCapabilitiesConfig) => Promise<void>;
  onOpenClawConfigChanged?: (info: {
    changed: boolean;
    embeddingChanged: boolean;
    source: "refresh" | AuthChangeSource | "user_mode";
  }) => Promise<void> | void;
  onChanged?: (snapshot: ManagedCapabilitiesSnapshot) => void;
  fs?: Partial<ManagedCapabilitiesFs>;
  now?: () => Date;
}

function copySnapshot(
  snapshot: ManagedCapabilitiesSnapshot,
): ManagedCapabilitiesSnapshot {
  return {
    status: snapshot.status,
    localProxyUrl: snapshot.localProxyUrl,
    modes: { ...snapshot.modes },
    server: snapshot.server ? cloneJson(snapshot.server) : null,
    lastSyncedAt: snapshot.lastSyncedAt,
    embeddingReindexNotice: snapshot.embeddingReindexNotice,
    ...(snapshot.error !== undefined ? { error: snapshot.error } : {}),
  };
}

function isCapabilityMode(value: unknown): value is StarCapabilityMode {
  return value === "managed" || value === "byok";
}

/**
 * Coordinates fetching `/api/desktop/managed-config`, maintaining the offline
 * non-secret cache, feeding endpoints/PAT to `LocalAiProxy`, and applying
 * non-destructive layered merges into `openclaw.json`.
 *
 * Snapshots exposed by `getSnapshot()` and `onChanged` are guaranteed never to
 * contain a PAT or `localAiToken`.
 */
export class ManagedCapabilitiesController {
  private readonly options: ManagedCapabilitiesControllerOptions;
  private readonly io: ManagedCapabilitiesFs;
  private readonly now: () => Date;
  private snapshot: ManagedCapabilitiesSnapshot;
  private chain: Promise<unknown> = Promise.resolve();
  private disposed = false;
  private cacheLoaded = false;
  private authRevision = 0;

  constructor(options: ManagedCapabilitiesControllerOptions) {
    this.options = options;
    this.io = resolveFs(options.fs);
    this.now = options.now ?? (() => new Date());
    const proxy = options.getLocalProxyInfo();
    this.snapshot = {
      status: "signed_out",
      localProxyUrl: proxy.baseUrl,
      modes: coerceStarCapabilities(
        options.initialModes ?? defaultStarCapabilities(),
      ),
      server: null,
      lastSyncedAt: null,
      embeddingReindexNotice: null,
    };
  }

  getSnapshot(): ManagedCapabilitiesSnapshot {
    const proxy = this.options.getLocalProxyInfo();
    return copySnapshot({
      ...this.snapshot,
      localProxyUrl: proxy.baseUrl,
    });
  }

  dispose(): void {
    this.disposed = true;
  }

  /** Loads any non-secret offline cache and performs an initial refresh. */
  initialize(): Promise<ManagedCapabilitiesSnapshot> {
    return this.runExclusive(async () => {
      await this.loadCacheOnce();
      return this.performRefresh();
    });
  }

  /** Fetches the latest managed config from the server and syncs `openclaw.json`. */
  refresh(): Promise<ManagedCapabilitiesSnapshot> {
    return this.runExclusive(async () => {
      await this.loadCacheOnce();
      return this.performRefresh("refresh");
    });
  }

  /**
   * Reacts to unified-auth login, renewal, sign-out, or unlink. Updates the
   * proxy token immediately (even ahead of the async queue) so sign-out cuts
   * off in-flight access right away.
   */
  handleAuthChanged(
    pat: string | null,
    options?: { abortInFlight?: boolean; source?: AuthChangeSource },
  ): Promise<ManagedCapabilitiesSnapshot> {
    if (this.disposed) return Promise.resolve(this.getSnapshot());
    const revision = ++this.authRevision;
    const normalizedPat = typeof pat === "string" && pat.trim() ? pat.trim() : null;
    this.options.onUpdateProxyAuthToken?.(normalizedPat, {
      abortInFlight: normalizedPat === null || options?.abortInFlight !== false,
    });
    return this.runExclusive(async () => {
      await this.loadCacheOnce();
      return this.performRefresh(options?.source ?? "auth", { pat: normalizedPat, revision });
    });
  }

  /** Updates per-capability managed/BYOK preferences and re-applies `openclaw.json`. */
  setCapabilitiesMode(
    patch: Partial<StarCapabilitiesConfig>,
  ): Promise<ManagedCapabilitiesSnapshot> {
    return this.runExclusive(async () => {
      if (this.disposed) return this.getSnapshot();
      await this.loadCacheOnce();

      const nextModes: StarCapabilitiesConfig = {
        llm: isCapabilityMode(patch?.llm) ? patch.llm : this.snapshot.modes.llm,
        embedding: isCapabilityMode(patch?.embedding)
          ? patch.embedding
          : this.snapshot.modes.embedding,
        webSearch: isCapabilityMode(patch?.webSearch)
          ? patch.webSearch
          : this.snapshot.modes.webSearch,
        imageGen: isCapabilityMode(patch?.imageGen)
          ? patch.imageGen
          : this.snapshot.modes.imageGen,
      };

      if (this.options.persistModes) {
        await this.options.persistModes({ ...nextModes });
      }

      const pat = await this.options.getPat();
      const signedIn = this.snapshot.status !== "signed_out" && Boolean(pat?.trim());
      const applyResult = await this.applyToOpenClaw({
        modes: nextModes,
        server: this.snapshot.server,
        signedIn,
      });

      this.set({
        modes: nextModes,
        ...(applyResult?.embeddingReindexNotice
          ? { embeddingReindexNotice: applyResult.embeddingReindexNotice }
          : {}),
      });

      if (applyResult?.changed) {
        await this.options.onOpenClawConfigChanged?.({
          changed: true,
          embeddingChanged: applyResult.embeddingChanged,
          source: "user_mode",
        });
      }

      return this.getSnapshot();
    });
  }

  /**
   * Hook executed by `StarSupervisor` immediately before spawning
   * `openclaw gateway` so the latest loopback port, ephemeral token, and
   * managed overlay are already written into `openclaw.json`.
   */
  syncOpenClawBeforeStarStart(): Promise<void> {
    return this.runExclusive(async () => {
      if (this.disposed) return;
      await this.loadCacheOnce();
      await this.performRefresh();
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

  private set(
    patch: Partial<ManagedCapabilitiesSnapshot>,
  ): ManagedCapabilitiesSnapshot {
    const proxy = this.options.getLocalProxyInfo();
    const next: ManagedCapabilitiesSnapshot = {
      ...this.snapshot,
      ...patch,
      localProxyUrl: proxy.baseUrl,
    };
    if (next.error === undefined) delete next.error;
    this.snapshot = next;
    const copied = copySnapshot(next);
    try {
      this.options.onChanged?.(copied);
    } catch {
      // A broken observer must not break capability synchronization.
    }
    return copied;
  }

  private async loadCacheOnce(): Promise<void> {
    if (this.cacheLoaded) return;
    this.cacheLoaded = true;
    const cached = await readManagedCapabilitiesCache(
      this.options.userDataDir,
      this.options.serverUrl,
      this.io,
    );
    if (cached && !this.snapshot.server) {
      this.snapshot = {
        ...this.snapshot,
        server: cached.server,
        lastSyncedAt: cached.lastSyncedAt,
      };
    }
  }

  private pushUpstreamToProxy(
    server: ManagedCapabilitiesServerConfig | null,
  ): void {
    if (!this.options.onUpdateProxyUpstream) return;
    if (!this.options.serverUrl.trim()) {
      this.options.onUpdateProxyUpstream(null);
      return;
    }
    this.options.onUpdateProxyUpstream({
      serverUrl: this.options.serverUrl,
      allowSelfSignedCert: this.options.allowSelfSignedCert,
      ...(this.options.caCertPath !== undefined
        ? { caCertPath: this.options.caCertPath }
        : {}),
      ...(server
        ? {
            endpoints: {
              llmBasePath: server.endpoints.llmBasePath,
              embeddingBasePath: server.endpoints.embeddingBasePath,
              searchPath: server.endpoints.searchPath,
              imageBasePath: server.endpoints.imageBasePath,
            },
          }
        : {}),
    });
  }

  private async applyToOpenClaw(params: {
    modes: StarCapabilitiesConfig;
    server: ManagedCapabilitiesServerConfig | null;
    signedIn: boolean;
  }): Promise<ApplyManagedCapabilitiesResult | null> {
    if (!this.options.starDataDir) return null;
    const proxy = this.options.getLocalProxyInfo();
    return applyManagedCapabilitiesToOpenClawConfig({
      starDataDir: this.options.starDataDir,
      modes: params.modes,
      server: params.server,
      aiProxyPort: proxy.port,
      localAiToken: proxy.token,
      signedIn: params.signedIn,
      fs: this.io,
    });
  }

  private async performRefresh(
    source?: "refresh" | AuthChangeSource,
    authChange?: { pat: string | null; revision: number },
  ): Promise<ManagedCapabilitiesSnapshot> {
    const revision = authChange?.revision ?? this.authRevision;
    const isCurrent = (): boolean => !this.disposed && revision === this.authRevision;
    if (!isCurrent()) return this.getSnapshot();

    const pat = authChange ? authChange.pat : await this.options.getPat();
    if (!isCurrent()) return this.getSnapshot();
    const normalizedPat = typeof pat === "string" && pat.trim() ? pat.trim() : null;
    if (!authChange) this.options.onUpdateProxyAuthToken?.(normalizedPat);
    this.pushUpstreamToProxy(this.snapshot.server);

    const finishRefresh = async (
      patch: Partial<ManagedCapabilitiesSnapshot>,
      result: ApplyManagedCapabilitiesResult | null,
    ): Promise<ManagedCapabilitiesSnapshot> => {
      if (isCurrent()) {
        this.set({
          ...patch,
          ...(result?.embeddingReindexNotice ? { embeddingReindexNotice: result.embeddingReindexNotice } : {}),
        });
      }
      // A config write can finish after a new auth event. Its changes still need an idle restart.
      if (!this.disposed && source && result?.changed) {
        await this.options.onOpenClawConfigChanged?.({
          changed: true,
          embeddingChanged: result.embeddingChanged,
          source: isCurrent() ? source : "refresh",
        });
      }
      return this.getSnapshot();
    };

    if (!normalizedPat) {
      const applyResult = await this.applyToOpenClaw({
        modes: this.snapshot.modes,
        server: this.snapshot.server,
        signedIn: false,
      }).catch(() => null);
      return finishRefresh({ status: "signed_out", error: undefined }, applyResult);
    }

    const fetched = await fetchManagedCapabilitiesConfig({
      serverUrl: this.options.serverUrl,
      pat: normalizedPat,
      allowSelfSignedCert: this.options.allowSelfSignedCert,
      ...(this.options.expectedHost
        ? { expectedHost: this.options.expectedHost }
        : {}),
      requestJson: this.options.requestJson,
    });

    if (!isCurrent()) return this.getSnapshot();

    if (fetched.kind === "unauthorized") {
      this.options.onUpdateProxyAuthToken?.(null);
      const applyResult = await this.applyToOpenClaw({
        modes: this.snapshot.modes,
        server: this.snapshot.server,
        signedIn: false,
      }).catch(() => null);
      return finishRefresh({ status: "signed_out", error: undefined }, applyResult);
    }

    if (fetched.kind === "error") {
      const cachedServer = this.snapshot.server;
      if (cachedServer) {
        this.pushUpstreamToProxy(cachedServer);
        const applyResult = await this.applyToOpenClaw({
          modes: this.snapshot.modes,
          server: cachedServer,
          signedIn: true,
        }).catch(() => null);
        return finishRefresh({ status: "offline", error: fetched.error }, applyResult);
      }
      this.set({
        status: "error",
        error: fetched.error,
      });
      return this.getSnapshot();
    }

    const syncedAt = this.now().toISOString();
    const serverConfig = fetched.config;
    await writeManagedCapabilitiesCache(
      this.options.userDataDir,
      {
        schemaVersion: 1,
        serverUrl: this.options.serverUrl,
        lastSyncedAt: syncedAt,
        server: serverConfig,
      },
      this.io,
    ).catch(() => undefined);
    if (!isCurrent()) return this.getSnapshot();

    this.pushUpstreamToProxy(serverConfig);

    const applyResult = await this.applyToOpenClaw({
      modes: this.snapshot.modes,
      server: serverConfig,
      signedIn: true,
    });
    const nextStatus =
      serverConfig.enabled && serverConfig.userEnabled ? "ready" : "disabled";

    return finishRefresh({
      status: nextStatus,
      server: serverConfig,
      lastSyncedAt: syncedAt,
      error: undefined,
    }, applyResult);
  }
}
