import type { StarNotificationPayload } from "../shared/types";

/**
 * Star (HelixHelm / OpenClaw) agent reply notification parsing, session URL
 * mapping, focus-suppression matching, and main-world WebSocket observer.
 *
 * Pure and dependency-free (type-only imports, zero runtime Electron imports)
 * so every rule can be unit-tested in plain Node.
 */

const MAX_ID_LENGTH = 256;
const MAX_TITLE_LENGTH = 256;
const MAX_BODY_LENGTH = 2_000;
const MAX_SESSION_KEY_LENGTH = 512;
const MAX_AGENT_ID_LENGTH = 128;
const MAX_RUN_ID_LENGTH = 256;
const MAX_TODO_ID_LENGTH = 128;
const DEFAULT_PREVIEW_MAX_LENGTH = 140;

const CONTROL_CHARACTERS = /\p{Cc}/u;
const AGENT_ID_PATTERN = /^[a-zA-Z0-9._-]+$/;
const TODO_ID_PATTERN = /^[a-zA-Z0-9._-]+$/;
const SHORT_HEX_SUFFIX_PATTERN = /(?:^|-)([0-9a-f]{6,32})$/i;
const HEX_OR_UUID_PATTERN = /^[0-9a-f-]+$/i;

const SILENT_SENTINELS = new Set(["NO_REPLY", "HEARTBEAT_OK"]);

const FALLBACK_REPLY_TITLE = "星舵回复完成";
const FALLBACK_ERROR_TITLE = "星舵回复异常";
const FALLBACK_ERROR_BODY = "任务执行中断，请查看详情";

export interface ParsedStarAgentSessionKey {
  agentId: string;
  rest: string;
  isMain: boolean;
  isSubagent: boolean;
}

export interface ExtractedStarUrlSession {
  agentId: string;
  sessionKey: string | null;
  isMain: boolean;
}

export interface StarGatewayMetadata {
  agentNames?: ReadonlyMap<string, string>;
  sessionTitles?: ReadonlyMap<string, string>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function boundedNonEmpty(
  value: unknown,
  limit: number,
  rejectControlChars = false,
): string | null {
  if (typeof value !== "string") return null;
  if (value.length > limit) return null;
  if (rejectControlChars && CONTROL_CHARACTERS.test(value)) return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > limit) return null;
  return trimmed;
}

function validAgentId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (value.length > MAX_AGENT_ID_LENGTH) return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_AGENT_ID_LENGTH) return null;
  return AGENT_ID_PATTERN.test(trimmed) ? trimmed : null;
}

function safeDecodeSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

function parseHttpUrl(rawUrl: string): URL | null {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  return parsed;
}

function extractRelativePathSegments(
  currentUrl: string,
  entryUrl?: string | null,
): string[] | null {
  const current = parseHttpUrl(currentUrl);
  if (!current) return null;

  let pathname = current.pathname;
  if (entryUrl) {
    const base = parseHttpUrl(entryUrl);
    if (!base) return null;
    if (current.origin !== base.origin) return null;
    const basePath = base.pathname.replace(/\/+$/, "");
    if (basePath) {
      if (pathname === basePath) {
        pathname = "/";
      } else if (pathname.startsWith(`${basePath}/`)) {
        pathname = pathname.slice(basePath.length);
      } else {
        return null;
      }
    }
  }

  const rawSegments = pathname.split("/").filter(Boolean);
  const decoded: string[] = [];
  for (const segment of rawSegments) {
    const value = safeDecodeSegment(segment);
    if (value === null) return null;
    decoded.push(value);
  }
  return decoded;
}

function truncateText(text: string, maxLength: number): string {
  if (maxLength <= 0) return "";
  if (text.length <= maxLength) return text;
  if (maxLength === 1) return "…";
  return `${text.slice(0, maxLength - 1).trimEnd()}…`;
}

