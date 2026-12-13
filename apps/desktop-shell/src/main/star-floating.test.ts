// @vitest-environment node
import { EventEmitter } from "node:events";
import type { BrowserWindow, BrowserWindowConstructorOptions, IpcMainEvent, MenuItemConstructorOptions, Point, Rectangle, WebContents } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installContextMenu } from "./context-menu";
import {
  CHAT_DEFAULT_SIZE,
  ORB_SIZE,
  StarFloatingController,
  isTrustedFloatingSender,
  resolveAnchoredChatBounds,
  resolveDraggedOrbPosition,
  resolveFloatingBounds,
  resolveFloatingUrls,
} from "./star-floating";

const ENTRY = "http://127.0.0.1:4317/star";
const urls = { orbUrl: `${ENTRY}?floating=orb`, chatUrl: `${ENTRY}?floating=chat` };
const left = { x: -960, y: 24, width: 960, height: 700 };
const right = { x: 0, y: 48, width: 1200, height: 900 };
const sharedSession = new EventEmitter();
const displayEvents = new EventEmitter();
let onlyWorkArea: Rectangle | undefined;
const windows: FakeWindow[] = [];
const controllers: StarFloatingController[] = [];
let loadPage: (win: FakeWindow, url: string) => Promise<void>;
const popup = vi.fn();
const buildMenu = vi.fn((_template: MenuItemConstructorOptions[]) => ({ popup }));

vi.mock("./context-menu", () => ({ installContextMenu: vi.fn() }));

class FakeContents extends EventEmitter {
  ipc = Object.assign(new EventEmitter(), { handle: vi.fn() });
  session = sharedSession;
  mainFrame = { url: "" };
  executeJavaScript = vi.fn(async (_script: string) => true);
  setWindowOpenHandler = vi.fn();
  getURL = () => this.mainFrame.url;
}

class FakeWindow extends EventEmitter {
  webContents = new FakeContents();
  visible = false;
  bounds: Rectangle;
  show = vi.fn(() => { this.visible = true; });
  showInactive = vi.fn(() => { this.visible = true; });
  hide = vi.fn(() => {
    this.visible = false;
    this.emit("hide");
  });
  focus = vi.fn();
  destroy = vi.fn(() => {
    this.visible = false;
    this.emit("closed");
  });
  close(): void {
    let prevented = false;
    this.emit("close", { preventDefault: () => { prevented = true; } });
    if (!prevented) this.destroy();
  }
  removeMenu = vi.fn();
  setAlwaysOnTop = vi.fn();
  setVisibleOnAllWorkspaces = vi.fn();
  setMinimumSize = vi.fn();
  isVisible = () => this.visible;
  getBounds = () => this.bounds;
  setBounds = vi.fn((bounds: Rectangle) => {
    const { width, height } = this.bounds;
    this.bounds = bounds;
    if (width !== bounds.width || height !== bounds.height) this.emit("resize");
  });
  resizeByUser(width: number, height: number): void {
    const bounds = { ...this.bounds, width, height };
    this.emit("will-resize", {}, bounds);
    this.setBounds(bounds);
  }
  loadURL = vi.fn((url: string) => loadPage(this, url));

  constructor(readonly options: BrowserWindowConstructorOptions) {
    super();
    const { x = 0, y = 0, width = 0, height = 0 } = options;
    this.bounds = { x, y, width, height };
    windows.push(this);
  }
}

vi.mock("electron", () => ({
  get BrowserWindow() { return FakeWindow; },
  Menu: { buildFromTemplate: (template: MenuItemConstructorOptions[]) => buildMenu(template) },
  screen: {
    on: (...args: [string, () => void]) => displayEvents.on(...args),
    removeListener: (...args: [string, () => void]) => displayEvents.removeListener(...args),
    getCursorScreenPoint: () => ({ x: -500, y: 100 }),
    getDisplayNearestPoint: (point: Point) => ({ workArea: point.x < 0 ? left : right }),
    getDisplayMatching: (bounds: Rectangle) => ({ workArea: onlyWorkArea ?? (bounds.x < 0 ? left : right) }),
  },
}));

function ipc(win: FakeWindow, channel: string, ...args: unknown[]): void {
  win.webContents.ipc.emit(`star-floating:${channel}`, sender(win), ...args);
}

function sender(win: FakeWindow): { sender: FakeContents; senderFrame: { url: string } } {
  return { sender: win.webContents, senderFrame: win.webContents.mainFrame };
}

