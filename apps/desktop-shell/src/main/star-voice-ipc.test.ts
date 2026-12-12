// @vitest-environment node
import type { IpcMainInvokeEvent, WebContents } from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { installStarVoiceIpc } from "./star-voice-ipc";

const handlers = vi.hoisted(() => new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>());
vi.mock("electron", () => ({
  ipcMain: { handle: handlers.set.bind(handlers), on: handlers.set.bind(handlers) },
}));

const star = { mainFrame: {} } as WebContents;
const chat = { mainFrame: {} } as WebContents;
const bridge = {
  start: vi.fn(async () => ({ ok: true, sessionId: "session", maxSessionMs: 60000 } as const)),
  sendAudio: vi.fn(),
  stop: vi.fn(async () => ({ ok: true })),
  cancel: vi.fn(),
};
const mic = {
  getMicPermission: vi.fn(() => "granted" as const),
  requestMicPermission: vi.fn(async () => "granted" as const),
  openMicSettings: vi.fn(async () => ({ ok: true })),
};

beforeEach(() => {
  vi.clearAllMocks();
  handlers.clear();
  installStarVoiceIpc({
    bridge, micPermission: mic,
    getAvailability: () => ({ enabled: true }),
    isTrustedStarSender: event => event.sender === star,
    floating: { isTrustedChatSender: event => event.sender === chat && event.senderFrame === chat.mainFrame },
  });
});

function invoke(sender: WebContents, channel: string, ...args: unknown[]) {
  return handlers.get(`star:voice-${channel}`)!({ sender, senderFrame: sender.mainFrame } as IpcMainInvokeEvent, ...args);
}

describe("Star voice IPC", () => {
  it.each([["Star", star], ["chat", chat]] as const)("routes %s through the same voice bridge", async (_, sender) => {
    const pcm = new ArrayBuffer(32);
    expect(invoke(sender, "get-availability")).toEqual({ enabled: true });
    expect(invoke(sender, "get-mic-permission")).toBe("granted");
    await expect(invoke(sender, "request-mic-permission")).resolves.toBe("granted");
    await expect(invoke(sender, "open-mic-settings")).resolves.toEqual({ ok: true });
    await expect(invoke(sender, "start", {})).resolves.toMatchObject({ ok: true });
    invoke(sender, "audio", "session", pcm);
    await invoke(sender, "stop", "session");
    invoke(sender, "cancel", "session");
    expect(bridge.start).toHaveBeenCalledExactlyOnceWith(sender, {});
    expect(bridge.sendAudio).toHaveBeenCalledExactlyOnceWith(sender, "session", pcm);
    expect(bridge.stop).toHaveBeenCalledExactlyOnceWith(sender, "session");
    expect(bridge.cancel).toHaveBeenCalledExactlyOnceWith(sender, "session");
  });

  it("rejects other windows and subframes before touching the microphone or a session", () => {
    for (const sender of [star, chat, { mainFrame: {} } as WebContents]) {
      const event = { sender, senderFrame: {} } as IpcMainInvokeEvent;
      for (const handle of handlers.values()) handle(event, "session", new ArrayBuffer(32));
    }
    for (const action of [...Object.values(bridge), ...Object.values(mic)]) expect(action).not.toHaveBeenCalled();
  });
});
