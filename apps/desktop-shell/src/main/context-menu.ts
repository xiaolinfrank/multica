import type {
  BrowserWindow,
  ContextMenuParams,
  MenuItemConstructorOptions,
  WebContents,
} from "electron";
import { isSameServerOrigin } from "../shared/url-protocol";
import { isSafeExternalUrl, isTrustedWebOrigin, openExternalSafely } from "./window-security";

export interface ContextMenuEditFlags {
  canUndo: boolean;
  canRedo: boolean;
  canCut: boolean;
  canCopy: boolean;
  canPaste: boolean;
  canSelectAll: boolean;
}

export interface ContextMenuInput {
  x: number;
  y: number;
  isEditable: boolean;
  selectionText: string;
  linkURL: string;
  mediaType: string;
  hasImageContents: boolean;
  misspelledWord: string;
  dictionarySuggestions: readonly string[];
  editFlags: ContextMenuEditFlags;
}

export interface ContextMenuContext {
  currentUrl: string;
  serverUrl: string | null;
  canGoBack: boolean;
  canGoForward: boolean;
  includeInspect: boolean;
  includeNavigation?: boolean;
  supportsTabs?: boolean;
  supportsNewWindow?: boolean;
}

export type ContextMenuAction =
  | { type: "undo" }
  | { type: "redo" }
  | { type: "cut" }
  | { type: "copy" }
  | { type: "paste" }
  | { type: "selectAll" }
  | { type: "replaceMisspelling"; suggestion: string }
  | { type: "addToDictionary"; word: string }
  | { type: "openLinkNewTab"; url: string }
  | { type: "openLinkNewWindow"; url: string }
  | { type: "openLinkExternal"; url: string }
  | { type: "copyLink"; url: string }
  | { type: "copyImage"; x: number; y: number }
  | { type: "back" }
  | { type: "forward" }
  | { type: "reload" }
  | { type: "copyPageUrl"; url: string }
  | { type: "openPageExternal"; url: string }
  | { type: "inspect"; x: number; y: number };

export type ContextMenuEntry =
  | { type: "separator" }
  | { type: "item"; label: string; enabled: boolean; action: ContextMenuAction };

const SEPARATOR: ContextMenuEntry = { type: "separator" };

function menuItem(
  label: string,
  enabled: boolean,
  action: ContextMenuAction,
): ContextMenuEntry {
  return { type: "item", label, enabled, action };
}

/** Drops leading/trailing separators and collapses runs of them. */
function normalizeSeparators(entries: readonly ContextMenuEntry[]): ContextMenuEntry[] {
  const normalized: ContextMenuEntry[] = [];
  for (const entry of entries) {
    if (entry.type === "separator" && normalized.length === 0) continue;
    if (
      entry.type === "separator" &&
      normalized[normalized.length - 1]?.type === "separator"
    ) {
      continue;
    }
    normalized.push(entry);
  }
  while (normalized[normalized.length - 1]?.type === "separator") normalized.pop();
  return normalized;
}

/**
 * Builds the native menu for a right-click the page did not handle itself.
 * BayClaw's own React menus call `preventDefault()` on `contextmenu`, so this
 * only covers inputs, text selections, links, images, and empty canvas.
 */
