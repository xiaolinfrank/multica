import type { MenuItemConstructorOptions } from "electron";
import type { DesktopViewId } from "../shared/types";

export interface ApplicationMenuActions {
  openServerSettings: () => void;
  openSystemPermissions?: () => void;
  checkForUpdates: () => void;
  syncCliAndSkills: () => void;
  syncUnifiedLogin?: () => void;
  goBack: () => void;
  goForward: () => void;
  copyCurrentUrl: () => void;
  focusAddressBar?: () => void;
  copyShareUrl?: () => void;
  openCurrentPageInBrowser: () => void;
  selectView?: (view: DesktopViewId) => void;
  toggleStarFloating?: () => void;
  newTab?: () => void;
  closeActiveTabOrWindow?: () => void;
  reopenClosedTab?: () => void;
  selectNextTab?: () => void;
  selectPreviousTab?: () => void;
}

export interface BuildApplicationMenuOptions {
  platform: NodeJS.Platform;
  appName: string;
  starEnabled?: boolean;
  starFloating?: { enabled: boolean; available: boolean };
  actions: ApplicationMenuActions;
}

function viewMenu({ actions, starEnabled, starFloating }: BuildApplicationMenuOptions): MenuItemConstructorOptions {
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
    );
  }
  if (starEnabled !== false && starFloating && actions.toggleStarFloating) {
    viewItems.push({
      label: "Star Floating Orb",
      type: "checkbox",
      checked: starFloating.enabled,
      enabled: starFloating.enabled || starFloating.available,
      click: () => actions.toggleStarFloating?.(),
    });
  }
  if (viewItems.length > 0) viewItems.push({ type: "separator" });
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
      ...(actions.focusAddressBar ? [{
        label: "Open Link…",
        accelerator: "CmdOrCtrl+L",
        click: () => actions.focusAddressBar?.(),
      }] : []),
      { label: "Copy Current URL", click: () => actions.copyCurrentUrl() },
      ...(actions.copyShareUrl ? [{
        label: "Copy Share Link",
        click: () => actions.copyShareUrl?.(),
      }] : []),
      {
        label: "Open Current Page in Browser",
        click: () => actions.openCurrentPageInBrowser(),
      },
    ],
  };
}

function tabMenu(
  actions: ApplicationMenuActions,
): MenuItemConstructorOptions | null {
  const lifecycleItems: MenuItemConstructorOptions[] = [];
  if (actions.newTab) {
    lifecycleItems.push({
      label: "New Tab",
      accelerator: "CmdOrCtrl+T",
      click: () => actions.newTab?.(),
    });
  }
  if (actions.closeActiveTabOrWindow) {
    lifecycleItems.push({
      label: "Close Tab",
      accelerator: "CmdOrCtrl+W",
      click: () => actions.closeActiveTabOrWindow?.(),
    });
  }
  if (actions.reopenClosedTab) {
    lifecycleItems.push({
      label: "Reopen Closed Tab",
      accelerator: "CmdOrCtrl+Shift+T",
      click: () => actions.reopenClosedTab?.(),
    });
  }

  const cycleItems: MenuItemConstructorOptions[] = [];
  if (actions.selectNextTab) {
    cycleItems.push({
      label: "Next Tab",
      accelerator: "Ctrl+Tab",
      click: () => actions.selectNextTab?.(),
    });
  }
  if (actions.selectPreviousTab) {
    cycleItems.push({
      label: "Previous Tab",
      accelerator: "Ctrl+Shift+Tab",
      click: () => actions.selectPreviousTab?.(),
    });
  }

  if (lifecycleItems.length === 0 && cycleItems.length === 0) return null;

  const submenu: MenuItemConstructorOptions[] = [...lifecycleItems];
  if (lifecycleItems.length > 0 && cycleItems.length > 0) {
    submenu.push({ type: "separator" });
  }
  submenu.push(...cycleItems);

  return {
    label: "Tab",
    submenu,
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

  const permissionsItems: MenuItemConstructorOptions[] = actions.openSystemPermissions
    ? [{ label: "System Permissions…", click: () => actions.openSystemPermissions?.() }]
    : [];

  if (!isMac) {
    return {
      label: appName,
      submenu: [
        serverSettings,
        checkForUpdates,
        syncCliAndSkills,
        ...unifiedLoginItems,
        ...permissionsItems,
        { type: "separator" },
        ...(actions.closeActiveTabOrWindow ? [] : [{ role: "close" as const }]),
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
      ...permissionsItems,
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
  const tabs = tabMenu(actions);
  return [
    appMenu(isMac, appName, actions),
    { role: "editMenu" },
    viewMenu(options),
    navigateMenu(isMac, actions),
    ...(tabs ? [tabs] : []),
    { role: "windowMenu" },
  ];
}
