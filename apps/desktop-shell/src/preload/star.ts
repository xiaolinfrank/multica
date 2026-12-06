import { contextBridge, ipcRenderer } from "electron";
import type {
  LocalAgentRegistryFile,
  StarCliLinkStatus,
  StarLocalAgentCardSummary,
  StarRuntimeStatus,
  UnifiedAuthSnapshot,
} from "../shared/types";

const LOCAL_AGENT_CARDS_CHANGED_CHANNEL = "star:local-agent-cards-changed";

/**
 * The bridge attached only to the Star (HelixHelm) view. Star may open a
 * same-window team link, inspect narrow local-agent card summaries, or raise a
 * native banner, but it can never reach the rail, monitor, settings, or
 * filesystem bridges.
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
  getLocalAgentCards: (): Promise<StarLocalAgentCardSummary[]> =>
    ipcRenderer.invoke("star:get-local-agent-cards"),
  onLocalAgentCardsChanged: (
    callback: (cards: StarLocalAgentCardSummary[]) => void,
  ): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, cards: unknown): void => {
      if (Array.isArray(cards)) {
        callback(cards as StarLocalAgentCardSummary[]);
      }
    };
    ipcRenderer.on(LOCAL_AGENT_CARDS_CHANGED_CHANNEL, handler);
    return () => {
      ipcRenderer.removeListener(LOCAL_AGENT_CARDS_CHANGED_CHANNEL, handler);
    };
  },
  openLocalAgentDrawer: (addressOrName: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke("star:open-local-agent-drawer", addressOrName),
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
  getUnifiedAuthStatus: (): Promise<UnifiedAuthSnapshot | null> =>
    ipcRenderer.invoke("star:get-unified-auth"),
  syncUnifiedAuth: (): Promise<UnifiedAuthSnapshot | null> =>
    ipcRenderer.invoke("star:sync-unified-auth"),
  openTeamLogin: (): Promise<void> => ipcRenderer.invoke("star:open-team-login"),
};

contextBridge.exposeInMainWorld("starDesktopAPI", starDesktopAPI);
