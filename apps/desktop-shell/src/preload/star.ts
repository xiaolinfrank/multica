/// <reference lib="dom" />

import { contextBridge, ipcRenderer, webFrame, webUtils } from "electron";
import type {
  ShellChromeTheme,
  ClosePaneRequest,
  CloseTabRequest,
  HerdrWorkspaceDoc,
  LocalAgentRegistryFile,
  LocalRunSpecResult,
  ManualDispatchRequest,
  MonitorSnapshot,
  OpenLocalPathResult,
  PtyAttachRequest,
  PtyAttachResult,
  PtyClosedEvent,
  PtyDataEvent,
  RenameSpaceRequest,
  RenameTabRequest,
  StarCliLinkStatus,
  StarDesktopPermissionsAPI,
  StarDesktopVoiceAPI,
  StarDesktopWindowAPI,
  StarLocalAgentCardSummary,
  StarNotificationPayload,
  StarOpenTodoPayload,
  StarRuntimeStatus,
  StarVoiceEvent,
  StarWindowAttention,
  StartInteractiveSessionRequest,
  StartInteractiveSessionResult,
  UnifiedAuthSnapshot,
} from "../shared/types";

const LOCAL_AGENT_CARDS_CHANGED_CHANNEL = "star:local-agent-cards-changed";
const LOCAL_AGENTS_SNAPSHOT_CHANGED_CHANNEL = "star:local-agents-snapshot-changed";
const LOCAL_AGENTS_OPEN_DRAWER_CHANNEL = "star:local-agents-open-drawer";
const LOCAL_AGENTS_OPEN_PAGE_CHANNEL = "star:local-agents-open-page";

// The shell can open this page before the Star SPA subscribes.
const localAgentsPageListeners = new Set<(address?: string) => void>();
let pendingLocalAgentsPage: { address?: string } | null = null;
ipcRenderer.on(LOCAL_AGENTS_OPEN_PAGE_CHANNEL, (_event, rawAddress: unknown) => {
  const address = typeof rawAddress === "string" && rawAddress ? rawAddress : undefined;
  if (!localAgentsPageListeners.size) pendingLocalAgentsPage = { address };
  for (const listener of localAgentsPageListeners) listener(address);
});
const LOCAL_AGENTS_PTY_DATA_CHANNEL = "star:local-agents-pty-data";
const LOCAL_AGENTS_PTY_CLOSED_CHANNEL = "star:local-agents-pty-closed";
const LOCAL_AGENTS_WORKSPACE_CHANGED_CHANNEL = "star:local-agents-workspace-changed";
const NAVIGATE_SESSION_PATH_CHANNEL = "star:navigate-session-path";
const CONTROL_CHARACTERS = /\p{Cc}/u;
const OPEN_TODO_CHANNEL = "star:open-todo";

// A click can arrive before the Star SPA subscribes.
const openTodoListeners = new Set<(payload: StarOpenTodoPayload) => void>();
let pendingOpenTodo: StarOpenTodoPayload | null = null;
ipcRenderer.on(OPEN_TODO_CHANNEL, (_event, value: unknown) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { todoId, todoSource } = value as Record<string, unknown>;
  if (
    typeof todoId !== "string" ||
    todoId.length > 128 ||
    !todoId.trim() ||
    CONTROL_CHARACTERS.test(todoId)
  ) return;
  if (todoSource !== undefined && todoSource !== "local" && todoSource !== "bayclaw") return;

  const payload: StarOpenTodoPayload = { todoId };
  if (todoSource !== undefined) payload.todoSource = todoSource;
  if (!openTodoListeners.size) pendingOpenTodo = payload;
  for (const listener of openTodoListeners) listener(payload);
});

const VOICE_EVENT_CHANNEL = "star:voice-event";

function isVoiceEvent(value: unknown): value is StarVoiceEvent {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const event = value as Record<string, unknown>;
  if (typeof event.sessionId !== "string" || !event.sessionId) return false;
  switch (event.type) {
    case "partial":
      return Number.isInteger(event.index) && typeof event.text === "string";
    case "segment":
      return Number.isInteger(event.index) && typeof event.text === "string" &&
        Number.isFinite(event.startMs) && Number.isFinite(event.endMs);
    case "end":
      return Number.isFinite(event.audioMs);
    case "error":
      return typeof event.code === "string" && typeof event.message === "string" &&
        typeof event.retryable === "boolean";
    default:
      return false;
  }
}

