import { contextBridge, ipcRenderer } from "electron";
import type {
  LocalAgentRegistryFile,
  StarCliLinkStatus,
  StarRuntimeStatus,
} from "../shared/types";

/**
 * The bridge attached only to the Star (HelixHelm) view. Star may open a
 * same-window team link or raise a native banner, but it can never reach the
 * rail, monitor, settings, or filesystem bridges.
 */
const starDesktopAPI = {
  shellKind: "bayclaw-unified" as const,
  openTeamUrl: (url: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke("star:open-team-url", url),
  openTeamPath: (relativePath: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke("star:open-team-path", relativePath),
  getStarStatus: (): Promise<StarRuntimeStatus> =>
    ipcRenderer.invoke("star:get-status"),
  getLocalAgents: (): Promise<LocalAgentRegistryFile | null> =>
    ipcRenderer.invoke("star:get-local-agents"),
  showNotification: (payload: { id: string; title: string; body: string }): void => {
    ipcRenderer.send("star:show-notification", payload);
  },
  setUnreadBadge: (count: number): void => {
    ipcRenderer.send("star:set-unread-badge", count);
  },
  getCliLinkStatus: (): Promise<StarCliLinkStatus | null> =>
    ipcRenderer.invoke("star:get-cli-link-status"),
  linkTeamCli: (): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke("star:link-team-cli"),
};

contextBridge.exposeInMainWorld("starDesktopAPI", starDesktopAPI);
