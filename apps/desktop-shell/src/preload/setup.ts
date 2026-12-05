import { contextBridge, ipcRenderer } from "electron";
import type {
  DetectedHelixHelm,
  ShellConfig,
  StarRuntimeInstallProgress,
} from "../shared/types";

export interface SetupSaveResult {
  ok: boolean;
  error?: string;
}

export interface StarRuntimeCheckSummary {
  ok: boolean;
  status: string;
  currentVersion?: string | null;
  latestVersion?: string;
  version?: string;
  notes?: string;
  targetKey?: string;
  minShellVersion?: string;
  shellVersion?: string;
  canInstall?: boolean;
  canRollback?: boolean;
  error?: string;
}

export interface StarRuntimeActionResult {
  ok: boolean;
  error?: string;
}

const STAR_PROGRESS_CHANNEL = "shell:star-install-progress";

/**
 * Attached ONLY to the local settings BrowserWindow. The remote web window
 * never receives `shellSetupAPI`, so a served page cannot rewrite the server
 * URL or enable certificate trust.
 */
const shellSetupAPI = {
  getConfig: (): Promise<ShellConfig | null> => ipcRenderer.invoke("shell:setup-get"),
  saveConfig: (config: Partial<ShellConfig>): Promise<SetupSaveResult> =>
    ipcRenderer.invoke("shell:setup-save", config),
  detectStar: (): Promise<DetectedHelixHelm> =>
    ipcRenderer.invoke("shell:setup-detect-star"),
  checkStarRuntime: (): Promise<StarRuntimeCheckSummary> =>
    ipcRenderer.invoke("shell:setup-check-star"),
  installStarRuntime: (): Promise<StarRuntimeActionResult> =>
    ipcRenderer.invoke("shell:setup-install-star"),
  rollbackStarRuntime: (): Promise<StarRuntimeActionResult> =>
    ipcRenderer.invoke("shell:setup-rollback-star"),
  onStarInstallProgress: (
    callback: (progress: StarRuntimeInstallProgress) => void,
  ): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, progress: unknown): void => {
      if (progress && typeof progress === "object") {
        callback(progress as StarRuntimeInstallProgress);
      }
    };
    ipcRenderer.on(STAR_PROGRESS_CHANNEL, handler);
    return () => {
      ipcRenderer.removeListener(STAR_PROGRESS_CHANNEL, handler);
    };
  },
};

contextBridge.exposeInMainWorld("shellSetupAPI", shellSetupAPI);