const voice: StarDesktopVoiceAPI = {
  getAvailability: () => ipcRenderer.invoke("star:voice-get-availability"),
  getMicPermission: () => ipcRenderer.invoke("star:voice-get-mic-permission"),
  requestMicPermission: () => ipcRenderer.invoke("star:voice-request-mic-permission"),
  openMicSettings: () => ipcRenderer.invoke("star:voice-open-mic-settings"),
  start: (options) => ipcRenderer.invoke("star:voice-start", options),
  sendAudio: (sessionId, pcm) => ipcRenderer.send("star:voice-audio", sessionId, pcm),
  stop: (sessionId) => ipcRenderer.invoke("star:voice-stop", sessionId),
  cancel: (sessionId) => ipcRenderer.send("star:voice-cancel", sessionId),
  onEvent: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: unknown): void => {
      if (isVoiceEvent(payload)) callback(payload);
    };
    ipcRenderer.on(VOICE_EVENT_CHANNEL, handler);
    return () => ipcRenderer.removeListener(VOICE_EVENT_CHANNEL, handler);
  },
};

const WINDOW_ATTENTION_CHANGED_CHANNEL = "star:window-attention-changed";

function isWindowAttention(value: unknown): value is StarWindowAttention {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    "attended" in value && typeof value.attended === "boolean";
}

const windowAttention: StarDesktopWindowAPI = {
  getAttention: async () => {
    const state: unknown = await ipcRenderer.invoke("star:window-attention-get");
    if (!isWindowAttention(state)) throw new TypeError("Invalid Star window attention state");
    return { attended: state.attended };
  },
  onAttentionChanged: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, state: unknown): void => {
      if (isWindowAttention(state)) callback({ attended: state.attended });
    };
    ipcRenderer.on(WINDOW_ATTENTION_CHANGED_CHANNEL, handler);
    return () => ipcRenderer.removeListener(WINDOW_ATTENTION_CHANGED_CHANNEL, handler);
  },
};

/**
 * The bridge attached only to the Star (HelixHelm) view. Star may open a
 * same-window team link, inspect narrow local-agent card summaries, operate the
 * sender-verified local-agents bridge on loopback Star origins, raise a native
 * banner, open the System Permissions section, or reveal a local message path
 * from the local workbench.
 */
