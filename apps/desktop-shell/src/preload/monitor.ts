import { contextBridge, ipcRenderer } from "electron";
import type {
  LocalAgentRegistryFile,
  LocalRunSpecResult,
  ManualDispatchRequest,
  MonitorSnapshot,
} from "../shared/types";

const SNAPSHOT_CHANGED_CHANNEL = "monitor:snapshot-changed";
const SELECT_TASK_CHANNEL = "monitor:select-task";

interface ActionResult {
  ok: boolean;
  error?: string;
}

interface DispatchResult {
  ok: boolean;
  address?: string;
  error?: string;
}

/**
 * The narrow bridge for the local Agent monitor. Terminal output is untrusted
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
  /** Resolves to the terminal text; a failed read rejects with its message. */
  readOutput: async (address: string, lines?: number): Promise<string> => {
    const result = (await ipcRenderer.invoke(
      "monitor:read-output",
      address,
      lines,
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
  sendInput: (
    address: string,
    text: string,
    force?: boolean,
  ): Promise<ActionResult> =>
    ipcRenderer.invoke("monitor:send-input", address, text, force),
  sendKeys: (address: string, keys: string[]): Promise<ActionResult> =>
    ipcRenderer.invoke("monitor:send-keys", address, keys),
  interrupt: (address: string): Promise<ActionResult> =>
    ipcRenderer.invoke("monitor:interrupt", address),
  kill: (address: string): Promise<ActionResult> =>
    ipcRenderer.invoke("monitor:kill", address),
  removeTerminal: (address: string): Promise<ActionResult> =>
    ipcRenderer.invoke("monitor:remove-terminal", address),
  readSpec: (runId: string): Promise<LocalRunSpecResult> =>
    ipcRenderer.invoke("monitor:read-spec", runId),
  revealPath: (targetPath: string): Promise<ActionResult> =>
    ipcRenderer.invoke("monitor:reveal-path", targetPath),
  openInHerdr: (address: string): Promise<ActionResult> =>
    ipcRenderer.invoke("monitor:open-in-herdr", address),
  dispatchTask: (request: ManualDispatchRequest): Promise<DispatchResult> =>
    ipcRenderer.invoke("monitor:dispatch-task", request),
  refreshAgents: (): Promise<LocalAgentRegistryFile> =>
    ipcRenderer.invoke("monitor:refresh-agents"),
};

contextBridge.exposeInMainWorld("monitorAPI", monitorAPI);
