import type { Session } from "electron";
import { isTrustedWebOrigin } from "./window-security";

/**
 * Web capabilities available to trusted remote content by default. The Star
 * view additionally allows microphone-only capture. Camera, display capture,
 * and other capabilities outside this policy are denied.
 */
export const ALLOWED_PERMISSIONS: ReadonlySet<string> = new Set([
  "notifications",
  "clipboard-read",
  "clipboard-sanitized-write",
  "fullscreen",
]);

export interface PermissionCheckInput {
  permission: string;
  /** Origin (or full URL) of the frame asking for the permission. */
  requestingUrlOrOrigin: string | null | undefined;
  serverUrl: string | null | undefined;
  /**
   * Origin of the embedding frame, when the request comes from inside an
   * iframe. Chromium reports it separately from the requesting origin.
   */
  embeddingOrigin?: string | null;
}

/**
 * Grants a permission only for an allowlisted capability, only to the
 * configured server origin, and only when any embedding frame is that same
 * server. An empty or unparsable configuration denies everything.
 */
export function isPermissionAllowedForOrigin(input: PermissionCheckInput): boolean {
  return ALLOWED_PERMISSIONS.has(input.permission) && isPermissionOriginTrusted(input);
}

function isPermissionOriginTrusted(input: Omit<PermissionCheckInput, "permission">): boolean {
  const serverUrl = input.serverUrl;
  if (!serverUrl) return false;
  if (!isTrustedWebOrigin(input.requestingUrlOrOrigin, serverUrl)) return false;

  if (
    typeof input.embeddingOrigin === "string" &&
    input.embeddingOrigin.trim() !== "" &&
    !isTrustedWebOrigin(input.embeddingOrigin, serverUrl)
  ) {
    return false;
  }

  return true;
}

interface PermissionSessionOptions {
  allowAudioCapture?: boolean;
  allowWebContents?: (contents: Electron.WebContents | null) => boolean;
}

interface PermissionSessionState {
  getServerUrl: () => string | null;
  allowAudioCapture: boolean;
  allowWebContents: PermissionSessionOptions["allowWebContents"];
}

export type PermissionSession = Pick<
  Session,
  "setPermissionCheckHandler" | "setPermissionRequestHandler"
>;

/**
 * Indirection per session so a window created before the server URL is known
 * (or after it changes in Server Settings) always reads the live value while
 * the Chromium handlers stay registered exactly once.
 */
const sessionStates = new WeakMap<PermissionSession, PermissionSessionState>();

/**
 * Scopes every permission check and request on `session` to the configured
 * server origin. Reinstalling updates the getter and capture policy in place.
 */
export function installSessionPermissionHandlers(
  session: PermissionSession,
  getServerUrl: () => string | null,
  { allowAudioCapture = false, allowWebContents }: PermissionSessionOptions = {},
): void {
  const existing = sessionStates.get(session);
  if (existing) {
    existing.getServerUrl = getServerUrl;
    existing.allowAudioCapture = allowAudioCapture;
    existing.allowWebContents = allowWebContents;
    return;
  }

  const state: PermissionSessionState = { getServerUrl, allowAudioCapture, allowWebContents };
  sessionStates.set(session, state);

  session.setPermissionCheckHandler(
    (webContents, permission, requestingOrigin, details) => {
      if (state.allowWebContents?.(webContents) === false) return false;
      const allowed = permission === "media"
        ? state.allowAudioCapture && details.mediaType === "audio"
        : ALLOWED_PERMISSIONS.has(permission);
      return allowed && isPermissionOriginTrusted({
        requestingUrlOrOrigin: requestingOrigin || details.securityOrigin,
        embeddingOrigin: details.embeddingOrigin,
        serverUrl: state.getServerUrl(),
      });
    },
  );

  session.setPermissionRequestHandler(
    (webContents, permission, callback, details) => {
      if (state.allowWebContents?.(webContents) === false) {
        callback(false);
        return;
      }
      const mediaTypes = "mediaTypes" in details ? details.mediaTypes : undefined;
      const allowed = permission === "media"
        ? state.allowAudioCapture &&
          mediaTypes !== undefined &&
          mediaTypes.length > 0 &&
          mediaTypes.every((type) => type === "audio")
        : ALLOWED_PERMISSIONS.has(permission);
      callback(
        allowed && isPermissionOriginTrusted({
          requestingUrlOrOrigin: details.requestingUrl || webContents.getURL(),
          serverUrl: state.getServerUrl(),
        }),
      );
    },
  );
}
