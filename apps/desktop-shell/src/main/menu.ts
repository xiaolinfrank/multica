import type { MenuItemConstructorOptions } from "electron";
import type { DesktopViewId } from "../shared/types";

export interface ApplicationMenuActions {
  openServerSettings: () => void;
  checkForUpdates: () => void;
  syncCliAndSkills: () => void;
  syncUnifiedLogin?: () => void;
  goBack: () => void;
  goForward: () => void;
  copyCurrentUrl: () => void;
  openCurrentPageInBrowser: () => void;
  selectView?: (view: DesktopViewId) => void;
}

export interface BuildApplicationMenuOptions {
  platform: NodeJS.Platform;
  appName: string;
  starEnabled?: boolean;
  actions: ApplicationMenuActions;
}

function viewMenu(
  actions: ApplicationMenuActions,
  starEnabled?: boolean,
): MenuItemConstructorOptions {
  const viewItems: MenuItemConstructorOptions[] = [];
  if (actions.selectView) {
    const select = actions.selectView;
    viewItems.push(
      {
        label: "Star Assistant",
        accelerator: "CmdOrCtrl+1",
        enabled: starEnabled !== false,
        click: () => select("star"),
      },
      {
        label: "Team Space",
        accelerator: "CmdOrCtrl+2",
        click: () => select("bayclaw"),
      },
      {
        label: "Local Agents Monitor",
        accelerator: "CmdOrCtrl+3",
        click: () => select("monitor"),
      },
      { type: "separator" },
    );
  }
  return {
    label: "View",
    submenu: [
      ...viewItems,
      { role: "reload" },
      { role: "forceReload" },
      { role: "toggleDevTools" },
      { type: "separator" },
      { role: "resetZoom" },
      { role: "zoomIn" },
      { role: "zoomOut" },
      { type: "separator" },
      { role: "togglefullscreen" },
    ],
  };
}

/**
 * Navigate entries deliberately omit `Cmd+[` / `Cmd+]` on macOS: BayClaw's own
 * web shortcuts own those chords (they respect editable fields and user
 * remapping), and a native accelerator would silently hijack them.
 */
function navigateMenu(
  isMac: boolean,
  actions: ApplicationMenuActions,
): MenuItemConstructorOptions {
  return {
    label: "Navigate",
    submenu: [
      {
        label: "Back",
        ...(isMac ? {} : { accelerator: "Alt+Left" }),
        click: () => actions.goBack(),
      },
      {
        label: "Forward",
        ...(isMac ? {} : { accelerator: "Alt+Right" }),
        click: () => actions.goForward(),
      },
      { type: "separator" },
      { label: "Copy Current URL", click: () => actions.copyCurrentUrl() },
      {
        label: "Open Current Page in Browser",
        click: () => actions.openCurrentPageInBrowser(),
      },
    ],
  };
}

function appMenu(
  isMac: boolean,
  appName: string,
  actions: ApplicationMenuActions,
): MenuItemConstructorOptions {
  const serverSettings: MenuItemConstructorOptions = {
    label: "Server Settings…",
    accelerator: "CmdOrCtrl+,",
    click: () => actions.openServerSettings(),
  };
  const checkForUpdates: MenuItemConstructorOptions = {
    label: "Check for Updates…",
    click: () => actions.checkForUpdates(),
  };
  const syncCliAndSkills: MenuItemConstructorOptions = {
    label: "Sync CLI & Agent Skills…",
    click: () => actions.syncCliAndSkills(),
  };
  const unifiedLoginItems: MenuItemConstructorOptions[] =
    actions.syncUnifiedLogin
      ? [
          {
            label: "Sync Unified Login…",
            click: () => actions.syncUnifiedLogin?.(),
          },
        ]
      : [];

  if (!isMac) {
    return {
      label: appName,
      submenu: [
        serverSettings,
        checkForUpdates,
        syncCliAndSkills,
        ...unifiedLoginItems,
        { type: "separator" },
        { role: "close" },
        { role: "quit" },
      ],
    };
  }

  // One app menu only: `{ role: "appMenu" }` plus an explicit app-named menu
  // produced a duplicated `BayClaw` entry in the macOS menu bar.
  return {
    label: appName,
    submenu: [
      { role: "about" },
      checkForUpdates,
      syncCliAndSkills,
      ...unifiedLoginItems,
      { type: "separator" },
      serverSettings,
      { type: "separator" },
      { role: "services" },
      { type: "separator" },
      { role: "hide" },
      { role: "hideOthers" },
      { role: "unhide" },
      { type: "separator" },
      { role: "quit" },
    ],
  };
}

/** Pure template builder shared by the real shell and its tests. */
export function buildApplicationMenuTemplate(
  options: BuildApplicationMenuOptions,
): MenuItemConstructorOptions[] {
  const { platform, appName, actions } = options;
  const isMac = platform === "darwin";
  return [
    appMenu(isMac, appName, actions),
    { role: "editMenu" },
    viewMenu(actions, options.starEnabled),
    navigateMenu(isMac, actions),
    { role: "windowMenu" },
  ];
}
