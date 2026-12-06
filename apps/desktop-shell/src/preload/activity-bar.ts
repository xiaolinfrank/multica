import { contextBridge, ipcRenderer } from "electron";
import type { ActivityBarSnapshot } from "../shared/types";

const SNAPSHOT_CHANGED_CHANNEL = "activity-bar:snapshot-changed";

/**
 * Narrow bridge for the Layer 1 global bottom activity bar. Served from a
 * private local file; cannot reach remote origins or raw filesystem/shell APIs.
 */
const activityBarAPI = {
  getSnapshot: (): Promise<ActivityBarSnapshot> =>
    ipcRenderer.invoke("activity-bar:get-snapshot"),
  onSnapshotChanged: (
    callback: (snapshot: ActivityBarSnapshot) => void,
  ): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, snapshot: unknown): void => {
      if (snapshot && typeof snapshot === "object") {
        callback(snapshot as ActivityBarSnapshot);
      }
    };
    ipcRenderer.on(SNAPSHOT_CHANGED_CHANNEL, handler);
    return () => {
      ipcRenderer.removeListener(SNAPSHOT_CHANGED_CHANNEL, handler);
    };
  },
  toggleDrawer: (address?: string): Promise<void> =>
    ipcRenderer.invoke("activity-bar:toggle-drawer", address),
  openMonitor: (address?: string): Promise<void> =>
    ipcRenderer.invoke("activity-bar:open-monitor", address),
  dismiss: (): Promise<void> => ipcRenderer.invoke("activity-bar:dismiss"),
};

contextBridge.exposeInMainWorld("activityBarAPI", activityBarAPI);
