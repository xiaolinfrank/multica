import { contextBridge, ipcRenderer } from "electron";
import type {
  StarRuntimeInstallProgress,
  StarStatusSnapshot,
  UnifiedAuthSnapshot,
} from "../shared/types";

const CHANGED_CHANNEL = "star-status:changed";
const PROGRESS_CHANNEL = "star-status:progress";

interface StarStatusActionResult {
  ok: boolean;
  error?: string;
}

function isSnapshot(value: unknown): value is StarStatusSnapshot {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.status === "object" &&
    candidate.status !== null &&
    typeof candidate.install === "object" &&
    candidate.install !== null
  );
}

/**
 * The narrow bridge for the local `file://` Star status page. The main process
 * accepts these channels only when the sender is that exact view, so a remote
 * or loopback Star page can never reach them.
 */
const starStatusAPI = {
  getStatus: (): Promise<StarStatusSnapshot> =>
    ipcRenderer.invoke("star-status:get"),
  installRuntime: (): Promise<StarStatusActionResult> =>
    ipcRenderer.invoke("star-status:install"),
  attachExisting: (): Promise<StarStatusActionResult> =>
    ipcRenderer.invoke("star-status:attach"),
  useLocalRuntime: (): Promise<StarStatusActionResult> =>
    ipcRenderer.invoke("star-status:use-local"),
  retryStart: (): Promise<StarStatusActionResult> =>
    ipcRenderer.invoke("star-status:retry"),
  rollbackRuntime: (): Promise<StarStatusActionResult> =>
    ipcRenderer.invoke("star-status:rollback"),
  openBayClaw: (): Promise<void> => ipcRenderer.invoke("star-status:open-bayclaw"),
  openSettings: (): Promise<void> => ipcRenderer.invoke("star-status:open-settings"),
  getUnifiedAuthStatus: (): Promise<UnifiedAuthSnapshot> =>
    ipcRenderer.invoke("star-status:get-unified-auth"),
  syncUnifiedAuth: (): Promise<UnifiedAuthSnapshot> =>
    ipcRenderer.invoke("star-status:sync-unified-auth"),
  openTeamLogin: (): Promise<void> =>
    ipcRenderer.invoke("star-status:open-team-login"),
  onChanged: (callback: (snapshot: StarStatusSnapshot) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, snapshot: unknown): void => {
      if (isSnapshot(snapshot)) callback(snapshot);
    };
    ipcRenderer.on(CHANGED_CHANNEL, handler);
    return () => {
      ipcRenderer.removeListener(CHANGED_CHANNEL, handler);
    };
  },
  onProgress: (
    callback: (progress: StarRuntimeInstallProgress) => void,
  ): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, progress: unknown): void => {
      if (progress && typeof progress === "object") {
        callback(progress as StarRuntimeInstallProgress);
      }
    };
    ipcRenderer.on(PROGRESS_CHANNEL, handler);
    return () => {
      ipcRenderer.removeListener(PROGRESS_CHANNEL, handler);
    };
  },
};

contextBridge.exposeInMainWorld("starStatusAPI", starStatusAPI);
