import type { Session } from "electron";
import { isTrustedWebOrigin } from "./window-security";

/**
 * The only web capabilities the remote UI may use. Everything a page can ask
 * for beyond this — camera, microphone, location, USB, serial, file system
 * access, display capture — is refused, so a compromised or misconfigured page
 * cannot reach the desktop's hardware.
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
  const serverUrl = input.serverUrl;
  if (!serverUrl) return false;
  if (!ALLOWED_PERMISSIONS.has(input.permission)) return false;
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

interface PermissionSessionState {
  getServerUrl: () => string | null;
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
 * server origin. Safe to call repeatedly: a second call only swaps the
 * configuration getter.
 */
export function installSessionPermissionHandlers(
  session: PermissionSession,
  getServerUrl: () => string | null,
): void {
  const existing = sessionStates.get(session);
  if (existing) {
    existing.getServerUrl = getServerUrl;
    return;
  }

  const state: PermissionSessionState = { getServerUrl };
  sessionStates.set(session, state);

  session.setPermissionCheckHandler(
    (_webContents, permission, requestingOrigin, details) =>
      isPermissionAllowedForOrigin({
        permission,
        requestingUrlOrOrigin: requestingOrigin || details.securityOrigin,
        embeddingOrigin: details.embeddingOrigin,
        serverUrl: state.getServerUrl(),
      }),
  );

  session.setPermissionRequestHandler(
    (webContents, permission, callback, details) => {
      const requesting = details.requestingUrl || webContents.getURL();
      callback(
        isPermissionAllowedForOrigin({
          permission,
          requestingUrlOrOrigin: requesting,
          serverUrl: state.getServerUrl(),
        }),
      );
    },
  );
}
