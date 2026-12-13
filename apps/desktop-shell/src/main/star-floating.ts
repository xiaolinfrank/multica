import { BrowserWindow, Menu, screen } from "electron";
import type { IpcMainEvent, IpcMainInvokeEvent, Point, Rectangle, Size, WebContents } from "electron";
import { installContextMenu } from "./context-menu";
import { buildSecureWebPreferences, isSafeExternalUrl } from "./window-security";

export const FLOATING_MARGIN = 16;
export const ORB_SIZE = { width: 108, height: 108 };
export const CHAT_DEFAULT_SIZE = { width: 520, height: 760 };
export const CHAT_MIN_SIZE = { width: 360, height: 460 };
export const CHAT_MAX_SIZE = { width: 720, height: 940 };
const CHAT_MARGIN = 12;
const CHAT_LOAD_TIMEOUT_MS = 10_000;
const ORB_FAILURE = "无法显示星舵光球。请确认本地星舵已登录并支持浮窗 v2，再重试。";
const CHAT_FAILURE = "无法打开星舵浮窗聊天。请确认本地星舵已登录并支持浮窗 v2，再点击光球重试。";
const SUPPORT_CHECK = `Number(document.querySelector('meta[name="star-floating-chat"]')?.content) >= 2`;

export interface FloatingEntryUrls {
  orbUrl: string;
  chatUrl: string;
}

export function resolveFloatingUrls(entryUrl: string, workbenchPort: number): FloatingEntryUrls | null {
  if (!Number.isInteger(workbenchPort) || workbenchPort < 1 || workbenchPort > 65535) return null;
  const base = `http://127.0.0.1:${workbenchPort}`;
  try {
    const url = new URL(entryUrl);
    if (
      url.origin !== new URL(base).origin || url.username || url.password ||
      (url.pathname !== "/star" && url.pathname !== "/star/")
    ) return null;
    return {
      orbUrl: new URL("/star?floating=orb", base).href,
      chatUrl: new URL("/star?floating=chat", base).href,
    };
  } catch {
    return null;
  }
}

export function resolveFloatingBounds(workArea: Rectangle, size: Size, position?: Point): Rectangle {
  const width = Math.min(size.width, workArea.width);
  const height = Math.min(size.height, workArea.height);
  const right = workArea.x + workArea.width - width;
  const bottom = workArea.y + workArea.height - height;
  return {
    x: Math.max(workArea.x, Math.min(position?.x ?? right - FLOATING_MARGIN, right)),
    y: Math.max(workArea.y, Math.min(position?.y ?? bottom - FLOATING_MARGIN, bottom)),
    width,
    height,
  };
}

function chatWorkArea(workArea: Rectangle): Rectangle {
  const marginX = workArea.width > 2 * CHAT_MARGIN ? CHAT_MARGIN : 0;
  const marginY = workArea.height > 2 * CHAT_MARGIN ? CHAT_MARGIN : 0;
  return {
    x: workArea.x + marginX,
    y: workArea.y + marginY,
    width: workArea.width - 2 * marginX,
    height: workArea.height - 2 * marginY,
  };
}

export function resolveAnchoredChatBounds(workArea: Rectangle, orbBounds: Rectangle, chatSize: Size): Rectangle {
  const inset = chatWorkArea(workArea);
  const width = Math.min(chatSize.width, inset.width);
  const height = Math.min(chatSize.height, inset.height);
  const onRight = orbBounds.x + orbBounds.width / 2 >= workArea.x + workArea.width / 2;
  const onBottom = orbBounds.y + orbBounds.height / 2 >= workArea.y + workArea.height / 2;
  return resolveFloatingBounds(inset, { width, height }, {
    x: onRight ? orbBounds.x + orbBounds.width - width : orbBounds.x,
    y: onBottom ? orbBounds.y + orbBounds.height - height : orbBounds.y,
  });
}

export function resolveDraggedOrbPosition(
  startWindow: Point,
  startCursor: Point,
  currentCursor: Point,
  workArea: Rectangle,
  orbSize = ORB_SIZE,
): Rectangle {
  const x = startWindow.x + (currentCursor.x - startCursor.x);
  const y = startWindow.y + (currentCursor.y - startCursor.y);
  const fallback = Number.isFinite(startWindow.x) && Number.isFinite(startWindow.y) ? startWindow : undefined;
  const position = Number.isFinite(x) && Number.isFinite(y) ? { x: Math.round(x), y: Math.round(y) } : fallback;
  return resolveFloatingBounds(workArea, orbSize, position);
}