const starDesktopAPI = {
  shellKind: "bayclaw-unified" as const,
  voice,
  window: windowAttention,
  permissions: {
    openSystemPermissions: () => ipcRenderer.invoke("star:open-system-permissions"),
    getWechatDiskAccessHint: () => ipcRenderer.invoke("star:get-wechat-disk-access-hint"),
    getComputerControlPermissions: () => ipcRenderer.invoke("star:get-computer-control-permissions"),
    openSystemPermission: (id) => ipcRenderer.invoke("star:open-system-permission", id),
  } satisfies StarDesktopPermissionsAPI,
  openTeamUrl: (url: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke("star:open-team-url", url),
  openTeamPath: (relativePath: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke("star:open-team-path", relativePath),
  openLocalPath: (targetPath: string): Promise<OpenLocalPathResult> =>
    ipcRenderer.invoke("star:open-local-path", targetPath),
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
    onOpenPage: (callback: (address?: string) => void): (() => void) => {
      const listener = (address?: string): void => callback(address);
      localAgentsPageListeners.add(listener);
      if (pendingLocalAgentsPage) {
        const { address } = pendingLocalAgentsPage;
        pendingLocalAgentsPage = null;
        listener(address);
      }
      return () => {
        localAgentsPageListeners.delete(listener);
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
    ptyAttach: (req: PtyAttachRequest): Promise<PtyAttachResult> =>
      ipcRenderer.invoke("star:local-agents-pty-attach", req),
    ptyWrite: (sessionId: string, data: Uint8Array | string): void => {
      ipcRenderer.send("star:local-agents-pty-write", sessionId, data);
    },
    ptyResize: (sessionId: string, cols: number, rows: number): void => {
      ipcRenderer.send("star:local-agents-pty-resize", sessionId, cols, rows);
    },
    ptyFocus: (sessionId: string, focused: boolean): void => {
      ipcRenderer.send("star:local-agents-pty-focus", sessionId, focused);
    },
    ptyDetach: (sessionId: string): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke("star:local-agents-pty-detach", sessionId),
    onPtyData: (cb: (event: PtyDataEvent) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, payload: unknown): void => {
        if (payload && typeof payload === "object") {
          cb(payload as PtyDataEvent);
        }
      };
      ipcRenderer.on(LOCAL_AGENTS_PTY_DATA_CHANNEL, handler);
      return () => {
        ipcRenderer.removeListener(LOCAL_AGENTS_PTY_DATA_CHANNEL, handler);
      };
    },
    onPtyClosed: (cb: (event: PtyClosedEvent) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, payload: unknown): void => {
        if (payload && typeof payload === "object") {
          cb(payload as PtyClosedEvent);
        }
      };
      ipcRenderer.on(LOCAL_AGENTS_PTY_CLOSED_CHANNEL, handler);
      return () => {
        ipcRenderer.removeListener(LOCAL_AGENTS_PTY_CLOSED_CHANNEL, handler);
      };
    },
    getWorkspaceDoc: (): Promise<HerdrWorkspaceDoc> =>
      ipcRenderer.invoke("star:local-agents-get-workspace-doc"),
    onWorkspaceDocChanged: (
      cb: (doc: HerdrWorkspaceDoc) => void,
    ): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, doc: unknown): void => {
        if (doc && typeof doc === "object") {
          cb(doc as HerdrWorkspaceDoc);
        }
      };
      ipcRenderer.on(LOCAL_AGENTS_WORKSPACE_CHANGED_CHANNEL, handler);
      return () => {
        ipcRenderer.removeListener(LOCAL_AGENTS_WORKSPACE_CHANGED_CHANNEL, handler);
      };
    },
    startSession: (
      req: StartInteractiveSessionRequest,
    ): Promise<StartInteractiveSessionResult> =>
      ipcRenderer.invoke("star:local-agents-start-session", req),
    closePane: (req: ClosePaneRequest): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke("star:local-agents-close-pane", req),
    closeTab: (req: CloseTabRequest): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke("star:local-agents-close-tab", req),
    renameSpace: (
      req: RenameSpaceRequest,
    ): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke("star:local-agents-rename-space", req),
    renameTab: (req: RenameTabRequest): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke("star:local-agents-rename-tab", req),
  },
  showNotification: (payload: StarNotificationPayload): void => {
    ipcRenderer.send("star:show-notification", payload);
  },
  onOpenTodo: (callback: (payload: StarOpenTodoPayload) => void): (() => void) => {
    const listener = (payload: StarOpenTodoPayload): void => callback(payload);
    openTodoListeners.add(listener);
    if (pendingOpenTodo) {
      const payload = pendingOpenTodo;
      pendingOpenTodo = null;
      listener(payload);
    }
    return () => {
      openTodoListeners.delete(listener);
    };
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
  openNativeConsole: (options?: {
    route?: string;
    inView?: boolean;
  }): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke("star:open-native-console", options),
  returnToStarUi: (): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke("star:return-to-star-ui"),
  /** Resolves the real local filesystem path for a user-picked or dropped File. */
  getPathForFile: (file: File): string => {
    try {
      const resolved = typeof webUtils?.getPathForFile === "function" ? webUtils.getPathForFile(file) : "";
      return typeof resolved === "string" ? resolved : "";
    } catch {
      return "";
    }
  },
};

contextBridge.exposeInMainWorld("starDesktopAPI", starDesktopAPI);

/**
 * Self-contained main-world WebSocket observer injected at preload time
 * (`document_start`) so Star's Gateway socket is wrapped before any SPA script
 * opens it. Kept inline (zero runtime relative imports) for Electron
 * `sandbox: true` compatibility and verified in sync with
 * `renderStarReplyObserverScript()` in `star-reply-notifications.test.ts`.
 */
