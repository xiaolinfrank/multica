import path from "node:path";
import type { MenuItemConstructorOptions } from "electron";

/**
 * System tray icon, tooltip, and menu. The menu is a pure template so it can be
 * unit-tested without constructing a real `Tray`.
 */

const MAX_BADGE_DISPLAY = 99;

function normalizeUnreadCount(unreadCount: number): number {
  if (!Number.isFinite(unreadCount)) return 0;
  return Math.max(0, Math.floor(unreadCount));
}

function unreadSuffix(unreadCount: number): string {
  const count = normalizeUnreadCount(unreadCount);
  if (count === 0) return "";
  if (count > MAX_BADGE_DISPLAY) return " (99+)";
  return ` (${count})`;
}

/** macOS uses the monochrome template image so the system can tint it. */
export function resolveTrayIconPath(
  platform: NodeJS.Platform,
  assetsDir: string,
): string {
  const fileName = platform === "darwin" ? "tray-iconTemplate.png" : "tray-icon.png";
  return path.join(assetsDir, "tray", fileName);
}

/** `BayClaw`, `BayClaw (3 unread)`, or `BayClaw (99+ unread)`. */
export function formatTrayTooltip(appName: string, unreadCount: number): string {
  const count = normalizeUnreadCount(unreadCount);
  if (count === 0) return appName;
  if (count > MAX_BADGE_DISPLAY) return `${appName} (99+ unread)`;
  return `${appName} (${count} unread)`;
}

/** `Open Inbox`, `Open Inbox (3)`, or `Open Inbox (99+)`. */
export function formatInboxMenuLabel(unreadCount: number): string {
  return `Open Inbox${unreadSuffix(unreadCount)}`;
}

export interface TrayMenuActions {
  openApp: () => void;
  openInbox: () => void;
  checkForUpdates: () => void;
  openServerSettings: () => void;
  quit: () => void;
}

export interface BuildTrayMenuOptions {
  appName: string;
  unreadCount: number;
  /** The inbox entry is meaningless before a server is configured. */
  configured: boolean;
  /** Latest update version discovered silently in the background, if any. */
  availableUpdateVersion?: string | null;
  actions: TrayMenuActions;
}

export function formatUpdateMenuLabel(
  availableUpdateVersion: string | null | undefined,
): string {
  const version = availableUpdateVersion?.trim();
  return version ? `Update Available (v${version})…` : "Check for Updates…";
}

export function buildTrayMenuTemplate(
  options: BuildTrayMenuOptions,
): MenuItemConstructorOptions[] {
  const { appName, unreadCount, configured, availableUpdateVersion, actions } = options;
  return [
    { label: `Open ${appName}`, click: () => actions.openApp() },
    {
      label: formatInboxMenuLabel(unreadCount),
      enabled: configured,
      click: () => actions.openInbox(),
    },
    { type: "separator" },
    {
      label: formatUpdateMenuLabel(availableUpdateVersion),
      click: () => actions.checkForUpdates(),
    },
    { label: "Server Settings…", click: () => actions.openServerSettings() },
    { type: "separator" },
    { label: `Quit ${appName}`, click: () => actions.quit() },
  ];
}