export function isTrustedFloatingSender(
  event: IpcMainEvent | IpcMainInvokeEvent,
  contents: WebContents,
  expectedUrl: string,
): boolean {
  const frame = event.senderFrame;
  return event.sender === contents && frame !== null && frame === contents.mainFrame && frame.url === expectedUrl;
}

function createFloatingWindow(bounds: Rectangle, preload: string, kind: "orb" | "chat"): BrowserWindow {
  const isChat = kind === "chat";
  return new BrowserWindow({
    ...bounds,
    show: false,
    // A macOS non-activating panel can take keyboard input without bringing
    // the app's regular windows forward. The orb only needs pointer events.
    ...(process.platform === "darwin" ? { type: "panel", acceptFirstMouse: true } : {}),
    focusable: isChat,
    transparent: true,
    backgroundColor: "#00000000",
    frame: false,
    hasShadow: false,
    resizable: isChat,
    ...(isChat ? {
      minWidth: Math.min(CHAT_MIN_SIZE.width, bounds.width),
      minHeight: Math.min(CHAT_MIN_SIZE.height, bounds.height),
      maxWidth: CHAT_MAX_SIZE.width,
      maxHeight: CHAT_MAX_SIZE.height,
    } : {}),
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    autoHideMenuBar: true,
    webPreferences: buildSecureWebPreferences(preload, { partition: "persist:star" }),
  });
}

function isAllowedFloatingExternalUrl(rawUrl: string): boolean {
  if (!isSafeExternalUrl(rawUrl)) return false;
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    return host !== "127.0.0.1" && host !== "localhost" && host !== "::1" && host !== "[::1]";
  } catch {
    return false;
  }
}

function configureFloatingWindow(
  win: BrowserWindow,
  url: string,
  fail: () => void,
  onOpenLink?: (targetUrl: string) => void,
): void {
  win.removeMenu();
  if (process.platform === "darwin") {
    win.setAlwaysOnTop(true, "floating");
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: false, skipTransformProcessType: true });
  }

  const contents = win.webContents;
  contents.on("will-frame-navigate", (event) => {
    // Electron skips will-navigate when will-frame-navigate is canceled.
    if (!event.isMainFrame || !onOpenLink) event.preventDefault();
  });
  contents.on("will-navigate", (event, targetUrl) => {
    event.preventDefault();
    const destination = event.url ?? targetUrl;
    if (typeof destination === "string" && destination !== url) onOpenLink?.(destination);
  });
  contents.on("will-redirect", (event) => event.preventDefault());
  contents.on("will-attach-webview", (event) => event.preventDefault());
  contents.setWindowOpenHandler(({ url: targetUrl }) => {
    onOpenLink?.(targetUrl);
    return { action: "deny" };
  });
  contents.on("render-process-gone", fail);
  contents.on("did-navigate-in-page", (_event, targetUrl, isMainFrame) => {
    if (isMainFrame && targetUrl !== url) fail();
  });

  const session = contents.session;
  const blockDownload = (event: Electron.Event, _item: Electron.DownloadItem, source: WebContents): void => {
    if (source === contents) event.preventDefault();
  };
  session.on("will-download", blockDownload);
  win.once("closed", () => session.removeListener("will-download", blockDownload));
}

function loadFloatingPage(win: BrowserWindow, url: string): Promise<boolean> {
  return new Promise((resolve) => {
    const contents = win.webContents;
    let settled = false;
    let successfulResponse = false;
    const checkResponse = (_event: Electron.Event, target: string, status: number): void => {
      successfulResponse = target === url && status >= 200 && status < 300;
    };
    const onClosed = (): void => finish(false);
    const timeout = setTimeout(() => finish(false), CHAT_LOAD_TIMEOUT_MS);
    function finish(supported: boolean): void {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      contents.removeListener("did-navigate", checkResponse);
      win.removeListener("closed", onClosed);
      resolve(supported);
    }
    win.once("closed", onClosed);
    contents.on("did-navigate", checkResponse);

    void win.loadURL(url).then(async () => {
      if (settled) return;
      const supported = successfulResponse && contents.getURL() === url &&
        await contents.executeJavaScript(SUPPORT_CHECK) === true;
      if (!settled) finish(supported && contents.getURL() === url);
    }).catch(() => finish(false));
  });
}

