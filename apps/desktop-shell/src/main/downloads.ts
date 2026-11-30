import path from "node:path";
import type { Session, WebContents } from "electron";
import { isSameServerOrigin } from "../shared/url-protocol";
import { isSafeExternalUrl } from "./window-security";

const CONTROL_CHARACTERS = /\p{Cc}/u;
const CONTROL_CHARACTERS_GLOBAL = /\p{Cc}/gu;

/**
 * Accepts the URLs the web UI can legitimately hand to the native download
 * path and rejects everything else:
 *
 * - Root-relative proxy URLs (`/api/attachments/<id>/signed-download?...`) that
 *   `resolvePublicFileUrl` leaves site-relative when the API base URL is empty,
 *   resolved against the configured server and re-checked for same origin.
 * - Absolute `http(s)` URLs: same-origin endpoints, and the cross-origin S3 /
 *   CloudFront presigned links storage modes mint.
 *
 * `file:`, `smb:`, `javascript:`, `data:`, `bayclaw-open:`, `ftp:`, and bare
 * relative paths never pass.
 */
export function resolveDownloadUrl(rawUrl: unknown, serverUrl: string): string | null {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (CONTROL_CHARACTERS.test(trimmed)) return null;
  if (typeof serverUrl !== "string" || !isSafeExternalUrl(serverUrl)) return null;

  if (trimmed.startsWith("/")) {
    // Protocol-relative (`//host/path`) would swap the authority; backslashes
    // are normalized to slashes by the URL parser, so the same-origin check
    // below catches `/\host/path` as well.
    if (trimmed.startsWith("//")) return null;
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
  try {
    return new URL(trimmed).toString();
  } catch {
    return null;
  }
}

/** The only place allowed to call `webContents.downloadURL`. */
export function downloadUrlSafely(
  webContents: Pick<WebContents, "downloadURL">,
  rawUrl: unknown,
  serverUrl: string,
): string | null {
  const resolved = resolveDownloadUrl(rawUrl, serverUrl);
  if (!resolved) return null;
  webContents.downloadURL(resolved);
  return resolved;
}

/**
 * Suggests a filename inside the user's Downloads folder. Path components and
 * control characters are stripped so a server-supplied name cannot redirect the
 * save dialog outside that folder.
 */
export function buildDefaultDownloadPath(
  downloadsDir: string,
  rawFilename: string,
): string {
  const cleaned =
    typeof rawFilename === "string"
      ? rawFilename.replace(CONTROL_CHARACTERS_GLOBAL, "").replace(/\\/g, "/")
      : "";
  const base = path.basename(cleaned).trim();
  if (!base || base === "." || base === "..") {
    return path.join(downloadsDir, "download");
  }
  return path.join(downloadsDir, base);
}

export type DownloadSession = Pick<Session, "on">;

const sessionsWithDownloadHandler = new WeakSet<DownloadSession>();

/**
 * Pre-fills the save dialog with a safe default path. Registered once per
 * session: every window created afterwards shares it.
 */
export function installDownloadHandler(
  session: DownloadSession,
  getDownloadsDir: () => string,
): void {
  if (sessionsWithDownloadHandler.has(session)) return;
  sessionsWithDownloadHandler.add(session);

  session.on("will-download", (_event, item) => {
    item.setSaveDialogOptions({
      defaultPath: buildDefaultDownloadPath(getDownloadsDir(), item.getFilename()),
    });
  });
}
