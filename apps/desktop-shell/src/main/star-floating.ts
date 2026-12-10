import { BrowserWindow, screen } from "electron";
import type { Input, IpcMainEvent, Point, Rectangle, Size } from "electron";
import { buildSecureWebPreferences } from "./window-security";

const MARGIN = 16;
const ORB_SIZE = { width: 76, height: 76 };
const CHAT_SIZE = { width: 400, height: 580 };
const CHAT_LOAD_TIMEOUT_MS = 10_000;
const ORB_FAILURE = "无法显示星舵光球。可从系统托盘重试。";
const CHAT_FAILURE = "无法打开星舵浮窗聊天。请确认本地星舵已登录且支持浮窗，再点击光球重试。";
const CHAT_SUPPORT_CHECK = `document.querySelector('meta[name="star-floating-chat"]')?.content === '1'`;

const ORB_HTML = `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>星舵浮窗</title>
<style>
  body { margin: 0; display: grid; justify-items: center; }
  .grip { width: 42px; height: 12px; display: grid; place-items: center; -webkit-app-region: drag; }
  .grip::after { content: ''; width: 24px; height: 4px; border-radius: 4px;
    background: #a6b6da; box-shadow: 0 0 0 1px #35375c; }
  button { width: 62px; height: 62px; padding: 0; border: 1px solid #c4cefc;
    border-radius: 50%; cursor: pointer; -webkit-app-region: no-drag;
    background: radial-gradient(ellipse at 33% 25%, #efffff 0%, #b9fbf8 13%, transparent 42%),
      radial-gradient(ellipse at 72% 72%, #9b7aef 5%, transparent 57%),
      radial-gradient(ellipse at 36% 48%, #57dddb 0%, #576fb2 64%, #363365 90%); }
  button:focus-visible { outline: 2px solid #fff; outline-offset: -5px; }
</style>
<body><div class="grip" title="拖动星舵浮窗"></div>
<button type="button" aria-label="打开星舵聊天" title="打开星舵聊天"></button></body>
</html>`;
const ORB_URL = `data:text/html;base64,${Buffer.from(ORB_HTML).toString("base64")}`;

export function resolveFloatingChatUrl(entryUrl: string, workbenchPort: number): string | null {
  if (!Number.isInteger(workbenchPort) || workbenchPort < 1 || workbenchPort > 65535) return null;
  try {
    const url = new URL(entryUrl);
    if (
      url.origin !== new URL(`http://127.0.0.1:${workbenchPort}`).origin ||
      url.username || url.password ||
      (url.pathname !== "/star" && url.pathname !== "/star/")
    ) return null;
    const chat = new URL("/star", url.origin);
    chat.searchParams.set("floating", "chat");
    return chat.href;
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
    x: Math.max(workArea.x, Math.min(position?.x ?? right - MARGIN, right)),
    y: Math.max(workArea.y, Math.min(position?.y ?? bottom - MARGIN, bottom)),
    width,
    height,
  };
}

export function shouldCollapseFloatingChat(input: Input): boolean {
  return input.type === "keyDown" && input.key === "Escape" && !input.isComposing && !input.isAutoRepeat;
}

/** The only IPC accepted by either window comes from the local orb document. */
export function isFloatingOrbClick(event: IpcMainEvent, contents: Electron.WebContents): boolean {
  const frame = event.senderFrame;
  return event.sender === contents && frame !== null &&
    frame === contents.mainFrame && frame.url === ORB_URL;
}

function lockFloatingNavigation(contents: Electron.WebContents): void {
  // The only document load is the URL selected by the main process.
  contents.on("will-frame-navigate", (event) => event.preventDefault());
  contents.on("will-redirect", (event) => event.preventDefault());
  contents.on("will-attach-webview", (event) => event.preventDefault());
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
}

interface StarFloatingOptions {
  orbPreload: string;
  onChange: () => void;
  onFailure: (message: string) => void;
}

export class StarFloatingController {
  private chatUrl: string | null = null;
  private orb: BrowserWindow | null = null;
  private chat: BrowserWindow | null = null;
  private chatReady = false;

  constructor(private readonly options: StarFloatingOptions) {}

  get state(): { enabled: boolean; available: boolean } {
    return { enabled: this.orb !== null, available: this.chatUrl !== null };
  }

  setEntryUrl(url: string | null): void {
    if (this.chatUrl === url) return;
    this.chatUrl = url;
    this.disable();
  }

  toggle(): void {
    if (this.orb) {
      this.disable();
    } else if (this.chatUrl) {
      void this.openOrb().catch(() => {
        this.disable();
        this.options.onFailure(ORB_FAILURE);
      });
    }
  }

  disable(): void {
    const { orb, chat } = this;
    this.orb = null;
    this.chat = null;
    this.chatReady = false;
    chat?.destroy();
    orb?.destroy();
    this.options.onChange();
  }

