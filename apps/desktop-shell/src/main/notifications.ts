import type { NativeNotificationPayload } from "../shared/types";
import { isTrustedWebOrigin } from "./window-security";

/**
 * Notification eligibility, payload validation, and click-target building.
 *
 * Everything here is pure and dependency-free (type-only Electron imports) so
 * the policy can be unit-tested without an Electron binary.
 */

const MAX_SLUG_LENGTH = 256;
const MAX_ITEM_ID_LENGTH = 256;
const MAX_TITLE_LENGTH = 512;
const MAX_BODY_LENGTH = 2_000;
const MAX_TARGET_LENGTH = 256;

const FORBIDDEN_SLUG_CHARACTERS = /[/\\?#]/;
const CONTROL_CHARACTERS = /\p{Cc}/u;

/** The server's workspace slug rule: lowercase alphanumerics joined by hyphens. */
const WORKSPACE_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Global pre-workspace routes that must never be mistaken for a workspace slug. */
const GLOBAL_ROUTE_SEGMENTS = new Set([
  "login",
  "signup",
  "invite",
  "new-workspace",
  "downloads",
  "api",
  "auth",
]);

function invalidSlug(slug: string): boolean {
  if (slug.length > MAX_SLUG_LENGTH) return true;
  if (!slug) return false;
  if (FORBIDDEN_SLUG_CHARACTERS.test(slug)) return true;
  if (CONTROL_CHARACTERS.test(slug)) return true;
  return slug.includes("..");
}

function boundedNonEmpty(value: unknown, limit: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > limit || value.length > limit) return null;
  return trimmed;
}

/**
 * Strictly validates a renderer-supplied banner. Unknown fields are dropped and
 * a payload with neither a chat session nor an issue target is rejected, since
 * a banner that cannot route anywhere is noise.
 */
export function parseNativeNotificationPayload(
  value: unknown,
): NativeNotificationPayload | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Record<string, unknown>;

  const slug = candidate.slug;
  if (typeof slug !== "string" || invalidSlug(slug)) return null;

  const itemId = boundedNonEmpty(candidate.itemId, MAX_ITEM_ID_LENGTH);
  if (!itemId) return null;

  const title = boundedNonEmpty(candidate.title, MAX_TITLE_LENGTH);
  if (!title) return null;

  const body = candidate.body;
  if (typeof body !== "string" || body.length > MAX_BODY_LENGTH) return null;

  const payload: NativeNotificationPayload = { slug, itemId, title, body };

  if (candidate.chatSessionId !== undefined) {
    const chatSessionId = boundedNonEmpty(candidate.chatSessionId, MAX_TARGET_LENGTH);
    if (!chatSessionId) return null;
    payload.chatSessionId = chatSessionId;
    return payload;
  }

  const issueKey = boundedNonEmpty(candidate.issueKey, MAX_TARGET_LENGTH);
  if (!issueKey) return null;
  payload.issueKey = issueKey;
  return payload;
}

/**
 * The server-relative destination for a clicked banner, or `null` when the
 * source workspace is unresolved. Chat replies open the session directly;
 * inbox items carry the `?issue=` selector.
 */
export function buildNotificationTargetPath(
  payload: Pick<NativeNotificationPayload, "slug" | "issueKey" | "chatSessionId">,
): string | null {
  if (!payload.slug) return null;
  const encodedSlug = encodeURIComponent(payload.slug);
  if (payload.chatSessionId) {
    return `/${encodedSlug}/chat?session=${encodeURIComponent(payload.chatSessionId)}`;
  }
  if (payload.issueKey) {
    return `/${encodedSlug}/inbox?issue=${encodeURIComponent(payload.issueKey)}`;
  }
  return null;
}

/**
 * Absolute, same-origin destination. The server URL keeps any deployment
 * subpath, so the target is built by concatenation rather than a root-relative
 * URL resolution.
 */
export function buildNotificationTargetUrl(
  payload: Pick<NativeNotificationPayload, "slug" | "issueKey" | "chatSessionId">,
  serverUrl: string,
): string | null {
  if (!serverUrl) return null;
  const targetPath = buildNotificationTargetPath(payload);
  if (!targetPath) return null;
  const base = serverUrl.replace(/\/+$/, "");
  const targetUrl = `${base}${targetPath}`;
  return isTrustedWebOrigin(targetUrl, serverUrl) ? targetUrl : null;
}