function cursorPoint(x: unknown, y: unknown): Point | null {
  if (typeof x !== "number" || typeof y !== "number") return null;
  const roundedX = Math.round(x);
  const roundedY = Math.round(y);
  // Electron's native screen points use signed 32-bit coordinates.
  if (roundedX !== (roundedX | 0) || roundedY !== (roundedY | 0)) return null;
  return { x: roundedX, y: roundedY };
}

export interface StarFloatingOptions {
  orbPreload: string;
  chatPreload: string;
  onChange: () => void;
  onFailure: (message: string) => void;
  onOpenMainStar: () => void;
  onChatHidden: (contents: WebContents) => void;
  onOpenLocalPath?: (rawPath: string) => Promise<{ ok: boolean; reason?: string }>;
  onOpenExternal?: (url: string) => void;
  onOpenBayClawLink?: (url: string) => boolean;
  isInspectEnabled?: (contents: WebContents) => boolean;
  autoShow?: boolean;
  onUserVisibilityChange?: (enabled: boolean) => void;
}

export class StarFloatingController {
  private urls: FloatingEntryUrls | null = null;
  private autoShow: boolean;
  private orb: BrowserWindow | null = null;
  private chat: BrowserWindow | null = null;
  private chatReady = false;
  private orbPosition: Point | undefined;
  private chatSize: Size = CHAT_DEFAULT_SIZE;
  private drag: { window: Point; cursor: Point } | null = null;

  constructor(private readonly options: StarFloatingOptions) {
    this.autoShow = options.autoShow ?? false;
  }

  get state(): { enabled: boolean; available: boolean } {
    return { enabled: this.orb !== null, available: this.urls !== null };
  }

  isChatWebContents(contents: WebContents | null): boolean {
    return this.chatReady && this.chat !== null && this.chat.isVisible() &&
      this.chat.webContents === contents && contents.getURL() === this.urls?.chatUrl;
  }

  isTrustedChatSender(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
    return this.isChatWebContents(event.sender) && event.senderFrame === event.sender.mainFrame &&
      event.senderFrame.url === this.urls?.chatUrl;
  }

  ownsWindow(win: BrowserWindow | null): boolean {
    return win !== null && (this.orb === win || this.chat === win);
  }

  setAutoShow(enabled: boolean): void {
    if (this.autoShow === enabled) return;
    this.autoShow = enabled;
    if (enabled && this.urls && !this.orb) void this.openOrb(this.urls, { silent: true });
    if (!enabled && this.orb) this.disable();
  }

  setEntryUrls(urls: FloatingEntryUrls | null): void {
    if (urls?.orbUrl === this.urls?.orbUrl && urls?.chatUrl === this.urls?.chatUrl) return;
    this.urls = urls;
    this.disable();
    if (urls && this.autoShow) void this.openOrb(urls, { silent: true });
  }

  toggle(): void {
    if (this.orb) {
      this.hideByUser();
    } else if (this.urls) {
      this.autoShow = true;
      this.show();
      this.options.onUserVisibilityChange?.(true);
    }
  }

  show(): void {
    if (this.chat?.isVisible()) this.chat.focus();
    else if (!this.orb && this.urls) void this.openOrb(this.urls, { silent: false });
  }

  private hideByUser(): void {
    this.autoShow = false;
    this.disable();
    this.options.onUserVisibilityChange?.(false);
  }

  disable(): void {
    const { orb, chat } = this;
    this.orb = null;
    this.chat = null;
    this.chatReady = false;
    this.drag = null;
    chat?.destroy();
    orb?.destroy();
    this.options.onChange();
  }

  collapseChatToOrb(): void {
    if (!this.chatReady || !this.orb) return;
    this.chat?.hide();
    this.showOrb(this.orb);
  }

  private showOrb(orb: BrowserWindow): void {
    const bounds = orb.getBounds();
    const { workArea } = screen.getDisplayMatching(bounds);
    orb.setBounds(resolveFloatingBounds(workArea, ORB_SIZE, bounds));
    orb.showInactive();
  }

