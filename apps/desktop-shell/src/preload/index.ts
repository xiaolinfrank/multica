/// <reference lib="dom" />

import { contextBridge, ipcRenderer } from "electron";
import type {
  ShellChromeTheme,
  InboxOpenPayload,
  NativeNotificationPayload,
  OpenLocalPathOptions,
  OpenLocalPathResult,
  OpenTabOptions,
  ShellInfo,
} from "../shared/types";

const FOREGROUND_CHANGED_CHANNEL = "shell:window-foreground-changed";
const INBOX_OPEN_CHANNEL = "shell:inbox-open";
const NAVIGATE_PATH_CHANNEL = "shell:navigate-path";

/**
 * The web UI is told the inbox listener is live only while at least one
 * subscriber exists. A preload can be re-evaluated on reload, so the main
 * process clears this per cross-document navigation as well.
 */
let inboxOpenSubscribers = 0;
let navigatePathSubscribers = 0;

function setInboxOpenReady(ready: boolean): void {
  ipcRenderer.send("shell:inbox-open-ready", ready);
}

function setNavigatePathReady(ready: boolean): void {
  ipcRenderer.send("shell:navigate-path-ready", ready);
}

/**
 * The only bridge the remote web UI gets. Everything is a narrow invoke into a
 * main-process handler that re-validates the sender origin; no Node primitive,
 * no filesystem handle, and no Electron object crosses this boundary.
 */
const desktopAPI = {
  /** Distinguishes the remote-loading web shell from the full multi-tab Electron app. */
  shellKind: "thin" as const,
  openLocalPath: (
    targetPath: string,
    options?: OpenLocalPathOptions,
  ): Promise<OpenLocalPathResult> =>
    ipcRenderer.invoke("shell:open-local-path", targetPath, options),
  openExternal: (url: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke("shell:open-external", url),
  openTab: (targetPath: string, options?: OpenTabOptions): void => {
    ipcRenderer.send("shell:open-tab", targetPath, options);
  },
  getShellInfo: (): Promise<ShellInfo> => ipcRenderer.invoke("shell:get-info"),
  /** Starts a native download for an attachment URL the server minted. */
  downloadURL: (url: string): Promise<void> =>
    ipcRenderer.invoke("shell:download-url", url),
  /**
   * Raises a native OS banner for a new inbox item or chat reply. The main
   * process owns focus gating, app-wide dedupe, and click routing.
   */
  showNotification: (payload: NativeNotificationPayload): void => {
    ipcRenderer.send("shell:show-notification", payload);
  },
  /** Mirrors the unread total onto the dock/taskbar badge and tray. */
  setUnreadBadge: (count: number): void => {
    ipcRenderer.send("shell:set-unread-badge", count);
  },
  /** Whether this window is actually in front of the user right now. */
  getWindowForeground: (): Promise<boolean> =>
    ipcRenderer.invoke("shell:get-window-foreground"),
  onWindowForegroundChanged: (callback: (foreground: boolean) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, foreground: unknown): void => {
      if (typeof foreground === "boolean") callback(foreground);
    };
    ipcRenderer.on(FOREGROUND_CHANGED_CHANNEL, handler);
    return () => {
      ipcRenderer.removeListener(FOREGROUND_CHANGED_CHANNEL, handler);
    };
  },
  /**
   * Subscribes to inbox/chat navigation from a clicked OS notification. The
   * first subscriber announces readiness so the main process can prefer in-app
   * navigation over a full page load.
   */
  onInboxOpen: (callback: (payload: InboxOpenPayload) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: unknown): void => {
      if (!payload || typeof payload !== "object") return;
      const candidate = payload as Record<string, unknown>;
      if (typeof candidate.slug !== "string") return;
      if (typeof candidate.itemId !== "string") return;
      const result: InboxOpenPayload = {
        slug: candidate.slug,
        itemId: candidate.itemId,
      };
      if (typeof candidate.issueKey === "string") result.issueKey = candidate.issueKey;
      if (typeof candidate.chatSessionId === "string") {
        result.chatSessionId = candidate.chatSessionId;
      }
      callback(result);
    };

    inboxOpenSubscribers += 1;
    if (inboxOpenSubscribers === 1) setInboxOpenReady(true);
    ipcRenderer.on(INBOX_OPEN_CHANNEL, handler);

    let subscribed = true;
    return () => {
      if (!subscribed) return;
      subscribed = false;
      ipcRenderer.removeListener(INBOX_OPEN_CHANNEL, handler);
      inboxOpenSubscribers -= 1;
      if (inboxOpenSubscribers === 0) setInboxOpenReady(false);
    };
  },
  /**
   * Subscribes to in-app route navigation handed off via `bayclaw-open://navigate`.
   * Mirrors `onInboxOpen` so external link handoffs reuse the live SPA router
   * without triggering a full document reload.
   */
  onNavigatePath: (callback: (path: string) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, targetPath: unknown): void => {
      if (typeof targetPath === "string" && targetPath.startsWith("/")) {
        callback(targetPath);
      }
    };

    navigatePathSubscribers += 1;
    if (navigatePathSubscribers === 1) setNavigatePathReady(true);
    ipcRenderer.on(NAVIGATE_PATH_CHANNEL, handler);

    let subscribed = true;
    return () => {
      if (!subscribed) return;
      subscribed = false;
      ipcRenderer.removeListener(NAVIGATE_PATH_CHANNEL, handler);
      navigatePathSubscribers -= 1;
      if (navigatePathSubscribers === 0) setNavigatePathReady(false);
    };
  },
};

contextBridge.exposeInMainWorld("desktopAPI", desktopAPI);

// Keep in sync with main/shell-theme.ts. Sandboxed preloads cannot import it.
function observeContentTheme(report: (theme: ShellChromeTheme) => void): void {
  const media = window.matchMedia("(prefers-color-scheme: dark)");
  let lastTheme: ShellChromeTheme | undefined;

  const start = (): void => {
    const root = document.documentElement;
    const update = (): void => {
      const theme = root.getAttribute("data-theme");
      const explicitLight = theme === "light" || root.classList.contains("theme-light");
      const explicitDark = theme === "dark" || root.classList.contains("dark") ||
        root.classList.contains("theme-dark");
      const next = !explicitLight && (explicitDark || media.matches) ? "dark" : "light";
      if (next === lastTheme) return;
      lastTheme = next;
      report(next);
    };

    new MutationObserver(update).observe(root, {
      attributeFilter: ["class", "data-theme"],
    });
    media.addEventListener("change", update);
    update();
  };

  if (document.documentElement) start();
  else document.addEventListener("DOMContentLoaded", start, { once: true });
}

observeContentTheme((theme) => ipcRenderer.send("shell:report-theme", theme));