function reportResponse(win: FakeWindow, url: string, status = 200): void {
  win.webContents.mainFrame.url = url;
  win.webContents.emit("did-navigate", {}, url, status);
}

function setup(autoShow = false) {
  const onChange = vi.fn();
  const onFailure = vi.fn();
  const onOpenMainStar = vi.fn();
  const onChatHidden = vi.fn();
  const onOpenLocalPath = vi.fn(async (_path: string) => ({ ok: true }));
  const onOpenExternal = vi.fn();
  const onOpenBayClawLink = vi.fn((_url: string) => false);
  const onUserVisibilityChange = vi.fn();
  const controller = new StarFloatingController({
    orbPreload: "/preload/orb.js", chatPreload: "/preload/chat.js", autoShow,
    onChange, onFailure, onOpenMainStar, onChatHidden, onOpenLocalPath, onOpenExternal,
    onOpenBayClawLink, onUserVisibilityChange,
  });
  controllers.push(controller);
  return { controller, onChange, onFailure, onOpenMainStar, onChatHidden, onOpenLocalPath, onOpenExternal, onOpenBayClawLink, onUserVisibilityChange };
}

async function startOrb() {
  const result = setup();
  result.controller.setEntryUrls(urls);
  result.controller.toggle();
  const orb = windows[0];
  await expect.poll(() => orb.visible).toBe(true);
  return { ...result, orb };
}

async function clickOrb(orb: FakeWindow): Promise<FakeWindow> {
  ipc(orb, "orb-click");
  const chat = windows.at(-1)!;
  await expect.poll(() => chat.visible).toBe(true);
  return chat;
}

beforeEach(() => {
  onlyWorkArea = undefined;
  windows.length = 0;
  vi.clearAllMocks();
  loadPage = async (win, url) => { reportResponse(win, url); };
});

afterEach(() => {
  for (const controller of controllers.splice(0)) controller.disable();
  vi.useRealTimers();
});

describe("floating window inputs", () => {
  it("derives both routes only from the configured loopback Star entry", () => {
    expect(resolveFloatingUrls(ENTRY, 4317)).toEqual(urls);
    expect(resolveFloatingUrls(`${ENTRY}/?other=1#home`, 4317)).toEqual(urls);
    for (const url of [
      "http://example.com:4317/star", "http://localhost:4317/star",
      "https://127.0.0.1:4317/star", "http://127.0.0.1:4318/star",
      "http://user:pass@127.0.0.1:4317/star", "http://127.0.0.1:4317/star/login",
      "http://127.0.0.1:4317/%73tar", "invalid URL",
    ]) expect(resolveFloatingUrls(url, 4317)).toBeNull();
    for (const port of [0, -1, 4317.5, Infinity, NaN, 65536]) expect(resolveFloatingUrls(ENTRY, port)).toBeNull();
  });

  it("places the orb within the work area and clamps it on small displays", () => {
    expect(resolveFloatingBounds(left, ORB_SIZE)).toEqual({ x: -124, y: 600, ...ORB_SIZE });
    expect(resolveFloatingBounds(left, ORB_SIZE, { x: -500, y: 80 })).toEqual({ x: -500, y: 80, ...ORB_SIZE });
    const small = { x: 0, y: 48, width: 90, height: 80 };
    expect(resolveFloatingBounds(small, ORB_SIZE, { x: -40, y: 700 })).toEqual(small);
  });

  it.each([
    [{ x: 100, y: 120 }, { x: 100, y: 120 }],
    [{ x: 100, y: 820 }, { x: 100, y: 168 }],
    [{ x: 1000, y: 120 }, { x: 588, y: 120 }],
    [{ x: 1000, y: 820 }, { x: 588, y: 168 }],
  ])("anchors to the corresponding orb edges at %j", (orb, position) => {
    expect(resolveAnchoredChatBounds(right, { ...orb, ...ORB_SIZE }, CHAT_DEFAULT_SIZE))
      .toEqual({ ...position, ...CHAT_DEFAULT_SIZE });
  });

  it("insets and clamps chat on small and tiny work areas", () => {
    expect(resolveAnchoredChatBounds({ x: -320, y: 40, width: 320, height: 400 },
      { x: -110, y: 300, ...ORB_SIZE }, CHAT_DEFAULT_SIZE))
      .toEqual({ x: -308, y: 52, width: 296, height: 376 });
    const tiny = { x: 0, y: 40, width: 20, height: 24 };
    expect(resolveAnchoredChatBounds(tiny, { ...tiny, ...ORB_SIZE }, CHAT_DEFAULT_SIZE)).toEqual(tiny);
  });

  it("uses the cursor delta and clamps invalid or out-of-bounds drag positions", () => {
    const start = { x: -200, y: 500 };
    const cursor = { x: -150, y: 540 };
    expect(resolveDraggedOrbPosition(start, cursor, { x: -300, y: 440 }, left))
      .toEqual({ x: -350, y: 400, ...ORB_SIZE });
    expect(resolveDraggedOrbPosition(start, cursor, { x: 500, y: -200 }, left))
      .toEqual({ x: -108, y: 24, ...ORB_SIZE });
    expect(resolveDraggedOrbPosition(start, cursor, { x: NaN, y: Infinity }, left))
      .toEqual({ ...start, ...ORB_SIZE });
  });

  it("requires the exact URL, main frame, and owning WebContents", () => {
    const mainFrame = { url: urls.orbUrl };
    const contents = { mainFrame } as WebContents;
    const event = { sender: contents, senderFrame: mainFrame } as IpcMainEvent;
    expect(isTrustedFloatingSender(event, contents, urls.orbUrl)).toBe(true);
    expect(isTrustedFloatingSender(event, contents, urls.chatUrl)).toBe(false);
    expect(isTrustedFloatingSender({ ...event, senderFrame: { ...mainFrame } } as IpcMainEvent, contents, urls.orbUrl)).toBe(false);
    expect(isTrustedFloatingSender({ ...event, senderFrame: null }, contents, urls.orbUrl)).toBe(false);
    expect(isTrustedFloatingSender(event, {} as WebContents, urls.orbUrl)).toBe(false);
  });
});

