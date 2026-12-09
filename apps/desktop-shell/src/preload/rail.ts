import { contextBridge, ipcRenderer } from "electron";
import type { DesktopViewId, SettingsSectionId, ShellViewBadgeSummary } from "../shared/types";

const STATE_CHANGED_CHANNEL = "chrome:state-changed";

function isBadgeSummary(value: unknown): value is ShellViewBadgeSummary {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  if (
    candidate.tunnelEnabled !== undefined &&
    typeof candidate.tunnelEnabled !== "boolean"
  ) {
    return false;
  }
  if (
    candidate.networkTransport !== undefined &&
    (candidate.networkTransport === null ||
      typeof candidate.networkTransport !== "object")
  ) {
    return false;
  }
  return (
    (candidate.theme === undefined || candidate.theme === "light" || candidate.theme === "dark") &&
    (candidate.platform === undefined || typeof candidate.platform === "string") &&
    (candidate.isFullScreen === undefined || typeof candidate.isFullScreen === "boolean") &&
    typeof candidate.activeView === "string" &&
    typeof candidate.starEnabled === "boolean" &&
    typeof candidate.starState === "string" &&
    typeof candidate.bayclawUnread === "number" &&
    typeof candidate.starUnread === "number" &&
    typeof candidate.activeAgentCount === "number" &&
    typeof candidate.blockedAgentCount === "number"
  );
}

/**
 * The narrow bridge for the local navigation rail. The rail is served from a
 * private local file and never receives Node, Electron, or a remote origin.
 */
const shellChromeAPI = {
  getState: (): Promise<ShellViewBadgeSummary> => ipcRenderer.invoke("chrome:get-state"),
  onStateChanged: (callback: (state: ShellViewBadgeSummary) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: unknown): void => {
      if (isBadgeSummary(state)) callback(state);
    };
    ipcRenderer.on(STATE_CHANGED_CHANNEL, handler);
    return () => {
      ipcRenderer.removeListener(STATE_CHANGED_CHANNEL, handler);
    };
  },
  selectView: (view: DesktopViewId): Promise<void> =>
    ipcRenderer.invoke("chrome:select-view", view),
  openSettings: (section?: SettingsSectionId): Promise<void> =>
    ipcRenderer.invoke("chrome:open-settings", section),
  /** Opens team login when signed out, otherwise the unified-account settings. */
  openAccount: (): Promise<void> => ipcRenderer.invoke("chrome:open-account"),
};

contextBridge.exposeInMainWorld("shellChromeAPI", shellChromeAPI);
