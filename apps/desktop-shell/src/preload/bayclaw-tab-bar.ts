import { contextBridge, ipcRenderer } from "electron";
import type { BayClawTabBarState } from "../shared/types";

const STATE_CHANGED_CHANNEL = "bayclaw-tabs:state-changed";

function isTabBarState(value: unknown): value is BayClawTabBarState {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    Array.isArray(candidate.tabs) &&
    (candidate.activeTabId === null || typeof candidate.activeTabId === "string") &&
    typeof candidate.canGoBack === "boolean" &&
    typeof candidate.canGoForward === "boolean" &&
    typeof candidate.canReopenClosed === "boolean" &&
    (candidate.theme === undefined || candidate.theme === "light" || candidate.theme === "dark") &&
    (candidate.trafficLightInset === undefined || typeof candidate.trafficLightInset === "boolean")
  );
}

/**
 * Narrow bridge for the BayClaw multi-tab bar view. Served from a private
 * local HTML file; never exposes Node, Electron, or remote origin primitives.
 */
const bayclawTabBarAPI = {
  getState: (): Promise<BayClawTabBarState> =>
    ipcRenderer.invoke("bayclaw-tabs:get-state"),
  onStateChanged: (cb: (state: BayClawTabBarState) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: unknown): void => {
      if (isTabBarState(state)) cb(state);
    };
    ipcRenderer.on(STATE_CHANGED_CHANNEL, handler);
    return () => {
      ipcRenderer.removeListener(STATE_CHANGED_CHANNEL, handler);
    };
  },
  activateTab: (tabId: string): void => {
    ipcRenderer.send("bayclaw-tabs:activate", tabId);
  },
  closeTab: (tabId: string): void => {
    ipcRenderer.send("bayclaw-tabs:close", tabId);
  },
  newTab: (): void => {
    ipcRenderer.send("bayclaw-tabs:new");
  },
  moveTab: (tabId: string, toIndex: number): void => {
    ipcRenderer.send("bayclaw-tabs:move", tabId, toIndex);
  },
  openTabContextMenu: (tabId: string): void => {
    ipcRenderer.send("bayclaw-tabs:context-menu", tabId);
  },
  goBack: (): void => {
    ipcRenderer.send("bayclaw-tabs:go-back");
  },
  goForward: (): void => {
    ipcRenderer.send("bayclaw-tabs:go-forward");
  },
  reload: (): void => {
    ipcRenderer.send("bayclaw-tabs:reload");
  },
};

contextBridge.exposeInMainWorld("bayclawTabBarAPI", bayclawTabBarAPI);
