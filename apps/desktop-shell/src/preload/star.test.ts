import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StarOpenTodoPayload } from "../shared/types";

const { exposeInMainWorld, getPathForFileMock } = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn(),
  getPathForFileMock: vi.fn(),
}));

vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    contextBridge: { exposeInMainWorld },
    ipcRenderer: new EventEmitter(),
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
});

afterEach(() => {
  ipc.removeAllListeners();
  vi.unstubAllGlobals();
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
