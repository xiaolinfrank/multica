import { contextBridge, ipcRenderer } from "electron";
import type { LocalAgentRegistryFile, MonitorSnapshot } from "../shared/types";

const SNAPSHOT_CHANGED_CHANNEL = "monitor:snapshot-changed";

interface ActionResult {
  ok: boolean;
  error?: string;
}

/**
 * The narrow bridge for the local Agent monitor. terminal output is untrusted
 * screen text, so the renderer writes it with `textContent` only.
 */
const monitorAPI = {
  getSnapshot: (): Promise<MonitorSnapshot> => ipcRenderer.invoke("monitor:get-snapshot"),
  onSnapshotChanged: (callback: (snapshot: MonitorSnapshot) => void): (() => void) => {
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
  /** Resolves to the terminal text; a failed read rejects with its message. */
  readOutput: async (address: string): Promise<string> => {
    const result = (await ipcRenderer.invoke(
      "monitor:read-output",
      address,
    )) as unknown;
    if (typeof result === "string") return result;
    if (result && typeof result === "object") {
      const record = result as Record<string, unknown>;
      if (record.ok === false) {
        throw new Error(
          typeof record.error === "string" && record.error
            ? record.error
            : "Could not read terminal output.",
        );
      }
      if (typeof record.output === "string") return record.output;
    }
    return "";
  },
  interrupt: (address: string): Promise<ActionResult> =>
    ipcRenderer.invoke("monitor:interrupt", address),
  kill: (address: string): Promise<ActionResult> =>
    ipcRenderer.invoke("monitor:kill", address),
  openInHerdr: (address: string): Promise<ActionResult> =>
    ipcRenderer.invoke("monitor:open-in-herdr", address),
  refreshAgents: (): Promise<LocalAgentRegistryFile> =>
    ipcRenderer.invoke("monitor:refresh-agents"),
};

contextBridge.exposeInMainWorld("monitorAPI", monitorAPI);
