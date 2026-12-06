import { contextBridge, ipcRenderer } from "electron";
import type {
  LocalAgentRegistryFile,
  LocalRunSpecResult,
  ManualDispatchRequest,
  MonitorSnapshot,
  StarCliLinkStatus,
  StarLocalAgentCardSummary,
  StarRuntimeStatus,
  UnifiedAuthSnapshot,
} from "../shared/types";

const LOCAL_AGENT_CARDS_CHANGED_CHANNEL = "star:local-agent-cards-changed";
const LOCAL_AGENTS_SNAPSHOT_CHANGED_CHANNEL = "star:local-agents-snapshot-changed";
const LOCAL_AGENTS_OPEN_DRAWER_CHANNEL = "star:local-agents-open-drawer";
const LOCAL_AGENTS_OPEN_PAGE_CHANNEL = "star:local-agents-open-page";

/**
 * The bridge attached only to the Star (HelixHelm) view. Star may open a
 * same-window team link, inspect narrow local-agent card summaries, operate the
 * sender-verified local-agents bridge on loopback Star origins, or raise a
 * native banner, while never reaching rail, settings, or arbitrary filesystem
 * bridges.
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
  localAgents: {
    getSnapshot: (): Promise<MonitorSnapshot> =>
      ipcRenderer.invoke("star:local-agents-get-snapshot"),
    onSnapshotChanged: (
      cb: (snapshot: MonitorSnapshot) => void,
    ): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, snapshot: unknown): void => {
        if (snapshot && typeof snapshot === "object") {
          cb(snapshot as MonitorSnapshot);
        }
      };
      ipcRenderer.on(LOCAL_AGENTS_SNAPSHOT_CHANGED_CHANNEL, handler);
      return () => {
        ipcRenderer.removeListener(LOCAL_AGENTS_SNAPSHOT_CHANGED_CHANNEL, handler);
      };
    },
    onOpenDrawer: (cb: (address: string) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, address: unknown): void => {
        if (typeof address === "string") {
          cb(address);
        }
      };
      ipcRenderer.on(LOCAL_AGENTS_OPEN_DRAWER_CHANNEL, handler);
      return () => {
        ipcRenderer.removeListener(LOCAL_AGENTS_OPEN_DRAWER_CHANNEL, handler);
      };
    },
    onOpenPage: (cb: (address?: string) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, address: unknown): void => {
        cb(typeof address === "string" && address ? address : undefined);
      };
      ipcRenderer.on(LOCAL_AGENTS_OPEN_PAGE_CHANNEL, handler);
      return () => {
        ipcRenderer.removeListener(LOCAL_AGENTS_OPEN_PAGE_CHANNEL, handler);
      };
    },
    readOutput: (
      address: string,
      lines?: number,
    ): Promise<{ ok: boolean; output: string; error?: string }> =>
      ipcRenderer.invoke("star:local-agents-read-output", address, lines),
    sendInput: (
      address: string,
      text: string,
      force?: boolean,
    ): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke("star:local-agents-send-input", address, text, force),
    sendKeys: (
      address: string,
      keys: string[],
    ): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke("star:local-agents-send-keys", address, keys),
    interrupt: (address: string): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke("star:local-agents-interrupt", address),
    kill: (address: string): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke("star:local-agents-kill", address),
    removeTerminal: (address: string): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke("star:local-agents-remove-terminal", address),
    readSpec: (runId: string): Promise<LocalRunSpecResult> =>
      ipcRenderer.invoke("star:local-agents-read-spec", runId),
    revealPath: (targetPath: string): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke("star:local-agents-reveal-path", targetPath),
    openInHerdr: (address: string): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke("star:local-agents-open-in-herdr", address),
    dispatchTask: (
      req: ManualDispatchRequest,
    ): Promise<{ ok: boolean; address?: string; error?: string }> =>
      ipcRenderer.invoke("star:local-agents-dispatch-task", req),
    refreshAgents: (): Promise<LocalAgentRegistryFile | null> =>
      ipcRenderer.invoke("star:local-agents-refresh-agents"),
  },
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
