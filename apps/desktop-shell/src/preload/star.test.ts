// @vitest-environment node
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  StarDesktopPermissionsAPI,
  StarDesktopVoiceAPI,
  StarDesktopWindowAPI,
  StarOpenTodoPayload,
} from "../shared/types";

const { exposeInMainWorld, getPathForFileMock, invoke, send } = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn(),
  getPathForFileMock: vi.fn(),
  invoke: vi.fn(),
  send: vi.fn(),
}));

vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    contextBridge: { exposeInMainWorld },
    ipcRenderer: Object.assign(new EventEmitter(), { invoke, send }),
    webFrame: { executeJavaScript: vi.fn().mockResolvedValue(undefined) },
    webUtils: { getPathForFile: getPathForFileMock },
  };
});

const openPageChannel = "star:local-agents-open-page";

type LocalAgentsAPI = {
  onOpenPage(callback: (address?: string) => void): () => void;
};

let ipc: EventEmitter;
let localAgents: LocalAgentsAPI;
let onOpenTodo: (callback: (payload: StarOpenTodoPayload) => void) => () => void;
let getPathForFile: (file: File) => string;
let voice: StarDesktopVoiceAPI;
let windowAPI: StarDesktopWindowAPI;
let permissions: StarDesktopPermissionsAPI;

beforeEach(async () => {
  vi.clearAllMocks();
  vi.resetModules();
  vi.stubGlobal("window", { matchMedia: vi.fn() });
  vi.stubGlobal("document", { documentElement: null, addEventListener: vi.fn() });
  ipc = (await import("electron")).ipcRenderer;
  await import("./star.js");
  const starDesktopAPI = exposeInMainWorld.mock.calls[0][1];
  localAgents = starDesktopAPI.localAgents;
  onOpenTodo = starDesktopAPI.onOpenTodo;
  getPathForFile = starDesktopAPI.getPathForFile;
  voice = starDesktopAPI.voice;
  windowAPI = starDesktopAPI.window;
  permissions = starDesktopAPI.permissions;
});

afterEach(() => {
  ipc.removeAllListeners();
  vi.unstubAllGlobals();
});

describe.each(["main", "floating"])("Star voice IPC (%s)", (entry) => {
  beforeEach(async () => {
    if (entry !== "floating") return;
    exposeInMainWorld.mockClear();
    await import("./star-floating-chat.js");
    const exposed = Object.fromEntries(exposeInMainWorld.mock.calls.map(([key, value]) => [key, value]));
    expect(Object.keys(exposed).sort()).toEqual(["starDesktopAPI", "starFloatingChatAPI"]);
    expect(Object.keys(exposed.starDesktopAPI).sort()).toEqual(["openLocalPath", "voice"]);
    voice = exposed.starDesktopAPI.voice;
  });

  it("uses invoke for results and sends audio and cancel without waiting", async () => {
    const options = { hotwords: [{ word: "星舵", weight: 10 }] };
    const pcm = new ArrayBuffer(1280);
    await voice.getAvailability();
    await voice.getMicPermission();
    await voice.requestMicPermission();
    await voice.openMicSettings();
    await voice.start(options);
    await voice.stop("session");
    voice.sendAudio("session", pcm);
    voice.cancel("session");
    expect(invoke.mock.calls).toEqual([
      ["star:voice-get-availability"],
      ["star:voice-get-mic-permission"],
      ["star:voice-request-mic-permission"],
      ["star:voice-open-mic-settings"],
      ["star:voice-start", options],
      ["star:voice-stop", "session"],
    ]);
    expect(send.mock.calls).toEqual([
      ["star:voice-audio", "session", pcm],
      ["star:voice-cancel", "session"],
    ]);
  });

  it("filters malformed events and removes the listener on unsubscribe", () => {
    const channel = "star:voice-event";
    const callback = vi.fn();
    const unsubscribe = voice.onEvent(callback);
    const event = { sessionId: "session", type: "partial", index: 0, text: "星舵" };
    ipc.emit(channel, {}, { ...event, index: "0" });
    ipc.emit(channel, {}, { ...event, type: "ready" });
    ipc.emit(channel, {}, event);
    unsubscribe();
    ipc.emit(channel, {}, event);
    expect(callback).toHaveBeenCalledExactlyOnceWith(event);
  });
});

