import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { exposeInMainWorld } = vi.hoisted(() => ({ exposeInMainWorld: vi.fn() }));

vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    contextBridge: { exposeInMainWorld },
    ipcRenderer: new EventEmitter(),
    webFrame: { executeJavaScript: vi.fn().mockResolvedValue(undefined) },
  };
});

const openPageChannel = "star:local-agents-open-page";

type LocalAgentsAPI = {
  onOpenPage(callback: (address?: string) => void): () => void;
};

let ipc: EventEmitter;
let localAgents: LocalAgentsAPI;

beforeEach(async () => {
  vi.clearAllMocks();
  vi.resetModules();
  vi.stubGlobal("window", { matchMedia: vi.fn() });
  vi.stubGlobal("document", { documentElement: null, addEventListener: vi.fn() });
  ipc = (await import("electron")).ipcRenderer;
  await import("./star.js");
  localAgents = exposeInMainWorld.mock.calls[0][1].localAgents;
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