  private watchDisplays(orb: BrowserWindow): void {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refit = (): void => {
      if (this.orb !== orb) return;
      this.drag = null;
      const bounds = orb.getBounds();
      const next = resolveFloatingBounds(screen.getDisplayMatching(bounds).workArea, ORB_SIZE, bounds);
      orb.setBounds(next);
      this.orbPosition = { x: next.x, y: next.y };
      const chat = this.chat;
      if (!chat || !this.chatReady || !chat.isVisible()) return;
      // The user may have moved chat to a different display from the hidden orb.
      const current = chat.getBounds();
      const area = chatWorkArea(screen.getDisplayMatching(current).workArea);
      this.setChatBounds(chat, resolveFloatingBounds(area, this.chatSize, current));
    };
    const schedule = (): void => {
      // Windows can report several changes while moving windows to a surviving display.
      clearTimeout(timer);
      timer = setTimeout(refit, 150);
    };
    screen.on("display-added", schedule);
    screen.on("display-removed", schedule);
    screen.on("display-metrics-changed", schedule);
    orb.once("closed", () => {
      clearTimeout(timer);
      screen.removeListener("display-added", schedule);
      screen.removeListener("display-removed", schedule);
      screen.removeListener("display-metrics-changed", schedule);
    });
  }

  private openMainStar(): void {
    this.collapseChatToOrb();
    this.options.onOpenMainStar();
  }

  private handleChatLink(targetUrl: string): void {
    if (this.options.onOpenBayClawLink?.(targetUrl)) {
      this.collapseChatToOrb();
      return;
    }
    if (isAllowedFloatingExternalUrl(targetUrl)) this.options.onOpenExternal?.(targetUrl);
  }

  private async openOrb(urls: FloatingEntryUrls, { silent }: { silent: boolean }): Promise<void> {
    let orb: BrowserWindow | null = null;
    const fail = (): void => {
      if (this.orb !== orb || this.urls !== urls) return;
      this.disable();
      if (!silent) this.options.onFailure(ORB_FAILURE);
    };
    try {
      const display = screen.getDisplayNearestPoint(this.orbPosition ?? screen.getCursorScreenPoint());
      const win = createFloatingWindow(resolveFloatingBounds(display.workArea, ORB_SIZE, this.orbPosition), this.options.orbPreload, "orb");
      orb = this.orb = win;
      win.once("closed", () => {
        if (this.orb !== win) return;
        this.orb = null;
        this.disable();
      });
      configureFloatingWindow(win, urls.orbUrl, fail);
      this.watchDisplays(win);
      this.bindOrbIpc(win, urls.orbUrl);
      this.options.onChange();
      const supported = await loadFloatingPage(win, urls.orbUrl);
      if (this.orb !== win) return;
      if (supported) this.showOrb(win);
      else fail();
    } catch {
      fail();
    }
  }

  private bindOrbIpc(orb: BrowserWindow, url: string): void {
    const contents = orb.webContents;
    const active = (): boolean => this.orb === orb && orb.isVisible();
    const trusted = (event: IpcMainEvent): boolean => active() && isTrustedFloatingSender(event, contents, url);
    contents.ipc.on("star-floating:orb-drag-start", (event, x: unknown, y: unknown) => {
      if (!trusted(event)) return;
      const cursor = cursorPoint(x, y);
      this.drag = cursor ? { window: orb.getBounds(), cursor } : null;
    });
    contents.ipc.on("star-floating:orb-drag-move", (event, x: unknown, y: unknown) => {
      if (!trusted(event) || !this.drag) return;
      const cursor = cursorPoint(x, y);
      if (!cursor) return;
      const { workArea } = screen.getDisplayNearestPoint(cursor);
      const bounds = resolveDraggedOrbPosition(this.drag.window, this.drag.cursor, cursor, workArea);
      orb.setBounds(bounds);
      this.orbPosition = { x: bounds.x, y: bounds.y };
    });
    contents.ipc.on("star-floating:orb-drag-end", (event) => {
      if (trusted(event)) this.drag = null;
    });
    contents.ipc.on("star-floating:orb-click", (event) => {
      if (trusted(event)) void this.openChat(orb);
    });
    contents.ipc.on("star-floating:orb-context-menu", (event) => {
      if (!trusted(event)) return;
      this.drag = null;
      Menu.buildFromTemplate([
        { label: "打开星舵聊天", click: () => { if (active()) void this.openChat(orb); } },
        { label: "打开星舵主界面", click: () => { if (active()) this.openMainStar(); } },
        { type: "separator" },
        { label: "隐藏星舵浮窗", click: () => { if (active()) this.hideByUser(); } },
      ]).popup({ window: orb });
    });
    contents.ipc.on("star-floating:orb-hide", (event) => {
      if (trusted(event)) this.hideByUser();
    });
  }

