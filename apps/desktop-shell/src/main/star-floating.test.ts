// @vitest-environment node
import { EventEmitter } from "node:events";
import type { BrowserWindowConstructorOptions, Input, IpcMainEvent, Rectangle } from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  resolveFloatingBounds,
  resolveFloatingChatUrl,
  shouldCollapseFloatingChat,
  StarFloatingController,
} from "./star-floating";

const CHAT_URL = "http://127.0.0.1:4317/star?floating=chat";
const initialWorkArea = { x: -960, y: 24, width: 960, height: 700 };
let workArea = initialWorkArea;
let rejectChatLoad = false;
const windows: FakeWindow[] = [];

class FakeContents extends EventEmitter {
  ipc = new EventEmitter();
  session = new EventEmitter();
  mainFrame = { url: "" };
  executeJavaScript = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);
  setWindowOpenHandler = vi.fn();
  getURL = () => this.mainFrame.url;
}

class FakeWindow extends EventEmitter {
  webContents = new FakeContents();
  visible = false;
  bounds: Rectangle;
  show = vi.fn(() => { this.visible = true; });
  showInactive = vi.fn(() => { this.visible = true; });
  hide = vi.fn(() => { this.visible = false; });
  destroy = vi.fn(() => {
    this.visible = false;
    this.emit("closed");
  });
  close = vi.fn(() => {
    let prevent = false;
    this.emit("close", { preventDefault: () => { prevent = true; } });
    if (!prevent) this.destroy();
  });
  removeMenu = vi.fn();
  setVisibleOnAllWorkspaces = vi.fn();
  isVisible = () => this.visible;
  getBounds = () => this.bounds;
  setBounds = (bounds: Rectangle) => { this.bounds = bounds; };
  loadURL = vi.fn(async (url: string) => {
    if (url === CHAT_URL && rejectChatLoad) throw new Error("ERR_ABORTED");
    this.webContents.mainFrame.url = url;
  });

  constructor(readonly options: BrowserWindowConstructorOptions) {
    super();
    const { x = 0, y = 0, width = 0, height = 0 } = options;
    this.bounds = { x, y, width, height };
    windows.push(this);
  }
}

vi.mock("electron", () => ({
  get BrowserWindow() { return FakeWindow; },
  screen: {
    getCursorScreenPoint: () => ({ x: -500, y: 100 }),
    getDisplayNearestPoint: () => ({ workArea }),
    getDisplayMatching: () => ({ workArea }),
  },
}));

function click(orb: FakeWindow, frame: IpcMainEvent["senderFrame"] | { url: string } = orb.webContents.mainFrame): void {
  orb.webContents.ipc.emit("star-floating:click", { sender: orb.webContents, senderFrame: frame });
}

function setResponse(chat: FakeWindow, code = 200): void {
  chat.webContents.emit("did-navigate", {}, CHAT_URL, code);
}

async function startOrb() {
  const onChange = vi.fn();
  const onFailure = vi.fn();
  const controller = new StarFloatingController({ orbPreload: "/preload/orb.js", onChange, onFailure });
  expect(controller.state).toEqual({ enabled: false, available: false });
  controller.toggle();
  expect(windows).toHaveLength(0);
  controller.setEntryUrl(CHAT_URL);
  expect(controller.state).toEqual({ enabled: false, available: true });
  controller.toggle();
  const [orb] = windows;
  await expect.poll(() => orb.visible).toBe(true);
  return { controller, orb, onFailure };
}

beforeEach(() => {
  windows.length = 0;
  workArea = initialWorkArea;
  rejectChatLoad = false;
});

describe("floating chat inputs", () => {
  it("accepts only the current loopback workbench and canonical app path", () => {
    expect(resolveFloatingChatUrl("http://127.0.0.1:4317/star", 4317)).toBe(CHAT_URL);
    expect(resolveFloatingChatUrl("http://127.0.0.1:4317/star/?foo=bar#home", 4317)).toBe(CHAT_URL);
    for (const url of [
      "http://127.0.0.1:4318/star",
      "http://localhost:4317/star",
      "http://127.0.0.1:4317/login",
      "http://127.0.0.1:4317/star/login",
      "http://127.0.0.1:4317/%73tar",
      "http://user:password@127.0.0.1:4317/star",
      "https://127.0.0.1:4317/star",
      "https://example.com/star",
      "not a URL",
    ]) expect(resolveFloatingChatUrl(url, 4317)).toBeNull();
  });

  it("places and reclamps windows in a display work area with negative coordinates", () => {
    const size = { width: 76, height: 76 };
    expect(resolveFloatingBounds(initialWorkArea, size)).toEqual({ ...size, x: -92, y: 632 });
    expect(resolveFloatingBounds(initialWorkArea, size, { x: -501, y: 500 })).toEqual({ ...size, x: -501, y: 500 });
    const smaller = { x: 0, y: 48, width: 320, height: 450 };
    expect(resolveFloatingBounds(smaller, { width: 400, height: 580 }, { x: -400, y: 700 })).toEqual(smaller);
  });

  it("lets IME composition and key repeats keep Escape", () => {
    const input = { type: "keyDown", key: "Escape", isComposing: false, isAutoRepeat: false } as Input;
    expect(shouldCollapseFloatingChat(input)).toBe(true);
    expect(shouldCollapseFloatingChat({ ...input, isComposing: true })).toBe(false);
    expect(shouldCollapseFloatingChat({ ...input, isAutoRepeat: true })).toBe(false);
    expect(shouldCollapseFloatingChat({ ...input, type: "keyUp" })).toBe(false);
  });
});