describe("Star system permissions IPC", () => {
  it("invokes the computer control permission channels", async () => {
    const hint = {
      platform: "darwin", supported: true, ready: false,
      accessibility: "granted", screenRecording: "denied", adHocSigned: false,
    };
    invoke.mockResolvedValueOnce(hint).mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: true });
    await expect(permissions.getComputerControlPermissions()).resolves.toEqual(hint);
    await expect(permissions.openSystemPermission("accessibility")).resolves.toEqual({ ok: true });
    await expect(permissions.openSystemPermission("screen_recording")).resolves.toEqual({ ok: true });
    expect(invoke.mock.calls).toEqual([
      ["star:get-computer-control-permissions"],
      ["star:open-system-permission", "accessibility"],
      ["star:open-system-permission", "screen_recording"],
    ]);
  });

  it("opens the permissions tab and reads a safe WeChat hint through invoke", async () => {
    const opened = { ok: true };
    const hint = {
      platform: "darwin",
      wechatInstalled: true,
      readable: false,
      needsPermission: true,
      message: "请开启完全磁盘访问权限。",
    };
    invoke.mockResolvedValueOnce(opened).mockResolvedValueOnce(hint);
    await expect(permissions.openSystemPermissions()).resolves.toEqual(opened);
    await expect(permissions.getWechatDiskAccessHint()).resolves.toEqual(hint);
    expect(invoke.mock.calls).toEqual([
      ["star:open-system-permissions"],
      ["star:get-wechat-disk-access-hint"],
    ]);
  });
});

describe("Star window attention IPC", () => {
  it("reads the attention snapshot through invoke and rejects malformed replies", async () => {
    invoke.mockResolvedValueOnce({ attended: true });
    await expect(windowAPI.getAttention()).resolves.toEqual({ attended: true });
    expect(invoke).toHaveBeenCalledExactlyOnceWith("star:window-attention-get");

    invoke.mockResolvedValueOnce({ attended: "true" });
    await expect(windowAPI.getAttention()).rejects.toThrow(TypeError);
  });

  it("delivers boolean attention changes and removes the listener on unsubscribe", () => {
    const channel = "star:window-attention-changed";
    const callback = vi.fn();
    const unsubscribe = windowAPI.onAttentionChanged(callback);
    for (const malformed of [null, true, {}, [], { attended: "true" }, { attended: 0 }]) {
      ipc.emit(channel, {}, malformed);
    }
    ipc.emit(channel, {}, { attended: true });
    ipc.emit(channel, {}, { attended: false });
    unsubscribe();
    ipc.emit(channel, {}, { attended: true });
    expect(callback.mock.calls).toEqual([[{ attended: true }], [{ attended: false }]]);
  });
});

describe("Star local execution page handoff", () => {
  it("delivers a task queued before the Star SPA subscribes just once", () => {
    ipc.emit(openPageChannel, {}, "herdr:term-1");
    const first = vi.fn();
    const unsubscribe = localAgents.onOpenPage(first);
    expect(first).toHaveBeenCalledExactlyOnceWith("herdr:term-1");
    unsubscribe();

    const next = vi.fn();
    localAgents.onOpenPage(next);
    expect(next).not.toHaveBeenCalled();
    ipc.emit(openPageChannel, {}, "herdr:term-2");
    expect(first).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledExactlyOnceWith("herdr:term-2");
  });

  it("queues a page open without a selected task", () => {
    ipc.emit(openPageChannel, {}, undefined);
    const openPage = vi.fn();
    localAgents.onOpenPage(openPage);
    expect(openPage).toHaveBeenCalledExactlyOnceWith(undefined);
  });
});

describe("Star todo notification handoff", () => {
  const channel = "star:open-todo";

  it("replays a pre-hydration click once, delivers live clicks, and unsubscribes", () => {
    const buffered = { todoId: "todo-1", todoSource: "bayclaw" };
    ipc.emit(channel, {}, buffered);

    const first = vi.fn();
    const unsubscribe = onOpenTodo(first);
    expect(first).toHaveBeenCalledExactlyOnceWith(buffered);
    unsubscribe();

    const next = vi.fn();
    onOpenTodo(next);
    expect(next).not.toHaveBeenCalled();
    const live = { todoId: "todo-2" };
    ipc.emit(channel, {}, live);
    expect(next).toHaveBeenCalledExactlyOnceWith(live);
    expect(first).toHaveBeenCalledTimes(1);
  });

  it("ignores malformed messages without overwriting a valid buffered click", () => {
    const valid = { todoId: "todo-3", todoSource: "local" };
    ipc.emit(channel, {}, valid);
    for (const invalid of [
      null,
      {},
      { todoId: " " },
      { todoId: "bad\u0000id" },
      { todoId: "a".repeat(129) },
      { todoId: "todo-4", todoSource: "other" },
    ]) {
      ipc.emit(channel, {}, invalid);
    }
    const listener = vi.fn();
    onOpenTodo(listener);
    expect(listener).toHaveBeenCalledExactlyOnceWith(valid);
  });
});

describe("Star local file path resolution", () => {
  it("delegates to Electron webUtils.getPathForFile and returns empty string on error", () => {
    const fakeFile = { name: "report.pdf" } as File;
    getPathForFileMock.mockReturnValueOnce("/Users/admin/Desktop/report.pdf");
    expect(getPathForFile(fakeFile)).toBe("/Users/admin/Desktop/report.pdf");
    expect(getPathForFileMock).toHaveBeenCalledWith(fakeFile);

    getPathForFileMock.mockImplementationOnce(() => {
      throw new TypeError("not a File");
    });
    expect(getPathForFile(fakeFile)).toBe("");
  });
});