export function buildContextMenuEntries(
  params: ContextMenuInput,
  ctx: ContextMenuContext,
): ContextMenuEntry[] {
  const entries: ContextMenuEntry[] = [];
  const flags = params.editFlags;
  const hasSelection = params.selectionText.trim() !== "";
  const hasSafeLink = params.linkURL !== "" && isSafeExternalUrl(params.linkURL);
  const hasImage = params.mediaType === "image" && params.hasImageContents;

  if (params.isEditable && params.misspelledWord !== "") {
    for (const suggestion of params.dictionarySuggestions.slice(0, 5)) {
      entries.push(
        menuItem(suggestion, true, { type: "replaceMisspelling", suggestion }),
      );
    }
    entries.push(
      menuItem("Add to Dictionary", true, {
        type: "addToDictionary",
        word: params.misspelledWord,
      }),
    );
    entries.push(SEPARATOR);
  }

  if (hasSafeLink) {
    if (ctx.serverUrl && isSameServerOrigin(params.linkURL, ctx.serverUrl)) {
      if (ctx.supportsTabs === true) {
        entries.push(
          menuItem("Open Link in New Tab", true, {
            type: "openLinkNewTab",
            url: params.linkURL,
          }),
        );
      }
      if (ctx.supportsNewWindow !== false) {
        entries.push(
          menuItem("Open Link in New Window", true, {
            type: "openLinkNewWindow",
            url: params.linkURL,
          }),
        );
      }
    }
    entries.push(
      menuItem("Open Link in Browser", true, {
        type: "openLinkExternal",
        url: params.linkURL,
      }),
    );
    entries.push(
      menuItem("Copy Link Address", true, { type: "copyLink", url: params.linkURL }),
    );
    entries.push(SEPARATOR);
  }

  if (hasImage) {
    entries.push(
      menuItem("Copy Image", true, { type: "copyImage", x: params.x, y: params.y }),
    );
    entries.push(SEPARATOR);
  }

  if (params.isEditable) {
    entries.push(menuItem("Undo", flags.canUndo, { type: "undo" }));
    entries.push(menuItem("Redo", flags.canRedo, { type: "redo" }));
    entries.push(SEPARATOR);
    entries.push(menuItem("Cut", flags.canCut, { type: "cut" }));
    entries.push(menuItem("Copy", hasSelection && flags.canCopy, { type: "copy" }));
    entries.push(menuItem("Paste", flags.canPaste, { type: "paste" }));
    entries.push(menuItem("Select All", flags.canSelectAll, { type: "selectAll" }));
  }

  if (!params.isEditable && hasSelection && flags.canCopy) {
    entries.push(menuItem("Copy", true, { type: "copy" }));
  }

  const isPlainCanvas =
    !params.isEditable && !hasSafeLink && !hasImage && !(hasSelection && flags.canCopy);
  if (isPlainCanvas) {
    if (ctx.includeNavigation !== false) {
      entries.push(menuItem("Back", ctx.canGoBack, { type: "back" }));
      entries.push(menuItem("Forward", ctx.canGoForward, { type: "forward" }));
    }
    entries.push(menuItem("Reload", true, { type: "reload" }));
    if (ctx.serverUrl && isTrustedWebOrigin(ctx.currentUrl, ctx.serverUrl)) {
      entries.push(SEPARATOR);
      entries.push(
        menuItem("Copy Current URL", true, { type: "copyPageUrl", url: ctx.currentUrl }),
      );
      entries.push(
        menuItem("Open Current Page in Browser", true, {
          type: "openPageExternal",
          url: ctx.currentUrl,
        }),
      );
    }
  }

  if (ctx.includeInspect) {
    entries.push(SEPARATOR);
    entries.push(
      menuItem("Inspect Element", true, { type: "inspect", x: params.x, y: params.y }),
    );
  }

  return normalizeSeparators(entries);
}

export interface ContextMenuActionHost {
  openExternal: (url: string) => void;
  copyText: (text: string) => void;
  copyImageAt: (x: number, y: number) => void;
  inspectElement: (x: number, y: number) => void;
  openNewTab?: (url: string) => void;
  openWindow?: (url: string) => void;
  goBack: () => void;
  goForward: () => void;
  reload: () => void;
  edit: (
    action:
      | "undo"
      | "redo"
      | "cut"
      | "copy"
      | "paste"
      | "selectAll"
      | "replaceMisspelling"
      | "addToDictionary",
    value: string,
  ) => void;
}

/** Applies a chosen menu action through the injected host. */
export function executeContextMenuAction(
  action: ContextMenuAction,
  host: ContextMenuActionHost,
): void {
  switch (action.type) {
    case "undo":
      host.edit("undo", "");
      return;
    case "redo":
      host.edit("redo", "");
      return;
    case "cut":
      host.edit("cut", "");
      return;
    case "copy":
      host.edit("copy", "");
      return;
    case "paste":
      host.edit("paste", "");
      return;
    case "selectAll":
      host.edit("selectAll", "");
      return;
    case "replaceMisspelling":
      host.edit("replaceMisspelling", action.suggestion);
      return;
    case "addToDictionary":
      host.edit("addToDictionary", action.word);
      return;
    case "openLinkNewTab":
      host.openNewTab?.(action.url);
      return;
    case "openLinkNewWindow":
      host.openWindow?.(action.url);
      return;
    case "openLinkExternal":
    case "openPageExternal":
      host.openExternal(action.url);
      return;
    case "copyLink":
    case "copyPageUrl":
      host.copyText(action.url);
      return;
    case "copyImage":
      host.copyImageAt(action.x, action.y);
      return;
    case "back":
      host.goBack();
      return;
    case "forward":
      host.goForward();
      return;
    case "reload":
      host.reload();
      return;
    case "inspect":
      host.inspectElement(action.x, action.y);
      return;
  }
}