  private async openChat(orb: BrowserWindow): Promise<void> {
    if (this.orb !== orb || !this.urls) return;
    const { chatUrl } = this.urls;
    const getBounds = (): Rectangle => {
      const orbBounds = orb.getBounds();
      const { workArea } = screen.getDisplayMatching(orbBounds);
      return resolveAnchoredChatBounds(workArea, orbBounds, this.chatSize);
    };
    let chat = this.chat;
    const fail = (): void => {
      if (this.orb !== orb || this.chat !== chat) return;
      this.chat = null;
      this.chatReady = false;
      chat?.destroy();
      this.showOrb(orb);
      this.options.onFailure(CHAT_FAILURE);
    };
    try {
      if (chat) {
        if (this.chatReady) this.showChat(orb, chat, getBounds());
        return;
      }
      const win = createFloatingWindow(getBounds(), this.options.chatPreload, "chat");
      chat = this.chat = win;
      win.once("closed", () => {
        if (this.chat !== win) return;
        this.chat = null;
        this.chatReady = false;
        this.showOrb(orb);
      });
      configureFloatingWindow(win, chatUrl, fail, (targetUrl) => this.handleChatLink(targetUrl));
      this.bindChat(win);
      const supported = await loadFloatingPage(win, chatUrl);
      if (this.chat !== win) return;
      if (!supported) {
        fail();
        return;
      }
      this.chatReady = true;
      this.showChat(orb, win, getBounds());
    } catch {
      fail();
    }
  }

  private setChatBounds(chat: BrowserWindow, bounds: Rectangle): void {
    // On a small display the native constraints must permit the clamped bounds.
    chat.setMinimumSize(Math.min(CHAT_MIN_SIZE.width, bounds.width), Math.min(CHAT_MIN_SIZE.height, bounds.height));
    chat.setBounds(bounds);
  }

  private showChat(orb: BrowserWindow, chat: BrowserWindow, bounds: Rectangle): void {
    this.setChatBounds(chat, bounds);
    this.drag = null;
    orb.hide();
    chat.show();
  }

  private bindChat(chat: BrowserWindow): void {
    const contents = chat.webContents;
    installContextMenu(chat, {
      webContents: contents,
      getServerUrl: () => null,
      isInspectEnabled: () => this.options.isInspectEnabled?.(contents) ?? false,
      includeNavigation: false,
    });
    const trusted = (event: IpcMainEvent | IpcMainInvokeEvent): boolean =>
      this.chat === chat && this.isTrustedChatSender(event);
    // Native close and in-app links can hide the cached renderer without
    // going through its collapse button or unmounting the voice hook.
    chat.on("hide", () => this.options.onChatHidden(contents));
    contents.ipc.on("star-floating:chat-collapse", (event) => {
      if (trusted(event)) this.collapseChatToOrb();
    });
    contents.ipc.on("star-floating:chat-open-main", (event) => {
      if (trusted(event)) this.openMainStar();
    });
    contents.ipc.handle("star-floating:chat-open-local-path", (event, rawPath: unknown) => {
      if (!trusted(event)) return { ok: false, reason: "untrusted_origin" };
      if (typeof rawPath !== "string") return { ok: false, reason: "invalid_path" };
      return this.options.onOpenLocalPath?.(rawPath) ?? { ok: false, reason: "unsupported" };
    });
    // Only a user resize should change the preferred size. A change in display
    // scale can trigger a normal resize even before screen metrics are updated.
    chat.on("will-resize", (_event, { width, height }) => {
      if (!this.chatReady || !chat.isVisible()) return;
      this.chatSize = {
        width: Math.min(CHAT_MAX_SIZE.width, Math.max(CHAT_MIN_SIZE.width, width)),
        height: Math.min(CHAT_MAX_SIZE.height, Math.max(CHAT_MIN_SIZE.height, height)),
      };
    });
    chat.on("close", (event) => {
      if (this.chat !== chat || !this.chatReady) return;
      event.preventDefault();
      this.collapseChatToOrb();
    });
    contents.on("will-prevent-unload", (event) => event.preventDefault());
    let unresponsive = false;
    chat.on("unresponsive", () => { unresponsive = true; });
    chat.on("responsive", () => { unresponsive = false; });
    contents.on("before-input-event", (event, input) => {
      // A responsive page owns Escape so it can dismiss menus and IME first.
      if (!unresponsive || !input || input.type !== "keyDown" || input.key !== "Escape" || input.isComposing || input.isAutoRepeat) return;
      event.preventDefault();
      this.collapseChatToOrb();
    });
  }
}
