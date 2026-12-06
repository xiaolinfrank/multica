import { contextBridge, ipcRenderer } from "electron";
import type { LocalRunSpecResult, MonitorSnapshot } from "../shared/types";

const SNAPSHOT_CHANGED_CHANNEL = "drawer:snapshot-changed";
const SELECT_TASK_CHANNEL = "drawer:select-task";

interface ActionResult {
  ok: boolean;
  error?: string;
}

interface ReadOutputResult {
  ok: boolean;
  output: string;
  error?: string;
}

/**
 * Narrow bridge for the Layer 2 right-side live execution drawer.
 * Served from a private local file; terminal output is untrusted text and is
 * rendered strictly via `textContent`.
 */
const drawerAPI = {
  getSnapshot: (): Promise<MonitorSnapshot> =>
    ipcRenderer.invoke("drawer:get-snapshot"),
  onSnapshotChanged: (
    callback: (snapshot: MonitorSnapshot) => void,
  ): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, snapshot: unknown): void => {
      if (snapshot && typeof snapshot === "object") {
        callback(snapshot as MonitorSnapshot);
      }
    };
    ipcRenderer.on(SNAPSHOT_CHANGED_CHANNEL, handler);
    return () => {
      ipcRenderer.removeListener(SNAPSHOT_CHANGED_CHANNEL, handler);
    };
  },
  onSelectTask: (callback: (address: string) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, address: unknown): void => {
      if (typeof address === "string" && address) {
        callback(address);
      }
    };
    ipcRenderer.on(SELECT_TASK_CHANNEL, handler);
    return () => {
      ipcRenderer.removeListener(SELECT_TASK_CHANNEL, handler);
    };
  },
  readOutput: (address: string, lines?: number): Promise<ReadOutputResult> =>
    ipcRenderer.invoke("drawer:read-output", address, lines),
  sendInput: (
    address: string,
    text: string,
    force?: boolean,
  ): Promise<ActionResult> =>
    ipcRenderer.invoke("drawer:send-input", address, text, force),
  sendKeys: (address: string, keys: string[]): Promise<ActionResult> =>
    ipcRenderer.invoke("drawer:send-keys", address, keys),
  interrupt: (address: string): Promise<ActionResult> =>
    ipcRenderer.invoke("drawer:interrupt", address),
  kill: (address: string): Promise<ActionResult> =>
    ipcRenderer.invoke("drawer:kill", address),
  readSpec: (runId: string): Promise<LocalRunSpecResult> =>
    ipcRenderer.invoke("drawer:read-spec", runId),
  revealPath: (targetPath: string): Promise<ActionResult> =>
    ipcRenderer.invoke("drawer:reveal-path", targetPath),
  openInHerdr: (address: string): Promise<ActionResult> =>
    ipcRenderer.invoke("drawer:open-in-herdr", address),
  expandToMonitor: (address?: string): Promise<void> =>
    ipcRenderer.invoke("drawer:expand-to-monitor", address),
  close: (): Promise<void> => ipcRenderer.invoke("drawer:close"),
};

contextBridge.exposeInMainWorld("drawerAPI", drawerAPI);