export interface InstallContextMenuOptions {
  getServerUrl: () => string | null;
  openNewTab?: (url: string) => void;
  openNewWindow?: (url: string) => void;
  isInspectEnabled: (webContents: WebContents) => boolean;
  includeNavigation?: boolean;
  /**
   * The content to attach to. Defaults to `win.webContents`; pass a
   * `WebContentsView`'s contents so the menu still pops up on the window.
   */
  webContents?: WebContents;
}

/** Electron is required lazily so Node tests can import the builder above. */
function electronRuntime(): typeof import("electron") {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require("electron") as typeof import("electron");
}

function createActionHost(
  win: BrowserWindow,
  electron: typeof import("electron"),
  options: InstallContextMenuOptions,
): ContextMenuActionHost {
  const webContents = options.webContents ?? win.webContents;
  return {
    openExternal: (url) => {
      void openExternalSafely(url);
    },
    copyText: (text) => {
      void electron.clipboard.writeText(text).catch(() => undefined);
    },
    copyImageAt: (x, y) => {
      webContents.copyImageAt(x, y);
    },
    inspectElement: (x, y) => {
      webContents.inspectElement(x, y);
    },
    ...(options.openNewTab ? { openNewTab: options.openNewTab } : {}),
    ...(options.openNewWindow ? { openWindow: options.openNewWindow } : {}),
    goBack: () => {
      webContents.navigationHistory.goBack();
    },
    goForward: () => {
      webContents.navigationHistory.goForward();
    },
    reload: () => {
      webContents.reload();
    },
    edit: (action, value) => {
      switch (action) {
        case "undo":
          webContents.undo();
          return;
        case "redo":
          webContents.redo();
          return;
        case "cut":
          webContents.cut();
          return;
        case "copy":
          webContents.copy();
          return;
        case "paste":
          webContents.paste();
          return;
        case "selectAll":
          webContents.selectAll();
          return;
        case "replaceMisspelling":
          webContents.replaceMisspelling(value);
          return;
        case "addToDictionary":
          webContents.session.addWordToSpellCheckerDictionary(value);
          return;
      }
    },
  };
}

function toTemplate(
  entries: readonly ContextMenuEntry[],
  host: ContextMenuActionHost,
): MenuItemConstructorOptions[] {
  return entries.map((entry): MenuItemConstructorOptions => {
    if (entry.type === "separator") return { type: "separator" };
    return {
      label: entry.label,
      enabled: entry.enabled,
      click: () => {
        executeContextMenuAction(entry.action, host);
      },
    };
  });
}

function toEditFlags(flags: ContextMenuParams["editFlags"]): ContextMenuEditFlags {
  return {
    canUndo: flags.canUndo,
    canRedo: flags.canRedo,
    canCut: flags.canCut,
    canCopy: flags.canCopy,
    canPaste: flags.canPaste,
    canSelectAll: flags.canSelectAll,
  };
}

/** Attaches the native right-click fallback menu to a window. */
export function installContextMenu(
  win: BrowserWindow,
  options: InstallContextMenuOptions,
): void {
  const electron = electronRuntime();
  const targetContents = options.webContents ?? win.webContents;

  targetContents.on("context-menu", (_event, params) => {
    const webContents = targetContents;
    const serverUrl = options.getServerUrl();
    const entries = buildContextMenuEntries(
      {
        x: params.x,
        y: params.y,
        isEditable: params.isEditable,
        selectionText: params.selectionText,
        linkURL: params.linkURL,
        mediaType: params.mediaType,
        hasImageContents: params.hasImageContents,
        misspelledWord: params.misspelledWord,
        dictionarySuggestions: params.dictionarySuggestions,
        editFlags: toEditFlags(params.editFlags),
      },
      {
        currentUrl: webContents.getURL(),
        serverUrl,
        canGoBack: webContents.navigationHistory.canGoBack(),
        canGoForward: webContents.navigationHistory.canGoForward(),
        includeInspect: options.isInspectEnabled(webContents),
        includeNavigation: options.includeNavigation,
        supportsTabs: typeof options.openNewTab === "function",
        supportsNewWindow: typeof options.openNewWindow === "function",
      },
    );
    if (entries.length === 0) return;

    const menu = electron.Menu.buildFromTemplate(
      toTemplate(entries, createActionHost(win, electron, options)),
    );
    menu.popup({ window: win });
  });
}