const STAR_REPLY_OBSERVER_SCRIPT = `(function () {
  try {
    if (window.__bayclawStarReplyObserverInstalled) return;
    window.__bayclawStarReplyObserverInstalled = true;

    var MAX_AGENTS = 100;
    var MAX_SESSIONS = 200;
    var MAX_SEEN_IDS = 200;
    var MAX_PREVIEW = 140;
    var MAX_TITLE = 256;
    var MAX_ID = 256;
    var AGENT_ID_RE = /^[a-zA-Z0-9._-]+$/;
    var CONTROL_RE = /[\\u0000-\\u001f\\u007f-\\u009f]/;

    var agentNames = new Map();
    var sessionTitles = new Map();
    var seenIds = new Set();

    function isRecord(v) {
      return Boolean(v) && typeof v === "object" && !Array.isArray(v);
    }

    function trimStr(v, maxLen) {
      if (typeof v !== "string") return null;
      if (maxLen && v.length > maxLen) return null;
      if (CONTROL_RE.test(v)) return null;
      var s = v.trim();
      return s ? s : null;
    }

    function validAgentId(v) {
      var s = trimStr(v, 128);
      return s && AGENT_ID_RE.test(s) ? s : null;
    }

    function setBounded(map, key, value, limit) {
      if (!key || !value) return;
      if (map.has(key)) map.delete(key);
      map.set(key, value);
      while (map.size > limit) {
        var oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
      }
    }

    function markSeen(id) {
      if (!id || seenIds.has(id)) return false;
      seenIds.add(id);
      while (seenIds.size > MAX_SEEN_IDS) {
        var oldest = seenIds.values().next().value;
        if (oldest === undefined) break;
        seenIds.delete(oldest);
      }
      return true;
    }

    function truncate(text, limit) {
      if (limit <= 0) return "";
      if (text.length <= limit) return text;
      if (limit === 1) return "\\u2026";
      return text.slice(0, limit - 1).trimEnd() + "\\u2026";
    }

    function cleanMarkdown(text) {
      return text
        .replace(/\`\`\`[^\\n\`]*\\n?/g, " ")
        .replace(/\`\`\`/g, " ")
        .replace(/!\\[([^\\]]*)\\]\\([^)]*\\)/g, "$1")
        .replace(/\\[([^\\]]+)\\]\\([^)]*\\)/g, "$1")
        .replace(/^[ \\t]{0,3}#{1,6}[ \\t]+/gm, "")
        .replace(/^[ \\t]*>[ \\t]?/gm, "")
        .replace(/\`([^\`]+)\`/g, "$1")
        .replace(/\\*\\*([^*]+)\\*\\*/g, "$1")
        .replace(/__([^_]+)__/g, "$1")
        .replace(/~~([^~]+)~~/g, "$1")
        .replace(/(^|[\\s(])\\*([^*\\n]+)\\*(?=[\\s).,!?;:]|$)/g, "$1$2")
        .replace(/\\s+/g, " ")
        .trim();
    }

    function isSilent(text) {
      return text === "NO_REPLY" || text === "HEARTBEAT_OK";
    }

    function extractPreview(message, fallbackPreview) {
      var raw = "";
      if (isRecord(message)) {
        if (typeof message.content === "string") {
          raw = message.content;
        } else if (Array.isArray(message.content)) {
          var parts = [];
          for (var i = 0; i < message.content.length; i += 1) {
            var block = message.content[i];
            if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
              parts.push(block.text);
            }
          }
          raw = parts.join("\\n");
        }
      }
      var trimmed = raw.trim();
      if (isSilent(trimmed)) return "";
      var candidate = trimmed;
      if (!candidate && typeof fallbackPreview === "string") {
        var fb = fallbackPreview.trim();
        if (isSilent(fb)) return "";
        candidate = fb;
      }
      if (!candidate) return "";
      var cleaned = cleanMarkdown(candidate);
      if (!cleaned || isSilent(cleaned)) return "";
      return truncate(cleaned, MAX_PREVIEW);
    }

    function fnv1aHex(input) {
      var hash = 0x811c9dc5;
      for (var i = 0; i < input.length; i += 1) {
        hash ^= input.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
      }
      return (hash >>> 0).toString(16).padStart(8, "0");
    }

    function parseSessionKey(sessionKey, fallbackAgentId) {
      var s = trimStr(sessionKey, 512);
      if (!s) return null;
      if (s === "main" || s === "global") {
        var fb = validAgentId(fallbackAgentId);
        if (!fb) return null;
        return { agentId: fb, rest: s, isMain: true, isSubagent: false };
      }
      var parts = s.split(":");
      if (parts.length < 3 || parts[0] !== "agent") return null;
      var aid = validAgentId(parts[1]);
      if (!aid) return null;
      var restParts = parts.slice(2);
      var rest = restParts.join(":");
      if (!rest) return null;
      var isSub = false;
      for (var i = 0; i < restParts.length; i += 1) {
        if (restParts[i].toLowerCase() === "subagent") {
          isSub = true;
          break;
        }
      }
      return { agentId: aid, rest: rest, isMain: rest === "main" || rest === "global", isSubagent: isSub };
    }

    function readTitleField(obj) {
      if (!isRecord(obj)) return null;
      var keys = ["derivedTitle", "label", "displayName", "title"];
      for (var i = 0; i < keys.length; i += 1) {
        var v = obj[keys[i]];
        if (typeof v === "string" && v.trim()) return v.trim();
      }
      return null;
    }

    function captureSessionMeta(sessionObj, fallbackKey) {
      if (!isRecord(sessionObj)) return;
      var key = trimStr(sessionObj.key, 512) || trimStr(sessionObj.sessionKey, 512) || trimStr(fallbackKey, 512);
      var title = readTitleField(sessionObj);
      if (key && title) setBounded(sessionTitles, key, title, MAX_SESSIONS);
    }

    function captureAgentsMeta(agents) {
      if (!Array.isArray(agents)) return;
      for (var i = 0; i < agents.length; i += 1) {
        var item = agents[i];
        if (!isRecord(item)) continue;
        var aid = validAgentId(item.id) || validAgentId(item.agentId);
        if (!aid) continue;
        var identity = isRecord(item.identity) ? item.identity : null;
        var name =
          (identity && typeof identity.name === "string" && identity.name.trim()) ||
          (typeof item.displayName === "string" && item.displayName.trim()) ||
          (typeof item.name === "string" && item.name.trim()) ||
          (typeof item.label === "string" && item.label.trim()) ||
          "";
        if (name) setBounded(agentNames, aid, name, MAX_AGENTS);
      }
    }

    function captureSessionsList(sessions) {
      if (!Array.isArray(sessions)) return;
      for (var i = 0; i < sessions.length; i += 1) {
        captureSessionMeta(sessions[i], null);
      }
    }

    function formatTitle(name, fallback) {
      if (!name) return fallback;
      var cleaned = name.replace(/\\s+/g, " ").trim();
      if (!cleaned) return fallback;
      return truncate("\\u661f\\u8235 \\u00b7 " + cleaned, MAX_TITLE);
    }

    function handleFrame(frame) {
      if (!isRecord(frame)) return;

      if (frame.type === "res" && isRecord(frame.payload)) {
        captureAgentsMeta(frame.payload.agents);
        captureSessionsList(frame.payload.sessions);
        if (isRecord(frame.payload.session)) {
          captureSessionMeta(frame.payload.session, frame.payload.sessionKey);
        }
        return;
      }

      if (frame.type !== "event" || !isRecord(frame.payload)) return;
      var eventName = frame.event;
      var payload = frame.payload;
      var sessionObj = isRecord(payload.session) ? payload.session : null;

      if (eventName === "sessions.changed") {
        captureSessionMeta(sessionObj, payload.sessionKey);
        captureSessionsList(payload.sessions);
        return;
      }

      if (eventName !== "chat" && eventName !== "session.message") return;

      if (eventName === "session.message") {
        captureSessionMeta(sessionObj, payload.sessionKey);
      }

      var msg = isRecord(payload.message) ? payload.message : null;
      var oc = msg && isRecord(msg.__openclaw) ? msg.__openclaw : null;
      var rawKey =
        trimStr(payload.sessionKey, 512) ||
        (sessionObj && (trimStr(sessionObj.key, 512) || trimStr(sessionObj.sessionKey, 512))) ||
        null;
      var rawAgent = validAgentId(payload.agentId) || (sessionObj && validAgentId(sessionObj.agentId)) || null;
      var parsed = rawKey ? parseSessionKey(rawKey, rawAgent) : null;
      if (parsed && parsed.isSubagent) return;

      var agentId = (parsed && parsed.agentId) || rawAgent || null;
      var normKey = parsed ? "agent:" + parsed.agentId + ":" + parsed.rest : rawKey;
      var sessionTitle =
        readTitleField(sessionObj) ||
        (rawKey && sessionTitles.get(rawKey)) ||
        (normKey && sessionTitles.get(normKey)) ||
        null;
      var agentName = (agentId && agentNames.get(agentId)) || null;
      var runId = trimStr(payload.runId, 256) || (oc && trimStr(oc.runId, 256)) || null;

      var notification = null;

      if (eventName === "chat") {
        if (payload.state === "final") {
          if (msg && typeof msg.role === "string" && msg.role !== "assistant") return;
          var chatPreview = extractPreview(msg, null);
          if (!chatPreview) return;
          var suffix =
            msg && (typeof msg.timestamp === "number" || typeof msg.timestamp === "string")
              ? String(msg.timestamp)
              : typeof payload.seq === "number"
                ? String(payload.seq)
                : fnv1aHex(chatPreview);
          var chatId = runId
            ? "star:run:" + runId
            : "star:chat:" + (rawKey || "unknown") + ":" + suffix;
          notification = {
            id: truncate(chatId, MAX_ID),
            title: formatTitle(sessionTitle || agentName, "\\u661f\\u8235\\u56de\\u590d\\u5b8c\\u6210"),
            body: chatPreview,
            tone: "reply",
          };
        } else if (payload.state === "error") {
          var errText = typeof payload.errorMessage === "string" ? cleanMarkdown(payload.errorMessage) : "";
          var errBody = errText
            ? truncate(errText, MAX_PREVIEW)
            : "\\u4efb\\u52a1\\u6267\\u884c\\u4e2d\\u65ad\\uff0c\\u8bf7\\u67e5\\u770b\\u8be6\\u60c5";
          var errId = runId ? "star:run:" + runId : "star:err:" + (rawKey || "unknown");
          notification = {
            id: truncate(errId, MAX_ID),
            title: formatTitle(sessionTitle, "\\u661f\\u8235\\u56de\\u590d\\u5f02\\u5e38"),
            body: errBody,
            tone: "error",
          };
        }
      } else if (eventName === "session.message") {
        if (!msg || msg.role !== "assistant") return;
        if (msg.stopReason === "toolUse" || msg.stopReason === "tool_use") {
          return;
        }
        var isExplicitTerminalStop =
          msg.stopReason === "stop" ||
          msg.stopReason === "length" ||
          msg.stopReason === "end_turn" ||
          msg.stopReason === "endTurn";
        if (
          !isExplicitTerminalStop &&
          (payload.hasActiveRun === true ||
            (sessionObj && sessionObj.hasActiveRun === true))
        ) {
          return;
        }
        var sessPreview = extractPreview(msg, sessionObj ? sessionObj.lastMessagePreview : null);
        if (!sessPreview) return;
        var msgId = trimStr(payload.messageId, 256) || (oc && trimStr(oc.id, 256)) || null;
        var sessId = runId
          ? "star:run:" + runId
          : msgId
            ? "star:msg:" + msgId
            : "star:session:" + (rawKey || "unknown") + ":" + sessPreview.slice(0, 48);
        notification = {
          id: truncate(sessId, MAX_ID),
          title: formatTitle(sessionTitle || agentName, "\\u661f\\u8235\\u56de\\u590d\\u5b8c\\u6210"),
          body: sessPreview,
          tone: "reply",
        };
      }

      if (!notification) return;
      if (rawKey) notification.sessionKey = rawKey;
      if (agentId) notification.agentId = agentId;
      if (runId) notification.runId = runId;

      if (!markSeen(notification.id)) return;
      var api = window.starDesktopAPI;
      if (api && typeof api.showNotification === "function") {
        api.showNotification(notification);
      }
    }

    function handleSocketMessage(ev) {
      try {
        var raw = ev && ev.data;
        if (typeof raw !== "string" || raw.length < 16) return;
        var hasEvent = raw.indexOf('"event"') !== -1;
        var hasRes = raw.indexOf('"res"') !== -1;
        if (!hasEvent && !hasRes) return;
        if (
          hasEvent &&
          !hasRes &&
          raw.indexOf('"chat"') !== -1 &&
          raw.indexOf('"delta"') !== -1 &&
          raw.indexOf('"final"') === -1 &&
          raw.indexOf('"error"') === -1
        ) {
          return;
        }
        var frame = JSON.parse(raw);
        handleFrame(frame);
      } catch (_err) {}
    }

    function shouldObserveSocketUrl(rawUrl) {
      if (!rawUrl || typeof rawUrl !== "string") return false;
      try {
        var base = window.location && window.location.href ? window.location.href : undefined;
        var parsed = base ? new URL(rawUrl, base) : new URL(rawUrl);
        if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") return false;
        var currentHost =
          window.location && typeof window.location.host === "string"
            ? window.location.host.toLowerCase()
            : "";
        if (currentHost && parsed.host.toLowerCase() === currentHost) return true;
        var hostname = parsed.hostname.toLowerCase();
        return (
          hostname === "127.0.0.1" ||
          hostname === "localhost" ||
          hostname === "::1" ||
          hostname === "[::1]"
        );
      } catch (_err) {
        return false;
      }
    }

    var NativeWebSocket = window.WebSocket;
    if (typeof NativeWebSocket === "function") {
      var WrappedWebSocket = new Proxy(NativeWebSocket, {
        construct: function (target, args, newTarget) {
          var ws = Reflect.construct(
            target,
            args,
            newTarget === WrappedWebSocket ? target : newTarget,
          );
          try {
            var rawUrl = args && args.length > 0 ? String(args[0]) : "";
            if (shouldObserveSocketUrl(rawUrl) && ws && typeof ws.addEventListener === "function") {
              ws.addEventListener("message", handleSocketMessage);
            }
          } catch (_err) {}
          return ws;
        },
      });
      try {
        window.WebSocket = WrappedWebSocket;
      } catch (_err) {}
    }

    if (typeof window.addEventListener === "function") {
      window.addEventListener("bayclaw:star-navigate-session", function (ev) {
        try {
          var targetPath =
            ev && ev.detail && typeof ev.detail.path === "string"
              ? ev.detail.path
              : ev && typeof ev.detail === "string"
                ? ev.detail
                : "";
          if (
            !targetPath ||
            targetPath.charAt(0) !== "/" ||
            targetPath.indexOf("//") === 0 ||
            CONTROL_RE.test(targetPath)
          ) {
            return;
          }
          if (window.history && typeof window.history.pushState === "function") {
            window.history.pushState(null, "", targetPath);
            if (typeof PopStateEvent === "function") {
              window.dispatchEvent(new PopStateEvent("popstate"));
            } else if (typeof Event === "function") {
              window.dispatchEvent(new Event("popstate"));
            }
          }
        } catch (_err) {}
      });
    }
  } catch (_err) {}
})();`;