function stripMarkdownAndNormalize(text: string): string {
  return text
    .replace(/```[^\n`]*\n?/g, " ")
    .replace(/```/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, "")
    .replace(/^[ \t]*>[ \t]?/gm, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?;:]|$)/g, "$1$2")
    .replace(/\s+/g, " ")
    .trim();
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function buildPrefixedTitle(name: string | null, fallback: string): string {
  if (!name) return fallback;
  const cleaned = name.replace(/\s+/g, " ").trim();
  if (!cleaned) return fallback;
  return truncateText(`星舵 · ${cleaned}`, MAX_TITLE_LENGTH);
}

/**
 * Strictly validates a Star renderer-supplied notification payload.
 * Unknown fields are dropped and invalid or oversized inputs are rejected.
 */
export function parseStarNotificationPayload(
  value: unknown,
): StarNotificationPayload | null {
  if (!isPlainRecord(value)) return null;

  const id = boundedNonEmpty(value.id, MAX_ID_LENGTH, true);
  if (!id) return null;

  const title = boundedNonEmpty(value.title, MAX_TITLE_LENGTH, true);
  if (!title) return null;

  if (typeof value.body !== "string" || value.body.length > MAX_BODY_LENGTH) {
    return null;
  }
  const body = value.body.trim();

  const payload: StarNotificationPayload = {
    id,
    title,
    body,
    tone: value.tone === "error" || value.tone === "reminder" ? value.tone : "reply",
  };

  if (value.sessionKey !== undefined) {
    if (typeof value.sessionKey !== "string") return null;
    if (
      value.sessionKey.length > MAX_SESSION_KEY_LENGTH ||
      CONTROL_CHARACTERS.test(value.sessionKey)
    ) {
      return null;
    }
    const trimmedKey = value.sessionKey.trim();
    if (trimmedKey) {
      payload.sessionKey = trimmedKey;
    }
  }

  const agentId = validAgentId(value.agentId);
  if (agentId) {
    payload.agentId = agentId;
  }

  const runId = boundedNonEmpty(value.runId, MAX_RUN_ID_LENGTH, true);
  if (runId) {
    payload.runId = runId;
  }

  const todoId = boundedNonEmpty(value.todoId, MAX_TODO_ID_LENGTH, true);
  if (todoId && TODO_ID_PATTERN.test(todoId) && todoId !== "." && todoId !== "..") {
    payload.todoId = todoId;
    if (value.todoSource === "local" || value.todoSource === "bayclaw") {
      payload.todoSource = value.todoSource;
    }
  }

  return payload;
}

/**
 * Parses OpenClaw canonical session keys (`agent:<agentId>:<rest...>`) as well
 * as bare `"main"` / `"global"` when paired with a valid fallback `agentId`.
 */
export function parseStarAgentSessionKey(
  sessionKey: string,
  fallbackAgentId?: string,
): ParsedStarAgentSessionKey | null {
  if (typeof sessionKey !== "string") return null;
  if (CONTROL_CHARACTERS.test(sessionKey)) return null;
  const trimmed = sessionKey.trim();
  if (!trimmed || trimmed.length > MAX_SESSION_KEY_LENGTH) return null;

  if (trimmed === "main" || trimmed === "global") {
    const resolvedAgent = validAgentId(fallbackAgentId);
    if (!resolvedAgent) return null;
    return {
      agentId: resolvedAgent,
      rest: trimmed,
      isMain: true,
      isSubagent: false,
    };
  }

  const parts = trimmed.split(":");
  if (parts.length < 3 || parts[0] !== "agent") return null;

  const agentId = validAgentId(parts[1]);
  if (!agentId) return null;

  const restParts = parts.slice(2);
  const rest = restParts.join(":");
  if (!rest) return null;

  const isMain = rest === "main" || rest === "global";
  const isSubagent = restParts.some((segment) => segment.toLowerCase() === "subagent");

  return { agentId, rest, isMain, isSubagent };
}

/**
 * Maps an OpenClaw session key to the Control UI SPA route path:
 * - main / global -> `/chat/<agentId>`
 * - keyed session -> `/chat/<agentId>/~key/<seg1>/<seg2>...`
 */
export function buildStarSessionPath(
  sessionKey?: string,
  fallbackAgentId?: string,
): string | null {
  if (typeof sessionKey !== "string") return null;
  const parsed = parseStarAgentSessionKey(sessionKey, fallbackAgentId);
  if (!parsed) return null;

  const encodedAgent = encodeURIComponent(parsed.agentId);
  if (parsed.isMain) {
    return `/chat/${encodedAgent}`;
  }

  const segments = parsed.rest.split(":");
  if (
    segments.length === 0 ||
    segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")
  ) {
    return null;
  }

  return `/chat/${encodedAgent}/~key/${segments.map(encodeURIComponent).join("/")}`;
}

/**
 * Resolves a Star session route against `entryUrl`, preserving any deployment
 * base path prefix and verifying that the resulting URL keeps the exact same
 * origin as `entryUrl`.
 */
export function buildStarSessionUrl(
  entryUrl: string,
  sessionKey?: string,
  fallbackAgentId?: string,
): string | null {
  const base = parseHttpUrl(entryUrl);
  if (!base) return null;

  const targetPath = buildStarSessionPath(sessionKey, fallbackAgentId);
  if (!targetPath) return null;

  const basePath = base.pathname.replace(/\/+$/, "");
  const candidate = `${base.origin}${basePath}${targetPath}`;
  let resolved: URL;
  try {
    resolved = new URL(candidate);
  } catch {
    return null;
  }

  if (resolved.origin !== base.origin) return null;
  if (basePath && !resolved.pathname.startsWith(`${basePath}/`)) return null;
  return resolved.toString();
}

/**
 * Extracts the active Star agent and session key from a Control UI URL.
 * Returns `null` when the URL is invalid, on a mismatched origin, outside the
 * entry base path, or on a non-chat/dashboard page.
 */
export function extractStarSessionFromUrl(
  currentUrl: string,
  entryUrl?: string | null,
): ExtractedStarUrlSession | null {
  const segments = extractRelativePathSegments(currentUrl, entryUrl);
  if (!segments) return null;

  if (segments.length === 0) {
    return { agentId: "main", sessionKey: "agent:main:main", isMain: true };
  }

  const head = segments[0];
  if (head === "chat") {
    if (segments.length === 1) {
      return { agentId: "main", sessionKey: "agent:main:main", isMain: true };
    }
    const agentId = validAgentId(segments[1]);
    if (!agentId) return null;

    if (segments.length === 2) {
      return { agentId, sessionKey: `agent:${agentId}:main`, isMain: true };
    }

    if (segments[2] === "~key") {
      const keySegments = segments.slice(3);
      if (keySegments.length === 0) return null;
      return {
        agentId,
        sessionKey: `agent:${agentId}:${keySegments.join(":")}`,
        isMain: false,
      };
    }

    const restSegments = segments.slice(2);
    return {
      agentId,
      sessionKey: `agent:${agentId}:${restSegments.join(":")}`,
      isMain: false,
    };
  }

  if (head === "dashboard" && segments.length === 2) {
    const agentId = validAgentId(segments[1]);
    if (!agentId) return null;
    return { agentId, sessionKey: `agent:${agentId}:main`, isMain: true };
  }

  return null;
}

/**
 * True only when `starView` is already showing the notification's exact Star
 * session (or any Star chat/dashboard/root page when `sessionKey` is omitted).
 * Todo notifications and reminders use the notification gate for deduplication only.
 */
export function isViewingStarNotificationDestination(
  currentUrl: string,
  payload: Pick<StarNotificationPayload, "sessionKey" | "agentId" | "todoId" | "tone">,
  entryUrl?: string | null,
): boolean {
  if (payload.tone === "reminder" || payload.todoId) return false;
  const current = extractStarSessionFromUrl(currentUrl, entryUrl);
  if (!current) return false;

  if (!payload.sessionKey || !payload.sessionKey.trim()) {
    return true;
  }

  const target = parseStarAgentSessionKey(
    payload.sessionKey,
    payload.agentId ?? "main",
  );
  if (!target) return false;

  if (target.agentId.toLowerCase() !== current.agentId.toLowerCase()) {
    return false;
  }

  if (target.isMain && current.isMain) {
    return true;
  }

  const normalizedTargetKey = `agent:${target.agentId}:${target.rest}`.toLowerCase();
  if (current.sessionKey && current.sessionKey.toLowerCase() === normalizedTargetKey) {
    return true;
  }

  // Handle OpenClaw short-UUID slug URLs (`/chat/<agentId>/<title>-<shortHex>`).
  const rawSegments = extractRelativePathSegments(currentUrl, entryUrl);
  if (
    rawSegments &&
    rawSegments.length === 3 &&
    rawSegments[0] === "chat" &&
    rawSegments[2] !== "~key"
  ) {
    const slugSegment = rawSegments[2] ?? "";
    const hexMatch = SHORT_HEX_SUFFIX_PATTERN.exec(slugSegment);
    if (hexMatch) {
      const shortHex = hexMatch[1].toLowerCase();
      const targetTail = target.rest.split(":").pop() ?? "";
      const tailLower = targetTail.toLowerCase();
      const tailCompact = tailLower.replace(/-/g, "");
      if (
        tailLower === shortHex ||
        tailLower.startsWith(`${shortHex}-`) ||
        tailLower.endsWith(`-${shortHex}`) ||
        (HEX_OR_UUID_PATTERN.test(targetTail) &&
          (tailCompact.startsWith(shortHex) || tailCompact.endsWith(shortHex)))
      ) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Extracts a clean, single-line plain-text preview from an OpenClaw assistant
 * message, ignoring thinking/tool blocks and silent sentinel replies.
 */
export function extractStarReplyPreviewText(
  message: unknown,
  fallbackPreview?: unknown,
  maxLength = DEFAULT_PREVIEW_MAX_LENGTH,
): string {
  let contentText = "";

  if (isPlainRecord(message)) {
    const content = message.content;
    if (typeof content === "string") {
      contentText = content;
    } else if (Array.isArray(content)) {
      const parts: string[] = [];
      for (const item of content) {
        if (!isPlainRecord(item)) continue;
        if (item.type === "text" && typeof item.text === "string") {
          parts.push(item.text);
        }
      }
      contentText = parts.join("\n");
    }
  }

  const trimmedContent = contentText.trim();
  if (SILENT_SENTINELS.has(trimmedContent)) {
    return "";
  }

  let candidate = trimmedContent;
  if (!candidate && typeof fallbackPreview === "string") {
    const trimmedFallback = fallbackPreview.trim();
    if (SILENT_SENTINELS.has(trimmedFallback)) {
      return "";
    }
    candidate = trimmedFallback;
  }

  if (!candidate) return "";

  const normalized = stripMarkdownAndNormalize(candidate);
  if (!normalized || SILENT_SENTINELS.has(normalized)) {
    return "";
  }

  return truncateText(normalized, maxLength);
}

function readOptionalString(record: Record<string, unknown> | null, key: string): string | null {
  if (!record) return null;
  const raw = record[key];
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed || null;
}

function resolveSessionTitle(
  sessionRecord: Record<string, unknown> | null,
  sessionKey: string | null,
  normalizedKey: string | null,
  metadata?: StarGatewayMetadata,
): string | null {
  const fromSession =
    readOptionalString(sessionRecord, "derivedTitle") ??
    readOptionalString(sessionRecord, "label") ??
    readOptionalString(sessionRecord, "displayName") ??
    readOptionalString(sessionRecord, "title");
  if (fromSession) return fromSession;

  if (metadata?.sessionTitles) {
    if (sessionKey) {
      const byKey = metadata.sessionTitles.get(sessionKey)?.trim();
      if (byKey) return byKey;
    }
    if (normalizedKey && normalizedKey !== sessionKey) {
      const byNormalized = metadata.sessionTitles.get(normalizedKey)?.trim();
      if (byNormalized) return byNormalized;
    }
  }
  return null;
}

function resolveAgentName(
  agentId: string | null,
  metadata?: StarGatewayMetadata,
): string | null {
  if (!agentId || !metadata?.agentNames) return null;
  const name = metadata.agentNames.get(agentId)?.trim();
  return name || null;
}

/**
 * Pure parser for decoded OpenClaw Gateway WebSocket JSON frames. Converts
 * completed assistant replies (`chat` `final`/`error` and completed
 * `session.message`) into normalized `StarNotificationPayload` objects.
 */
export function extractStarNotificationFromGatewayFrame(
  frame: unknown,
  metadata?: StarGatewayMetadata,
): StarNotificationPayload | null {
  if (!isPlainRecord(frame)) return null;
  if (frame.type !== "event") return null;
  if (!isPlainRecord(frame.payload)) return null;

  const eventName = frame.event;
  const payload = frame.payload;
  const sessionRecord = isPlainRecord(payload.session) ? payload.session : null;
  const messageRecord = isPlainRecord(payload.message) ? payload.message : null;
  const openclawMeta =
    messageRecord && isPlainRecord(messageRecord.__openclaw)
      ? messageRecord.__openclaw
      : null;

  const rawSessionKey =
    boundedNonEmpty(payload.sessionKey, MAX_SESSION_KEY_LENGTH, true) ??
    boundedNonEmpty(sessionRecord?.key, MAX_SESSION_KEY_LENGTH, true) ??
    boundedNonEmpty(sessionRecord?.sessionKey, MAX_SESSION_KEY_LENGTH, true);
  const rawAgentId =
    validAgentId(payload.agentId) ?? validAgentId(sessionRecord?.agentId);
  const parsedSession = rawSessionKey
    ? parseStarAgentSessionKey(rawSessionKey, rawAgentId ?? undefined)
    : null;

  if (parsedSession?.isSubagent) return null;

  const agentId = parsedSession?.agentId ?? rawAgentId ?? null;
  const normalizedSessionKey = parsedSession
    ? `agent:${parsedSession.agentId}:${parsedSession.rest}`
    : rawSessionKey;

  const sessionTitle = resolveSessionTitle(
    sessionRecord,
    rawSessionKey,
    normalizedSessionKey,
    metadata,
  );
  const agentName = resolveAgentName(agentId, metadata);

  const runId =
    boundedNonEmpty(payload.runId, MAX_RUN_ID_LENGTH, true) ??
    boundedNonEmpty(openclawMeta?.runId, MAX_RUN_ID_LENGTH, true);

  if (eventName === "chat") {
    const state = payload.state;

    if (state === "final") {
      if (
        messageRecord &&
        typeof messageRecord.role === "string" &&
        messageRecord.role !== "assistant"
      ) {
        return null;
      }

      const preview = extractStarReplyPreviewText(messageRecord);
      if (!preview) return null;

      const suffixSource =
        typeof messageRecord?.timestamp === "number" || typeof messageRecord?.timestamp === "string"
          ? String(messageRecord.timestamp)
          : typeof payload.seq === "number"
            ? String(payload.seq)
            : fnv1aHex(preview);
      const id = runId
        ? `star:run:${runId}`
        : `star:chat:${rawSessionKey ?? "unknown"}:${suffixSource}`;

      const result: StarNotificationPayload = {
        id: truncateText(id, MAX_ID_LENGTH),
        title: buildPrefixedTitle(sessionTitle ?? agentName, FALLBACK_REPLY_TITLE),
        body: preview,
        tone: "reply",
      };
      if (rawSessionKey) result.sessionKey = rawSessionKey;
      if (agentId) result.agentId = agentId;
      if (runId) result.runId = runId;
      return parseStarNotificationPayload(result);
    }

    if (state === "error") {
      const rawError =
        typeof payload.errorMessage === "string"
          ? stripMarkdownAndNormalize(payload.errorMessage)
          : "";
      const body = rawError
        ? truncateText(rawError, DEFAULT_PREVIEW_MAX_LENGTH)
        : FALLBACK_ERROR_BODY;
      const id = runId
        ? `star:run:${runId}`
        : `star:err:${rawSessionKey ?? "unknown"}`;

      const result: StarNotificationPayload = {
        id: truncateText(id, MAX_ID_LENGTH),
        title: buildPrefixedTitle(sessionTitle, FALLBACK_ERROR_TITLE),
        body,
        tone: "error",
      };
      if (rawSessionKey) result.sessionKey = rawSessionKey;
      if (agentId) result.agentId = agentId;
      if (runId) result.runId = runId;
      return parseStarNotificationPayload(result);
    }

    return null;
  }

  if (eventName === "session.message") {
    if (!messageRecord || messageRecord.role !== "assistant") return null;

    const stopReason = messageRecord.stopReason;
    if (stopReason === "toolUse" || stopReason === "tool_use") {
      return null;
    }
    const isExplicitTerminalStop =
      stopReason === "stop" ||
      stopReason === "length" ||
      stopReason === "end_turn" ||
      stopReason === "endTurn";
    if (
      !isExplicitTerminalStop &&
      (payload.hasActiveRun === true || sessionRecord?.hasActiveRun === true)
    ) {
      return null;
    }

    const preview = extractStarReplyPreviewText(
      messageRecord,
      sessionRecord?.lastMessagePreview,
    );
    if (!preview) return null;

    const messageId =
      boundedNonEmpty(payload.messageId, MAX_RUN_ID_LENGTH, true) ??
      boundedNonEmpty(openclawMeta?.id, MAX_RUN_ID_LENGTH, true);

    const id = runId
      ? `star:run:${runId}`
      : messageId
        ? `star:msg:${messageId}`
        : `star:session:${rawSessionKey ?? "unknown"}:${preview.slice(0, 48)}`;

    const result: StarNotificationPayload = {
      id: truncateText(id, MAX_ID_LENGTH),
      title: buildPrefixedTitle(sessionTitle ?? agentName, FALLBACK_REPLY_TITLE),
      body: preview,
      tone: "reply",
    };
    if (rawSessionKey) result.sessionKey = rawSessionKey;
    if (agentId) result.agentId = agentId;
    if (runId) result.runId = runId;
    return parseStarNotificationPayload(result);
  }

  return null;
}

/**
 * Self-contained, idempotent IIFE injected into `starView`'s main world at
 * `document_start` (via `preload/star.ts`) and safely re-runnable on
 * `did-finish-load`. Passively observes Star Gateway WebSocket frames and
 * forwards completed assistant replies to `window.starDesktopAPI.showNotification`.
 */
export function renderStarReplyObserverScript(): string {
  return `(function () {
  try {
    if (window.__bayclawStarReplyObserverInstalled) return;
    window.__bayclawStarReplyObserverInstalled = true;

    var MAX_AGENTS = 100;
    var MAX_SESSIONS = 200;
    var MAX_SEEN_IDS = 200;
    var MAX_PREVIEW = 140;
    var MAX_TITLE = 256;
    var MAX_ID = 256;
    var AGENT_ID_RE = /^[a-zA-Z0-9._-]+$/;
    var CONTROL_RE = /[\\u0000-\\u001f\\u007f-\\u009f]/;

    var agentNames = new Map();
    var sessionTitles = new Map();
    var seenIds = new Set();

    function isRecord(v) {
      return Boolean(v) && typeof v === "object" && !Array.isArray(v);
    }

    function trimStr(v, maxLen) {
      if (typeof v !== "string") return null;
      if (maxLen && v.length > maxLen) return null;
      if (CONTROL_RE.test(v)) return null;
      var s = v.trim();
      return s ? s : null;
    }

    function validAgentId(v) {
      var s = trimStr(v, 128);
      return s && AGENT_ID_RE.test(s) ? s : null;
    }

    function setBounded(map, key, value, limit) {
      if (!key || !value) return;
      if (map.has(key)) map.delete(key);
      map.set(key, value);
      while (map.size > limit) {
        var oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
      }
    }

    function markSeen(id) {
      if (!id || seenIds.has(id)) return false;
      seenIds.add(id);
      while (seenIds.size > MAX_SEEN_IDS) {
        var oldest = seenIds.values().next().value;
        if (oldest === undefined) break;
        seenIds.delete(oldest);
      }
      return true;
    }

    function truncate(text, limit) {
      if (limit <= 0) return "";
      if (text.length <= limit) return text;
      if (limit === 1) return "\\u2026";
      return text.slice(0, limit - 1).trimEnd() + "\\u2026";
    }

    function cleanMarkdown(text) {
      return text
        .replace(/\`\`\`[^\\n\`]*\\n?/g, " ")
        .replace(/\`\`\`/g, " ")
        .replace(/!\\[([^\\]]*)\\]\\([^)]*\\)/g, "$1")
        .replace(/\\[([^\\]]+)\\]\\([^)]*\\)/g, "$1")
        .replace(/^[ \\t]{0,3}#{1,6}[ \\t]+/gm, "")
        .replace(/^[ \\t]*>[ \\t]?/gm, "")
        .replace(/\`([^\`]+)\`/g, "$1")
        .replace(/\\*\\*([^*]+)\\*\\*/g, "$1")
        .replace(/__([^_]+)__/g, "$1")
        .replace(/~~([^~]+)~~/g, "$1")
        .replace(/(^|[\\s(])\\*([^*\\n]+)\\*(?=[\\s).,!?;:]|$)/g, "$1$2")
        .replace(/\\s+/g, " ")
        .trim();
    }

    function isSilent(text) {
      return text === "NO_REPLY" || text === "HEARTBEAT_OK";
    }

    function extractPreview(message, fallbackPreview) {
      var raw = "";
      if (isRecord(message)) {
        if (typeof message.content === "string") {
          raw = message.content;
        } else if (Array.isArray(message.content)) {
          var parts = [];
          for (var i = 0; i < message.content.length; i += 1) {
            var block = message.content[i];
            if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
              parts.push(block.text);
            }
          }
          raw = parts.join("\\n");
        }
      }
      var trimmed = raw.trim();
      if (isSilent(trimmed)) return "";
      var candidate = trimmed;
      if (!candidate && typeof fallbackPreview === "string") {
        var fb = fallbackPreview.trim();
        if (isSilent(fb)) return "";
        candidate = fb;
      }
      if (!candidate) return "";
      var cleaned = cleanMarkdown(candidate);
      if (!cleaned || isSilent(cleaned)) return "";
      return truncate(cleaned, MAX_PREVIEW);
    }

    function fnv1aHex(input) {
      var hash = 0x811c9dc5;
      for (var i = 0; i < input.length; i += 1) {
        hash ^= input.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
      }
      return (hash >>> 0).toString(16).padStart(8, "0");
    }

    function parseSessionKey(sessionKey, fallbackAgentId) {
      var s = trimStr(sessionKey, 512);
      if (!s) return null;
      if (s === "main" || s === "global") {
        var fb = validAgentId(fallbackAgentId);
        if (!fb) return null;
        return { agentId: fb, rest: s, isMain: true, isSubagent: false };
      }
      var parts = s.split(":");
      if (parts.length < 3 || parts[0] !== "agent") return null;
      var aid = validAgentId(parts[1]);
      if (!aid) return null;
      var restParts = parts.slice(2);
      var rest = restParts.join(":");
      if (!rest) return null;
      var isSub = false;
      for (var i = 0; i < restParts.length; i += 1) {
        if (restParts[i].toLowerCase() === "subagent") {
          isSub = true;
          break;
        }
      }
      return { agentId: aid, rest: rest, isMain: rest === "main" || rest === "global", isSubagent: isSub };
    }

    function readTitleField(obj) {
      if (!isRecord(obj)) return null;
      var keys = ["derivedTitle", "label", "displayName", "title"];
      for (var i = 0; i < keys.length; i += 1) {
        var v = obj[keys[i]];
        if (typeof v === "string" && v.trim()) return v.trim();
      }
      return null;
    }

    function captureSessionMeta(sessionObj, fallbackKey) {
      if (!isRecord(sessionObj)) return;
      var key = trimStr(sessionObj.key, 512) || trimStr(sessionObj.sessionKey, 512) || trimStr(fallbackKey, 512);
      var title = readTitleField(sessionObj);
      if (key && title) setBounded(sessionTitles, key, title, MAX_SESSIONS);
    }

    function captureAgentsMeta(agents) {
      if (!Array.isArray(agents)) return;
      for (var i = 0; i < agents.length; i += 1) {
        var item = agents[i];
        if (!isRecord(item)) continue;
        var aid = validAgentId(item.id) || validAgentId(item.agentId);
        if (!aid) continue;
        var identity = isRecord(item.identity) ? item.identity : null;
        var name =
          (identity && typeof identity.name === "string" && identity.name.trim()) ||
          (typeof item.displayName === "string" && item.displayName.trim()) ||
          (typeof item.name === "string" && item.name.trim()) ||
          (typeof item.label === "string" && item.label.trim()) ||
          "";
        if (name) setBounded(agentNames, aid, name, MAX_AGENTS);
      }
    }

    function captureSessionsList(sessions) {
      if (!Array.isArray(sessions)) return;
      for (var i = 0; i < sessions.length; i += 1) {
        captureSessionMeta(sessions[i], null);
      }
    }

    function formatTitle(name, fallback) {
      if (!name) return fallback;
      var cleaned = name.replace(/\\s+/g, " ").trim();
      if (!cleaned) return fallback;
      return truncate("\\u661f\\u8235 \\u00b7 " + cleaned, MAX_TITLE);
    }

    function handleFrame(frame) {
      if (!isRecord(frame)) return;

      if (frame.type === "res" && isRecord(frame.payload)) {
        captureAgentsMeta(frame.payload.agents);
        captureSessionsList(frame.payload.sessions);
        if (isRecord(frame.payload.session)) {
          captureSessionMeta(frame.payload.session, frame.payload.sessionKey);
        }
        return;
      }

      if (frame.type !== "event" || !isRecord(frame.payload)) return;
      var eventName = frame.event;
      var payload = frame.payload;
      var sessionObj = isRecord(payload.session) ? payload.session : null;

      if (eventName === "sessions.changed") {
        captureSessionMeta(sessionObj, payload.sessionKey);
        captureSessionsList(payload.sessions);
        return;
      }

      if (eventName !== "chat" && eventName !== "session.message") return;

      if (eventName === "session.message") {
        captureSessionMeta(sessionObj, payload.sessionKey);
      }

      var msg = isRecord(payload.message) ? payload.message : null;
      var oc = msg && isRecord(msg.__openclaw) ? msg.__openclaw : null;
      var rawKey =
        trimStr(payload.sessionKey, 512) ||
        (sessionObj && (trimStr(sessionObj.key, 512) || trimStr(sessionObj.sessionKey, 512))) ||
        null;
      var rawAgent = validAgentId(payload.agentId) || (sessionObj && validAgentId(sessionObj.agentId)) || null;
      var parsed = rawKey ? parseSessionKey(rawKey, rawAgent) : null;
      if (parsed && parsed.isSubagent) return;

      var agentId = (parsed && parsed.agentId) || rawAgent || null;
      var normKey = parsed ? "agent:" + parsed.agentId + ":" + parsed.rest : rawKey;
      var sessionTitle =
        readTitleField(sessionObj) ||
        (rawKey && sessionTitles.get(rawKey)) ||
        (normKey && sessionTitles.get(normKey)) ||
        null;
      var agentName = (agentId && agentNames.get(agentId)) || null;
      var runId = trimStr(payload.runId, 256) || (oc && trimStr(oc.runId, 256)) || null;

      var notification = null;

      if (eventName === "chat") {
        if (payload.state === "final") {
          if (msg && typeof msg.role === "string" && msg.role !== "assistant") return;
          var chatPreview = extractPreview(msg, null);
          if (!chatPreview) return;
          var suffix =
            msg && (typeof msg.timestamp === "number" || typeof msg.timestamp === "string")
              ? String(msg.timestamp)
              : typeof payload.seq === "number"
                ? String(payload.seq)
                : fnv1aHex(chatPreview);
          var chatId = runId
            ? "star:run:" + runId
            : "star:chat:" + (rawKey || "unknown") + ":" + suffix;
          notification = {
            id: truncate(chatId, MAX_ID),
            title: formatTitle(sessionTitle || agentName, "\\u661f\\u8235\\u56de\\u590d\\u5b8c\\u6210"),
            body: chatPreview,
            tone: "reply",
          };
        } else if (payload.state === "error") {
          var errText = typeof payload.errorMessage === "string" ? cleanMarkdown(payload.errorMessage) : "";
          var errBody = errText
            ? truncate(errText, MAX_PREVIEW)
            : "\\u4efb\\u52a1\\u6267\\u884c\\u4e2d\\u65ad\\uff0c\\u8bf7\\u67e5\\u770b\\u8be6\\u60c5";
          var errId = runId ? "star:run:" + runId : "star:err:" + (rawKey || "unknown");
          notification = {
            id: truncate(errId, MAX_ID),
            title: formatTitle(sessionTitle, "\\u661f\\u8235\\u56de\\u590d\\u5f02\\u5e38"),
            body: errBody,
            tone: "error",
          };
        }
      } else if (eventName === "session.message") {
        if (!msg || msg.role !== "assistant") return;
        if (msg.stopReason === "toolUse" || msg.stopReason === "tool_use") {
          return;
        }
        var isExplicitTerminalStop =
          msg.stopReason === "stop" ||
          msg.stopReason === "length" ||
          msg.stopReason === "end_turn" ||
          msg.stopReason === "endTurn";
        if (
          !isExplicitTerminalStop &&
          (payload.hasActiveRun === true ||
            (sessionObj && sessionObj.hasActiveRun === true))
        ) {
          return;
        }
        var sessPreview = extractPreview(msg, sessionObj ? sessionObj.lastMessagePreview : null);
        if (!sessPreview) return;
        var msgId = trimStr(payload.messageId, 256) || (oc && trimStr(oc.id, 256)) || null;
        var sessId = runId
          ? "star:run:" + runId
          : msgId
            ? "star:msg:" + msgId
            : "star:session:" + (rawKey || "unknown") + ":" + sessPreview.slice(0, 48);
        notification = {
          id: truncate(sessId, MAX_ID),
          title: formatTitle(sessionTitle || agentName, "\\u661f\\u8235\\u56de\\u590d\\u5b8c\\u6210"),
          body: sessPreview,
          tone: "reply",
        };
      }

      if (!notification) return;
      if (rawKey) notification.sessionKey = rawKey;
      if (agentId) notification.agentId = agentId;
      if (runId) notification.runId = runId;

      if (!markSeen(notification.id)) return;
      var api = window.starDesktopAPI;
      if (api && typeof api.showNotification === "function") {
        api.showNotification(notification);
      }
    }

    function handleSocketMessage(ev) {
      try {
        var raw = ev && ev.data;
        if (typeof raw !== "string" || raw.length < 16) return;
        var hasEvent = raw.indexOf('"event"') !== -1;
        var hasRes = raw.indexOf('"res"') !== -1;
        if (!hasEvent && !hasRes) return;
        if (
          hasEvent &&
          !hasRes &&
          raw.indexOf('"chat"') !== -1 &&
          raw.indexOf('"delta"') !== -1 &&
          raw.indexOf('"final"') === -1 &&
          raw.indexOf('"error"') === -1
        ) {
          return;
        }
        var frame = JSON.parse(raw);
        handleFrame(frame);
      } catch (_err) {}
    }

    function shouldObserveSocketUrl(rawUrl) {
      if (!rawUrl || typeof rawUrl !== "string") return false;
      try {
        var base = window.location && window.location.href ? window.location.href : undefined;
        var parsed = base ? new URL(rawUrl, base) : new URL(rawUrl);
        if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") return false;
        var currentHost =
          window.location && typeof window.location.host === "string"
            ? window.location.host.toLowerCase()
            : "";
        if (currentHost && parsed.host.toLowerCase() === currentHost) return true;
        var hostname = parsed.hostname.toLowerCase();
        return (
          hostname === "127.0.0.1" ||
          hostname === "localhost" ||
          hostname === "::1" ||
          hostname === "[::1]"
        );
      } catch (_err) {
        return false;
      }
    }

    var NativeWebSocket = window.WebSocket;
    if (typeof NativeWebSocket === "function") {
      var WrappedWebSocket = new Proxy(NativeWebSocket, {
        construct: function (target, args, newTarget) {
          var ws = Reflect.construct(
            target,
            args,
            newTarget === WrappedWebSocket ? target : newTarget,
          );
          try {
            var rawUrl = args && args.length > 0 ? String(args[0]) : "";
            if (shouldObserveSocketUrl(rawUrl) && ws && typeof ws.addEventListener === "function") {
              ws.addEventListener("message", handleSocketMessage);
            }
          } catch (_err) {}
          return ws;
        },
      });
      try {
        window.WebSocket = WrappedWebSocket;
      } catch (_err) {}
    }

    if (typeof window.addEventListener === "function") {
      window.addEventListener("bayclaw:star-navigate-session", function (ev) {
        try {
          var targetPath =
            ev && ev.detail && typeof ev.detail.path === "string"
              ? ev.detail.path
              : ev && typeof ev.detail === "string"
                ? ev.detail
                : "";
          if (
            !targetPath ||
            targetPath.charAt(0) !== "/" ||
            targetPath.indexOf("//") === 0 ||
            CONTROL_RE.test(targetPath)
          ) {
            return;
          }
          if (window.history && typeof window.history.pushState === "function") {
            window.history.pushState(null, "", targetPath);
            if (typeof PopStateEvent === "function") {
              window.dispatchEvent(new PopStateEvent("popstate"));
            } else if (typeof Event === "function") {
              window.dispatchEvent(new Event("popstate"));
            }
          }
        } catch (_err) {}
      });
    }
  } catch (_err) {}
})();`;
}