describe("StarFloatingController", () => {
  it("opens the v2 orb on toggle without focusing it", async () => {
    const { controller, orb, onChange } = await startOrb();
    expect(controller.state).toEqual({ enabled: true, available: true });
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(orb.loadURL).toHaveBeenCalledExactlyOnceWith(urls.orbUrl);
    expect(orb.webContents.executeJavaScript).toHaveBeenCalledWith(expect.stringContaining(
      `Number(document.querySelector('meta[name="star-floating-chat"]')?.content) >= 2`,
    ));
    expect(orb.options).toMatchObject({ ...ORB_SIZE, resizable: false, ...floatingOptions("orb") });
    expect(orb.showInactive).toHaveBeenCalledOnce();
    expect(orb.show).not.toHaveBeenCalled();
    expect(orb.focus).not.toHaveBeenCalled();
    controller.show();
    expect(windows).toEqual([orb]);
  });

  it("shows the orb automatically on initial entry and after a runtime restart", async () => {
    const { controller, onUserVisibilityChange } = setup(true);
    expect(windows).toHaveLength(0);
    controller.setEntryUrls(urls);
    const [firstOrb] = windows;
    await expect.poll(() => firstOrb.visible).toBe(true);

    controller.setEntryUrls(null);
    expect(firstOrb.destroy).toHaveBeenCalledOnce();
    controller.setEntryUrls(urls);
    await expect.poll(() => windows[1].visible).toBe(true);

    controller.setAutoShow(false);
    expect(windows[1].destroy).toHaveBeenCalledOnce();
    controller.setAutoShow(true);
    await expect.poll(() => windows[2].visible).toBe(true);
    expect(onUserVisibilityChange).not.toHaveBeenCalled();
  });

  it.each(["failed load", "unsupported runtime"])("keeps an automatic orb %s quiet but reports a manual retry", async (failure) => {
    const { controller, onFailure, onUserVisibilityChange } = setup(true);
    loadPage = async (win, url) => {
      if (failure === "failed load") throw new Error("load aborted");
      win.webContents.executeJavaScript.mockResolvedValue(false);
      reportResponse(win, url);
    };
    controller.setEntryUrls(urls);
    await expect.poll(() => controller.state.enabled).toBe(false);
    expect(windows[0].destroy).toHaveBeenCalledOnce();
    expect(onFailure).not.toHaveBeenCalled();
    expect(onUserVisibilityChange).not.toHaveBeenCalled();

    controller.toggle();
    await expect.poll(() => onFailure.mock.calls.length).toBe(1);
    expect(onUserVisibilityChange).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("updates restart behavior and reports only explicit toggles", async () => {
    const { controller, orb, onUserVisibilityChange } = await startOrb();
    controller.toggle();
    expect(orb.destroy).toHaveBeenCalledOnce();
    controller.setEntryUrls(null);
    controller.setEntryUrls(urls);
    expect(windows).toEqual([orb]);

    controller.toggle();
    await expect.poll(() => windows[1].visible).toBe(true);
    controller.setEntryUrls(null);
    controller.setEntryUrls(urls);
    await expect.poll(() => windows[2].visible).toBe(true);
    expect(onUserVisibilityChange.mock.calls).toEqual([[true], [false], [true]]);
  });

  it("handles a whole-orb drag, rejects invalid IPC, and remembers the position across reopen", async () => {
    const { controller, orb } = await startOrb();
    const original = orb.getBounds();
    ipc(orb, "orb-drag-start", -80, 640);
    ipc(orb, "orb-drag-move", Infinity, 100);
    expect(orb.getBounds()).toEqual(original);
    ipc(orb, "orb-drag-move", 164, 140);
    const dragged = { x: 120, y: 100, ...ORB_SIZE };
    expect(orb.setBounds).toHaveBeenLastCalledWith(dragged);
    ipc(orb, "orb-drag-end");
    ipc(orb, "orb-drag-move", 600, 700);
    expect(orb.getBounds()).toEqual(dragged);
    controller.disable();
    controller.show();
    await expect.poll(() => windows[1].visible).toBe(true);
    expect(windows[1].getBounds()).toEqual(dragged);
  });

  it("opens anchored chat once and restores a resized, cached chat after collapse and close", async () => {
    const { controller, orb } = await startOrb();
    ipc(orb, "orb-click");
    ipc(orb, "orb-click");
    expect(windows).toHaveLength(2);
    expect(orb.visible).toBe(true);
    const chat = windows[1];
    await expect.poll(() => chat.visible).toBe(true);
    expect(orb.visible).toBe(false);
    expect(chat.options).toMatchObject({
      width: 520, height: 676, resizable: true, ...floatingOptions("chat"),
      minWidth: 360, minHeight: 460, maxWidth: 720, maxHeight: 940,
    });
    expect(chat.loadURL).toHaveBeenCalledExactlyOnceWith(urls.chatUrl);
    expect(chat.webContents.executeJavaScript).toHaveBeenCalledWith(expect.stringContaining(">= 2"));
    expect(chat.bounds).toEqual({ x: -536, y: 36, width: 520, height: 676 });
    expect(chat.setMinimumSize).toHaveBeenLastCalledWith(360, 460);
    expect(controller.isChatWebContents(chat.webContents as unknown as WebContents)).toBe(true);
    expect(controller.isChatWebContents(orb.webContents as unknown as WebContents)).toBe(false);
    expect(controller.isChatWebContents(null)).toBe(false);
    controller.show();
    expect(chat.focus).toHaveBeenCalledOnce();

    chat.resizeByUser(480, 660);
    const originalOrb = orb.getBounds();
    ipc(chat, "chat-collapse");
    expect(chat.visible).toBe(false);
    expect(orb.visible).toBe(true);
    expect(orb.bounds).toEqual(originalOrb);
    ipc(orb, "orb-drag-start", -80, 640);
    ipc(orb, "orb-drag-move", 164, 140);
    ipc(orb, "orb-drag-end");
    ipc(orb, "orb-click");
    expect(chat.visible).toBe(true);
    expect(chat.bounds).toEqual({ x: 120, y: 100, width: 480, height: 660 });
    expect(chat.loadURL).toHaveBeenCalledOnce();
    chat.close();
    expect(chat.visible).toBe(false);
    expect(chat.destroy).not.toHaveBeenCalled();
    expect(orb.visible).toBe(true);
    expect(orb.bounds).toEqual({ x: 120, y: 100, ...ORB_SIZE });
    controller.setEntryUrls(null);
    expect(chat.destroy).toHaveBeenCalledOnce();
    expect(orb.destroy).toHaveBeenCalledOnce();
    expect(sharedSession.listenerCount("will-download")).toBe(0);
    expect(controller.state).toEqual({ enabled: false, available: false });
  });

  it("keeps the orb passive and only hands off to the main window on request", async () => {
    const { controller, orb, onOpenMainStar, onChatHidden } = await startOrb();
    expect(orb.options.focusable).toBe(false);
    expect(controller.ownsWindow(null)).toBe(false);
    expect(controller.ownsWindow(orb as unknown as BrowserWindow)).toBe(true);
    const chat = await clickOrb(orb);
    expect(controller.ownsWindow(chat as unknown as BrowserWindow)).toBe(true);
    expect(chat.options.focusable).toBe(true);
    if (process.platform === "darwin") {
      for (const win of [orb, chat]) {
        expect(win.options).toMatchObject({ type: "panel", acceptFirstMouse: true });
      }
    }
    expect(chat.focus).not.toHaveBeenCalled();
    expect(onOpenMainStar).not.toHaveBeenCalled();
    chat.close();
    expect(onChatHidden).toHaveBeenCalledExactlyOnceWith(chat.webContents);
    expect(await clickOrb(orb)).toBe(chat);
    expect(onOpenMainStar).not.toHaveBeenCalled();
    ipc(chat, "chat-open-main");
    expect(onOpenMainStar).toHaveBeenCalledOnce();
    controller.disable();
    expect(controller.ownsWindow(chat as unknown as BrowserWindow)).toBe(false);
  });

  it("allows voice only for the visible, verified chat main frame", async () => {
    const { controller, orb } = await startOrb();
    const valid = (win: FakeWindow) => controller.isTrustedChatSender(sender(win) as unknown as IpcMainEvent);
    expect(valid(orb)).toBe(false);
    ipc(orb, "orb-click");
    const chat = windows[1];
    expect(valid(chat)).toBe(false);
    await expect.poll(() => chat.visible).toBe(true);
    expect(valid(chat)).toBe(true);
    expect(controller.isTrustedChatSender({
      ...sender(chat), senderFrame: { ...chat.webContents.mainFrame },
    } as unknown as IpcMainEvent)).toBe(false);
    chat.webContents.mainFrame.url = urls.orbUrl;
    expect(valid(chat)).toBe(false);
    chat.webContents.mainFrame.url = urls.chatUrl;
    ipc(chat, "chat-collapse");
    expect(valid(chat)).toBe(false);
    expect(controller.isChatWebContents(chat.webContents as unknown as WebContents)).toBe(false);
    await clickOrb(orb);
    expect(valid(chat)).toBe(true);
    controller.setEntryUrls(null);
    expect(valid(chat)).toBe(false);
  });

  it("refits an open chat after a monitor disconnect or DPI change without stealing focus", async () => {
    const { orb, controller } = await startOrb();
    const chat = await clickOrb(orb);
    chat.resizeByUser(482, 650);
    vi.useFakeTimers();
    onlyWorkArea = { x: 0, y: 0, width: 1280, height: 600 };
    // Windows can resize a window in physical pixels before reporting the new DPI.
    chat.setBounds({ x: -610, y: 0, width: 720, height: 940 });
    displayEvents.emit("display-removed");
    displayEvents.emit("display-metrics-changed");
    await vi.advanceTimersByTimeAsync(500);
    expect(chat.bounds).toEqual({ x: 12, y: 12, width: 482, height: 576 });
    expect(chat.visible).toBe(true);
    expect(chat.focus).not.toHaveBeenCalled();
    expect(chat.show).toHaveBeenCalledTimes(1);
    expect(orb.visible).toBe(false);
    expect(orb.bounds.x).toBeGreaterThanOrEqual(0);

    onlyWorkArea = right;
    displayEvents.emit("display-metrics-changed");
    await vi.advanceTimersByTimeAsync(500);
    expect(chat.bounds).toEqual({ x: 12, y: 60, width: 482, height: 650 });
    expect(chat.loadURL).toHaveBeenCalledOnce();
    displayEvents.emit("display-added");
    controller.disable();
    expect(displayEvents.eventNames()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps a visible orb on the remaining display without opening chat", async () => {
    const { orb } = await startOrb();
    vi.useFakeTimers();
    onlyWorkArea = right;
    displayEvents.emit("display-removed");
    await vi.advanceTimersByTimeAsync(500);
    expect(orb.bounds).toEqual({ x: 0, y: 600, ...ORB_SIZE });
    expect(orb.showInactive).toHaveBeenCalledOnce();
    expect(windows).toHaveLength(1);
  });

  it("restores the full default after expanding on a larger work area", async () => {
    const { orb } = await startOrb();
    const chat = await clickOrb(orb);
    expect(chat.bounds.height).toBe(left.height - 24);
    ipc(chat, "chat-collapse");
    ipc(orb, "orb-drag-start", -80, 640);
    ipc(orb, "orb-drag-move", 164, 140);
    ipc(orb, "orb-drag-end");
    await clickOrb(orb);
    expect(chat.bounds).toEqual({ x: 120, y: 100, width: 520, height: 760 });
  });

  it("installs the native menu on chat only without navigation or new-window actions", async () => {
    const { orb } = await startOrb();
    expect(installContextMenu).not.toHaveBeenCalled();
    const chat = await clickOrb(orb);
    expect(installContextMenu).toHaveBeenCalledExactlyOnceWith(chat, expect.objectContaining({
      webContents: chat.webContents,
      includeNavigation: false,
    }));
    const [, options] = vi.mocked(installContextMenu).mock.calls[0];
    expect(options.getServerUrl()).toBeNull();
    expect(options.openNewWindow).toBeUndefined();
    expect(options.isInspectEnabled(chat.webContents as unknown as WebContents)).toBe(false);
  });

  it("offers native orb menu actions and accepts main-window and hide IPC only from their owners", async () => {
    const { orb, controller, onOpenMainStar, onUserVisibilityChange } = await startOrb();
    ipc(orb, "orb-context-menu");
    expect(popup).toHaveBeenCalledExactlyOnceWith({ window: orb });
    const [openChat, openMain, separator, hide] = buildMenu.mock.calls[0][0];
    expect([openChat.label, openMain.label, separator.type, hide.label])
      .toEqual(["打开星舵聊天", "打开星舵主界面", "separator", "隐藏星舵浮窗"]);
    (openMain.click as () => void)();
    expect(onOpenMainStar).toHaveBeenCalledOnce();
    (openChat.click as () => void)();
    const chat = windows[1];
    await expect.poll(() => chat.visible).toBe(true);
    chat.webContents.ipc.emit("star-floating:chat-open-main", sender(orb));
    expect(onOpenMainStar).toHaveBeenCalledOnce();
    ipc(chat, "chat-open-main");
    expect(onOpenMainStar).toHaveBeenCalledTimes(2);
    expect(orb.visible).toBe(true);
    expect(chat.visible).toBe(false);
    (hide.click as () => void)();
    expect(controller.state).toEqual({ enabled: false, available: true });
    expect(onUserVisibilityChange.mock.calls).toEqual([[true], [false]]);
    controller.setEntryUrls(null);
    controller.setEntryUrls(urls);
    expect(windows).toHaveLength(2);

    controller.toggle();
    const reopened = windows[2];
    await expect.poll(() => reopened.visible).toBe(true);
    reopened.webContents.ipc.emit("star-floating:orb-hide", sender(orb));
    expect(reopened.visible).toBe(true);
    ipc(reopened, "orb-hide");
    expect(reopened.destroy).toHaveBeenCalledOnce();
    controller.setEntryUrls(null);
    controller.setEntryUrls(urls);
    expect(windows).toHaveLength(3);
    expect(onUserVisibilityChange.mock.calls).toEqual([[true], [false], [true], [false]]);
  });

  it("locks navigation and downloads and scopes local path IPC to the chat main frame", async () => {
    const { orb, onOpenLocalPath } = await startOrb();
    const chat = await clickOrb(orb);
    for (const win of [orb, chat]) {
      for (const event of ["will-frame-navigate", "will-redirect", "will-attach-webview"]) {
        const preventDefault = vi.fn();
        win.webContents.emit(event, { preventDefault });
        expect(preventDefault).toHaveBeenCalledOnce();
      }
      const [handler] = win.webContents.setWindowOpenHandler.mock.calls[0];
      expect(handler({ url: "http://127.0.0.1:4318/" })).toEqual({ action: "deny" });
      expect(handler({ url: "file:///example" })).toEqual({ action: "deny" });
      const preventDefault = vi.fn();
      sharedSession.emit("will-download", { preventDefault }, {}, new FakeContents());
      expect(preventDefault).not.toHaveBeenCalled();
      sharedSession.emit("will-download", { preventDefault }, {}, win.webContents);
      expect(preventDefault).toHaveBeenCalledOnce();
    }
    const [channel, handler] = chat.webContents.ipc.handle.mock.calls[0];
    expect(channel).toBe("star-floating:chat-open-local-path");
    const path = "/Users/example/file.txt";
    expect(handler(sender(orb), path)).toEqual({ ok: false, reason: "untrusted_origin" });
    expect(handler({ ...sender(chat), senderFrame: { url: urls.chatUrl } }, path))
      .toEqual({ ok: false, reason: "untrusted_origin" });
    expect(handler(sender(chat), {})).toEqual({ ok: false, reason: "invalid_path" });
    await expect(handler(sender(chat), path)).resolves.toEqual({ ok: true });
    expect(onOpenLocalPath).toHaveBeenCalledExactlyOnceWith(path);
  });

  it("reserves Escape for the responsive renderer and collapses an unresponsive chat", async () => {
    const { orb } = await startOrb();
    const chat = await clickOrb(orb);
    const preventDefault = vi.fn();
    const escape = { type: "keyDown", key: "Escape", isAutoRepeat: false, isComposing: false };
    chat.webContents.emit("before-input-event", { preventDefault }, escape);
    expect(chat.visible).toBe(true);
    chat.emit("unresponsive");
    chat.webContents.emit("before-input-event", { preventDefault }, { ...escape, isComposing: true });
    chat.webContents.emit("before-input-event", { preventDefault }, { ...escape, isAutoRepeat: true });
    expect(preventDefault).not.toHaveBeenCalled();
    chat.webContents.emit("before-input-event", { preventDefault }, escape);
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(orb.visible).toBe(true);
    expect(chat.visible).toBe(false);
    expect(chat.destroy).not.toHaveBeenCalled();
  });

  it.each(["orb", "chat"] as const)("recovers safely from a failed %s load", async (kind) => {
    const { controller, onFailure } = setup();
    const failingUrl = kind === "orb" ? urls.orbUrl : urls.chatUrl;
    loadPage = async (win, url) => {
      if (url === failingUrl) throw new Error("load aborted");
      reportResponse(win, url);
    };
    controller.setEntryUrls(urls);
    controller.show();
    const orb = windows[0];
    if (kind === "chat") {
      await expect.poll(() => orb.visible).toBe(true);
      ipc(orb, "orb-click");
    }
    await expect.poll(() => onFailure.mock.calls.length).toBe(1);
    expect(windows.at(-1)?.destroy).toHaveBeenCalledOnce();
    expect(orb.visible).toBe(kind === "chat");
    expect(controller.state.enabled).toBe(kind === "chat");
  });

  it.each(["v1 marker", "missing marker", "HTTP error", "wrong URL"])("keeps the orb ready to retry after %s", async (failure) => {
    const { orb, onFailure } = await startOrb();
    loadPage = async (chat, url) => {
      if (failure === "v1 marker" || failure === "missing marker") {
        const content = failure === "v1 marker" ? "1" : undefined;
        chat.webContents.executeJavaScript.mockResolvedValue(Number(content) >= 2);
      }
      reportResponse(chat, failure === "wrong URL" ? ENTRY : url, failure === "HTTP error" ? 401 : 200);
    };
    ipc(orb, "orb-click");
    const failedChat = windows[1];
    await expect.poll(() => onFailure.mock.calls.length).toBe(1);
    expect(failedChat.show).not.toHaveBeenCalled();
    expect(orb.visible).toBe(true);
    loadPage = async (win, url) => { reportResponse(win, url); };
    expect(await clickOrb(orb)).not.toBe(failedChat);
  });

  it("disables the orb when the loaded runtime has no v2 support", async () => {
    const { controller, onFailure } = setup();
    loadPage = async (win, url) => {
      win.webContents.executeJavaScript.mockResolvedValue(false);
      reportResponse(win, url);
    };
    controller.setEntryUrls(urls);
    controller.show();
    await expect.poll(() => onFailure.mock.calls.length).toBe(1);
    expect(windows[0].showInactive).not.toHaveBeenCalled();
    expect(windows[0].destroy).toHaveBeenCalledOnce();
    expect(controller.state).toEqual({ enabled: false, available: true });
  });

  it("times out an orb whose load hangs", async () => {
    vi.useFakeTimers();
    const { controller, onFailure } = setup();
    loadPage = () => new Promise(() => {});
    controller.setEntryUrls(urls);
    controller.show();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onFailure).toHaveBeenCalledOnce();
    expect(windows[0].destroy).toHaveBeenCalledOnce();
    expect(controller.state).toEqual({ enabled: false, available: true });
  });

  it("ignores a late v2 handshake after entry invalidation", async () => {
    const { controller, orb, onFailure } = await startOrb();
    let finishSupport!: (supported: boolean) => void;
    const support = new Promise<boolean>((resolve) => { finishSupport = resolve; });
    loadPage = async (win, url) => {
      win.webContents.executeJavaScript.mockReturnValue(support);
      reportResponse(win, url);
    };
    ipc(orb, "orb-click");
    const chat = windows[1];
    await expect.poll(() => chat.webContents.executeJavaScript.mock.calls.length).toBe(1);
    controller.setEntryUrls(null);
    finishSupport(true);
    await support;
    expect(chat.destroy).toHaveBeenCalledOnce();
    expect(orb.destroy).toHaveBeenCalledOnce();
    expect(chat.show).not.toHaveBeenCalled();
    expect(onFailure).not.toHaveBeenCalled();
    expect(sharedSession.listenerCount("will-download")).toBe(0);
  });

  describe.each(["will-navigate", "window-open"] as const)("%s links", (event) => {
    function followLink(win: FakeWindow, url: string): void {
      if (event === "window-open") {
        const [handler] = win.webContents.setWindowOpenHandler.mock.calls[0];
        expect(handler({ url })).toEqual({ action: "deny" });
        return;
      }
      const preventDefault = vi.fn();
      win.webContents.emit("will-navigate", { preventDefault, url });
      expect(preventDefault).toHaveBeenCalledOnce();
    }

    it.each([
      "https://bayclaw.example.com/team/issues/TEAM-1",
      "bayclaw-open://navigate?path=%2Fteam%2Fissues%2FTEAM-1",
      "bayclaw-local-agent://run/example",
    ])("routes %s inside BayClaw and collapses chat to the orb", async (url) => {
      const { orb, onOpenBayClawLink, onOpenExternal } = await startOrb();
      onOpenBayClawLink.mockReturnValue(true);
      const chat = await clickOrb(orb);
      followLink(chat, url);
      expect(onOpenBayClawLink).toHaveBeenCalledExactlyOnceWith(url);
      expect(onOpenExternal).not.toHaveBeenCalled();
      expect(chat.visible).toBe(false);
      expect(orb.visible).toBe(true);
    });

    it("opens safe external links and keeps chat visible", async () => {
      const { orb, onOpenBayClawLink, onOpenExternal } = await startOrb();
      const chat = await clickOrb(orb);
      const url = "https://example.com/docs";
      followLink(chat, url);
      expect(onOpenBayClawLink).toHaveBeenCalledExactlyOnceWith(url);
      expect(onOpenExternal).toHaveBeenCalledExactlyOnceWith(url);
      expect(chat.visible).toBe(true);
    });

    it("blocks unhandled loopback and unsafe URLs", async () => {
      const { orb, onOpenExternal } = await startOrb();
      const chat = await clickOrb(orb);
      for (const url of [ENTRY, "http://localhost:3000/", "http://[::1]/", "file:///example", "javascript:void(0)"]) {
        followLink(chat, url);
      }
      expect(onOpenExternal).not.toHaveBeenCalled();
      expect(chat.visible).toBe(true);
    });

    it("ignores links from the orb", async () => {
      const { orb, onOpenBayClawLink, onOpenExternal } = await startOrb();
      followLink(orb, "https://bayclaw.example.com/team");
      followLink(orb, "https://example.com/docs");
      expect(onOpenBayClawLink).not.toHaveBeenCalled();
      expect(onOpenExternal).not.toHaveBeenCalled();
    });
  });

  it("allows the chat main-frame event to reach will-navigate and blocks subframes", async () => {
    const { orb, onOpenBayClawLink, onOpenExternal } = await startOrb();
    const chat = await clickOrb(orb);
    const preventDefault = vi.fn();
    chat.webContents.emit("will-frame-navigate", { preventDefault, isMainFrame: true });
    expect(preventDefault).not.toHaveBeenCalled();
    chat.webContents.emit("will-frame-navigate", { preventDefault, isMainFrame: false });
    expect(preventDefault).toHaveBeenCalledOnce();
    chat.webContents.emit("will-navigate", { preventDefault }, urls.chatUrl);
    expect(preventDefault).toHaveBeenCalledTimes(2);
    expect(onOpenBayClawLink).not.toHaveBeenCalled();
    expect(onOpenExternal).not.toHaveBeenCalled();
  });
});

function floatingOptions(preload: "orb" | "chat"): Partial<BrowserWindowConstructorOptions> {
  return {
    transparent: true, backgroundColor: "#00000000", frame: false, hasShadow: false,
    skipTaskbar: true, alwaysOnTop: true,
    webPreferences: {
      preload: `/preload/${preload}.js`, partition: "persist:star", sandbox: true,
      contextIsolation: true, nodeIntegration: false, backgroundThrottling: true,
    },
  };
}