try {
  void webFrame.executeJavaScript(STAR_REPLY_OBSERVER_SCRIPT).catch(() => undefined);
} catch {
  // Ignore when executed outside an active frame.
}

ipcRenderer.on(NAVIGATE_SESSION_PATH_CHANNEL, (_event, targetPath: unknown) => {
  if (
    typeof targetPath !== "string" ||
    !targetPath.startsWith("/") ||
    targetPath.startsWith("//") ||
    CONTROL_CHARACTERS.test(targetPath)
  ) {
    return;
  }
  const script = `(function(){try{history.pushState(null,"",${JSON.stringify(targetPath)});window.dispatchEvent(new PopStateEvent("popstate"));}catch(_e){}})();`;
  void webFrame.executeJavaScript(script).catch(() => undefined);
});

// Keep in sync with main/shell-theme.ts. Sandboxed preloads cannot import it.
function observeContentTheme(report: (theme: ShellChromeTheme) => void): void {
  const media = window.matchMedia("(prefers-color-scheme: dark)");
  let lastTheme: ShellChromeTheme | undefined;

  const start = (): void => {
    const root = document.documentElement;
    const update = (): void => {
      const theme = root.getAttribute("data-theme");
      const explicitLight = theme === "light" || root.classList.contains("theme-light");
      const explicitDark = theme === "dark" || root.classList.contains("dark") ||
        root.classList.contains("theme-dark");
      const next = !explicitLight && (explicitDark || media.matches) ? "dark" : "light";
      if (next === lastTheme) return;
      lastTheme = next;
      report(next);
    };

    new MutationObserver(update).observe(root, {
      attributeFilter: ["class", "data-theme"],
    });
    media.addEventListener("change", update);
    update();
  };

  if (document.documentElement) start();
  else document.addEventListener("DOMContentLoaded", start, { once: true });
}

observeContentTheme((theme) => ipcRenderer.send("shell:report-theme", theme));
