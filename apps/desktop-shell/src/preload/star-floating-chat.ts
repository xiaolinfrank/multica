import { contextBridge, ipcRenderer } from "electron";
import type { StarDesktopVoiceAPI, StarVoiceEvent } from "../shared/types";

// Sandboxed preloads cannot import local modules. Both entry points run
// the same voice contract tests to keep this allowlist in sync with star.ts.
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

contextBridge.exposeInMainWorld("starFloatingChatAPI", {
  collapse: (): void => {
    ipcRenderer.send("star-floating:chat-collapse");
  },
  openMainStar: (): void => {
    ipcRenderer.send("star-floating:chat-open-main");
  },
});

contextBridge.exposeInMainWorld("starDesktopAPI", {
  voice,
  openLocalPath: (rawPath: string): Promise<{ ok: boolean; reason?: string }> =>
    ipcRenderer.invoke("star-floating:chat-open-local-path", rawPath),
});