describe("StarFloatingController", () => {
  it("only opens from the exact orb main frame and restores the orb on close", async () => {
    const { controller, orb } = await startOrb();
    expect(orb.showInactive).toHaveBeenCalledOnce();
    expect(orb.show).not.toHaveBeenCalled();
    click(orb, { url: orb.webContents.mainFrame.url });
    const url = orb.webContents.mainFrame.url;
    orb.webContents.mainFrame.url = "https://example.com";
    click(orb);
    orb.webContents.mainFrame.url = url;
    orb.webContents.ipc.emit("star-floating:click", { sender: {}, senderFrame: orb.webContents.mainFrame });
    expect(windows).toHaveLength(1);

    click(orb);
    click(orb);
    expect(windows).toHaveLength(2);
    const [, chat] = windows;
    expect(chat.options.webPreferences).toMatchObject({
      partition: "persist:star", preload: undefined, sandbox: true,
      contextIsolation: true, nodeIntegration: false, backgroundThrottling: true,
    });
    for (const event of ["will-frame-navigate", "will-redirect", "will-attach-webview"]) {
      const preventDefault = vi.fn();
      chat.webContents.emit(event, { preventDefault });
      expect(preventDefault).toHaveBeenCalledOnce();
    }
    expect(chat.webContents.setWindowOpenHandler.mock.calls[0]?.[0]()).toEqual({ action: "deny" });
    const preventDownload = vi.fn();
    chat.webContents.session.emit("will-download", { preventDefault: preventDownload }, {}, orb.webContents);
    expect(preventDownload).not.toHaveBeenCalled();
    chat.webContents.session.emit("will-download", { preventDefault: preventDownload }, {}, chat.webContents);
    expect(preventDownload).toHaveBeenCalledOnce();
    expect(chat.visible).toBe(false);
    expect(orb.visible).toBe(true);
    setResponse(chat);
    await expect.poll(() => chat.visible).toBe(true);
    expect(orb.visible).toBe(false);

    workArea = { x: 0, y: 24, width: 800, height: 600 };
    const preventEscape = vi.fn();
    const escape = { type: "keyDown", key: "Escape", isAutoRepeat: false };
    chat.webContents.emit("before-input-event", { preventDefault: preventEscape }, { ...escape, isComposing: true });
    expect(preventEscape).not.toHaveBeenCalled();
    expect(chat.visible).toBe(true);
    chat.webContents.emit("before-input-event", { preventDefault: preventEscape }, { ...escape, isComposing: false });
    expect(preventEscape).toHaveBeenCalledOnce();
    expect(chat.visible).toBe(false);
    expect(chat.destroy).not.toHaveBeenCalled();
    expect(orb.visible).toBe(true);
    expect(orb.bounds.x).toBe(0);
    click(orb);
    expect(windows).toHaveLength(2);
    expect(chat.visible).toBe(true);
    expect(chat.loadURL).toHaveBeenCalledOnce();
    controller.toggle();
    expect(chat.destroy).toHaveBeenCalledOnce();
    expect(chat.webContents.session.listenerCount("will-download")).toBe(0);
    expect(orb.destroy).toHaveBeenCalledOnce();
    expect(controller.state).toEqual({ enabled: false, available: true });
  });

  it.each(["missing marker", "HTTP error", "load rejection"])("keeps the orb ready to retry after %s", async (failure) => {
    const { controller, orb, onFailure } = await startOrb();
    rejectChatLoad = failure === "load rejection";
    click(orb);
    const [, chat] = windows;
    if (failure === "missing marker") {
      chat.webContents.executeJavaScript.mockResolvedValue(false);
      setResponse(chat);
    } else if (failure === "HTTP error") {
      setResponse(chat, 401);
    }
    // A rejected load has no did-navigate response, as with a blocked redirect.
    await expect.poll(() => onFailure.mock.calls.length).toBe(1);
    expect(chat.show).not.toHaveBeenCalled();
    expect(orb.visible).toBe(true);
    click(orb);
    expect(windows).toHaveLength(3);
    controller.disable();
  });

  it("destroys both windows on entry invalidation during the support check", async () => {
    const { controller, orb, onFailure } = await startOrb();
    click(orb);
    const [, chat] = windows;
    setResponse(chat);
    let resolveSupport!: (supported: boolean) => void;
    const supported = new Promise<boolean>((resolve) => { resolveSupport = resolve; });
    chat.webContents.executeJavaScript.mockReturnValue(supported);
    await expect.poll(() => chat.webContents.executeJavaScript.mock.calls.length).toBe(1);
    controller.setEntryUrl(null);
    resolveSupport(true);
    await supported;
    expect(chat.destroy).toHaveBeenCalledOnce();
    expect(orb.destroy).toHaveBeenCalledOnce();
    expect(chat.show).not.toHaveBeenCalled();
    expect(onFailure).not.toHaveBeenCalled();
    expect(controller.state).toEqual({ enabled: false, available: false });
  });
});