/** Strips a deployment base path (`https://host/bayclaw`) before segment parsing. */
function pathSegmentsInBase(atUrl: URL, serverUrl: string): string[] | null {
  const base = new URL(serverUrl);
  if (atUrl.origin !== base.origin) return null;
  const basePath = base.pathname.replace(/\/+$/, "");
  let pathname = atUrl.pathname;
  if (basePath && pathname.startsWith(`${basePath}/`)) {
    pathname = pathname.slice(basePath.length);
  } else if (basePath && pathname === basePath) {
    pathname = "/";
  }
  return pathname.split("/").filter(Boolean);
}

/**
 * The workspace slug of the page a content window is showing. Login, signup,
 * and other global routes are not workspaces even when they look like one.
 */
export function extractWorkspaceSlugFromUrl(
  currentUrl: string,
  serverUrl: string,
): string | null {
  if (!isTrustedWebOrigin(currentUrl, serverUrl)) return null;
  let url: URL;
  try {
    url = new URL(currentUrl);
  } catch {
    return null;
  }
  const segments = pathSegmentsInBase(url, serverUrl);
  const first = segments?.[0];
  if (!first) return null;
  if (GLOBAL_ROUTE_SEGMENTS.has(first)) return null;
  if (!WORKSPACE_SLUG_PATTERN.test(first)) return null;
  return first;
}

/**
 * True only when a foreground window already shows the banner's exact
 * destination. Inbox notifications never count as "already showing" while the
 * archived or snoozed filter is active, because the new item is not visible
 * in those views.
 */
export function isViewingNotificationDestination(
  currentUrl: string,
  payload: Pick<NativeNotificationPayload, "slug" | "issueKey" | "chatSessionId">,
  serverUrl: string,
): boolean {
  if (!isTrustedWebOrigin(currentUrl, serverUrl)) return false;
  const viewingSlug = extractWorkspaceSlugFromUrl(currentUrl, serverUrl);
  if (!viewingSlug) return false;
  if (payload.slug && viewingSlug !== payload.slug) return false;

  let url: URL;
  try {
    url = new URL(currentUrl);
  } catch {
    return false;
  }
  const segments = pathSegmentsInBase(url, serverUrl);
  const page = segments?.[1];
  if (!page) return false;

  if (payload.chatSessionId) {
    if (page !== "chat") return false;
    const session = url.searchParams.get("session");
    return !session || session === payload.chatSessionId;
  }

  if (page !== "inbox") return false;
  const view = url.searchParams.get("view");
  return view !== "archived" && view !== "snoozed";
}

/**
 * App-wide dedupe. Every window owns its own realtime socket, so without this
 * one inbox item would raise one banner per open window. A suppressed item is
 * still remembered, otherwise a second window's report could bypass the
 * suppression that the first window earned.
 */
export class NotificationGate {
  private readonly seenItemIds = new Set<string>();

  constructor(private readonly maxRememberedItems = 1_000) {}

  shouldShow(itemId: string, suppressedByActiveDestination: boolean): boolean {
    const normalizedItemId = itemId.trim();
    if (!normalizedItemId) return false;

    const alreadySeen = this.seenItemIds.has(normalizedItemId);
    if (alreadySeen) this.seenItemIds.delete(normalizedItemId);
    this.seenItemIds.add(normalizedItemId);

    while (this.seenItemIds.size > this.maxRememberedItems) {
      const oldest = this.seenItemIds.values().next().value;
      if (typeof oldest !== "string") break;
      this.seenItemIds.delete(oldest);
    }

    if (alreadySeen) return false;
    return !suppressedByActiveDestination;
  }

  reset(): void {
    this.seenItemIds.clear();
  }
}

/** Anything that is not a finite number degrades to a cleared badge. */
export function normalizeBadgeCount(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return 0;
  return Math.max(0, Math.floor(raw));
}

/** macOS dock badge text: no badge, the count, or the shared "99+" cap. */
export function formatDockBadge(count: number): string {
  const normalized = normalizeBadgeCount(count);
  if (normalized === 0) return "";
  if (normalized > 99) return "99+";
  return String(normalized);
}