  private async openOrb(): Promise<void> {
    const workArea = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    const orb = new BrowserWindow({
      ...resolveFloatingBounds(workArea, ORB_SIZE),
      show: false,
      transparent: true,
      frame: false,
      hasShadow: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      webPreferences: buildSecureWebPreferences(this.options.orbPreload),
    });
    this.orb = orb;
    orb.on("closed", () => {
      if (this.orb !== orb) return;
      this.orb = null;
      this.disable();
    });
    const contents = orb.webContents;
    lockFloatingNavigation(contents);
    contents.on("render-process-gone", () => this.failOrb(orb));
    contents.ipc.on("star-floating:click", (event) => {
      if (this.orb === orb && orb.isVisible() && isFloatingOrbClick(event, contents)) {
        void this.openChat().catch(() => this.reportChatFailure(orb));
      }
    });
    try {
      if (process.platform === "darwin") {
        // Keep the orb on desktop Spaces without transforming the app or covering fullscreen apps.
        orb.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: false, skipTransformProcessType: true });
      }
      this.options.onChange();
      await orb.loadURL(ORB_URL);
      if (this.orb === orb) this.showOrb(orb);
    } catch {
      this.failOrb(orb);
    }
  }

  private failOrb(orb: BrowserWindow): void {
    if (this.orb !== orb) return;
    this.disable();
    this.options.onFailure(ORB_FAILURE);
  }

  private reportChatFailure(orb: BrowserWindow): void {
    if (this.orb !== orb) return;
    const chat = this.chat;
    this.chat = null;
    this.chatReady = false;
    chat?.destroy();
    this.showOrb(orb);
    this.options.onFailure(CHAT_FAILURE);
  }

  private showOrb(orb: BrowserWindow): void {
    const bounds = orb.getBounds();
    const workArea = screen.getDisplayMatching(bounds).workArea;
    orb.setBounds(resolveFloatingBounds(workArea, ORB_SIZE, bounds));
    orb.showInactive();
  }

  private async openChat(): Promise<void> {
    const { orb, chatUrl } = this;
    if (!orb || !chatUrl) return;
    if (this.chat) {
      if (this.chatReady) {
        const bounds = this.chat.getBounds();
        const display = screen.getDisplayMatching(bounds);
        this.chat.setBounds(resolveFloatingBounds(display.workArea, bounds, bounds));
        orb.hide();
        this.chat.show();
      }
      return;
    }
    const workArea = screen.getDisplayMatching(orb.getBounds()).workArea;
    const chat = new BrowserWindow({
      ...resolveFloatingBounds(workArea, CHAT_SIZE),
      title: "星舵聊天",
      show: false,
      autoHideMenuBar: true,
      fullscreenable: false,
      maximizable: false,
      minimizable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      webPreferences: buildSecureWebPreferences(undefined, { partition: "persist:star" }),
    });
    this.chat = chat;
    chat.removeMenu();
    if (process.platform === "darwin") {
      chat.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: false, skipTransformProcessType: true });
    }
    const contents = chat.webContents;
    const chatSession = contents.session;
    lockFloatingNavigation(contents);
    const blockDownload = (event: Electron.Event, _item: Electron.DownloadItem, source: Electron.WebContents): void => {
      if (source === contents) event.preventDefault();
    };
    chatSession.on("will-download", blockDownload);
    const fail = (): void => {
      if (this.chat === chat) this.reportChatFailure(orb);
    };
    const timeout = setTimeout(fail, CHAT_LOAD_TIMEOUT_MS);
    chat.on("close", (event) => {
      if (this.chat !== chat || !this.chatReady) return;
      event.preventDefault();
      chat.hide();
      this.showOrb(orb);
    });
    chat.on("closed", () => {
      clearTimeout(timeout);
      chatSession.removeListener("will-download", blockDownload);
      if (this.chat !== chat) return;
      this.chat = null;
      this.chatReady = false;
      this.showOrb(orb);
    });
    contents.on("will-prevent-unload", (event) => event.preventDefault());
    contents.on("before-input-event", (event, input) => {
      if (!shouldCollapseFloatingChat(input)) return;
      event.preventDefault();
      chat.close();
    });
    contents.on("render-process-gone", fail);
    contents.on("did-navigate-in-page", (_event, url, isMainFrame) => {
      if (isMainFrame && url !== chatUrl) fail();
    });
    let successfulResponse = false;
    contents.once("did-navigate", (_event, url, code) => {
      successfulResponse = url === chatUrl && code >= 200 && code < 300;
    });
    // loadURL resolves after did-finish-load and rejects on failed/aborted navigation.
    try {
      await chat.loadURL(chatUrl);
      if (this.chat !== chat) return;
      const supported = successfulResponse && contents.getURL() === chatUrl &&
        await contents.executeJavaScript(CHAT_SUPPORT_CHECK) === true;
      if (this.chat !== chat) return;
      if (!supported || contents.getURL() !== chatUrl) {
        fail();
        return;
      }
      clearTimeout(timeout);
      this.chatReady = true;
      chat.setBounds(resolveFloatingBounds(screen.getDisplayMatching(orb.getBounds()).workArea, CHAT_SIZE));
      orb.hide();
      chat.show();
    } catch {
      fail();
    }
  }
}
