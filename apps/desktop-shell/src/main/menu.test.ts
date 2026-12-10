// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import type { MenuItemConstructorOptions } from "electron";
import { buildApplicationMenuTemplate } from "./menu";

function createActions() {
  return {
    openServerSettings: vi.fn(),
    checkForUpdates: vi.fn(),
    syncCliAndSkills: vi.fn(),
    goBack: vi.fn(),
    goForward: vi.fn(),
    copyCurrentUrl: vi.fn(),
    openCurrentPageInBrowser: vi.fn(),
  };
}

function submenuOf(menu: MenuItemConstructorOptions): MenuItemConstructorOptions[] {
  if (!Array.isArray(menu.submenu)) throw new Error(`menu ${menu.label} has no submenu array`);
  return menu.submenu;
}

function findMenu(
  template: MenuItemConstructorOptions[],
  label: string,
): MenuItemConstructorOptions {
  const menu = template.find((item) => item.label === label);
  if (!menu) throw new Error(`missing menu: ${label}`);
  return menu;
}

function findItem(
  menu: MenuItemConstructorOptions,
  label: string,
): MenuItemConstructorOptions {
  const item = submenuOf(menu).find((candidate) => candidate.label === label);
  if (!item) throw new Error(`missing item: ${label}`);
  return item;
}

function invoke(item: MenuItemConstructorOptions): void {
  if (!item.click) throw new Error(`item ${item.label} has no click handler`);
  (item.click as unknown as () => void)();
}

describe("Star Floating Orb in the View menu", () => {
  it.each([
    { available: false, enabled: false },
    { available: true, enabled: false },
    { available: true, enabled: true },
  ])("reflects $available availability and $enabled checked state", (starFloating) => {
    const actions = { ...createActions(), selectView: vi.fn(), toggleStarFloating: vi.fn() };
    const template = buildApplicationMenuTemplate({ platform: "darwin", appName: "BayClaw", starEnabled: true, starFloating, actions });
    const view = findMenu(template, "View");
    const item = findItem(view, "Star Floating Orb");
    expect(submenuOf(view).slice(0, 3).map((entry) => entry.label))
      .toEqual(["Star Assistant", "Team Space", "Star Floating Orb"]);
    expect(item).toMatchObject({ type: "checkbox", checked: starFloating.enabled, enabled: starFloating.available });
    expect(item.accelerator).toBeUndefined();
    if (item.enabled) {
      invoke(item);
      expect(actions.toggleStarFloating).toHaveBeenCalledOnce();
    }
  });
});

function roles(menu: MenuItemConstructorOptions): string[] {
  return submenuOf(menu)
    .map((item) => item.role)
    .filter((role): role is NonNullable<typeof role> => typeof role === "string")
    .map((role) => String(role));
}

describe("buildApplicationMenuTemplate on macOS", () => {
  const template = buildApplicationMenuTemplate({
    platform: "darwin",
    appName: "BayClaw",
    actions: createActions(),
  });

  it("has a single app menu and no duplicate appMenu role", () => {
    const appMenus = template.filter((item) => item.label === "BayClaw");
    expect(appMenus).toHaveLength(1);
    expect(template.some((item) => item.role === "appMenu")).toBe(false);
  });

  it("lists the standard top-level menus", () => {
    expect(template.map((item) => item.label ?? item.role)).toEqual([
      "BayClaw",
      "editMenu",
      "View",
      "Navigate",
      "windowMenu",
    ]);
  });

  it("puts Server Settings in the app menu with the settings accelerator", () => {
    const settings = findItem(findMenu(template, "BayClaw"), "Server Settings…");
    expect(settings.accelerator).toBe("CmdOrCtrl+,");
  });

  it("puts Check for Updates directly after about", () => {
    const submenu = submenuOf(findMenu(template, "BayClaw"));
    const aboutIndex = submenu.findIndex((item) => item.role === "about");
    expect(aboutIndex).toBe(0);
    expect(submenu[aboutIndex + 1]?.label).toBe("Check for Updates…");
  });

  it("puts Sync CLI & Agent Skills right after Check for Updates", () => {
    const submenu = submenuOf(findMenu(template, "BayClaw"));
    const updateIndex = submenu.findIndex(
      (item) => item.label === "Check for Updates…",
    );
    expect(updateIndex).toBeGreaterThanOrEqual(0);
    expect(submenu[updateIndex + 1]?.label).toBe("Sync CLI & Agent Skills…");
  });

  it("keeps the app menu lifecycle roles", () => {
    const appRoles = roles(findMenu(template, "BayClaw"));
    expect(appRoles).toEqual(
      expect.arrayContaining(["about", "services", "hide", "hideOthers", "unhide", "quit"]),
    );
  });

  it("keeps reload, zoom, devtools, and fullscreen in View", () => {
    expect(roles(findMenu(template, "View"))).toEqual([
      "reload",
      "forceReload",
      "toggleDevTools",
      "resetZoom",
      "zoomIn",
      "zoomOut",
      "togglefullscreen",
    ]);
  });

  it("does not attach Cmd+[ / Cmd+] accelerators to Navigate", () => {
    const navigate = findMenu(template, "Navigate");
    const back = findItem(navigate, "Back");
    const forward = findItem(navigate, "Forward");
    expect(back.accelerator).toBeUndefined();
    expect(forward.accelerator).toBeUndefined();
  });

  it("invokes the injected actions", () => {
    const actions = createActions();
    const menuTemplate = buildApplicationMenuTemplate({
      platform: "darwin",
      appName: "BayClaw",
      actions,
    });

    invoke(findItem(findMenu(menuTemplate, "BayClaw"), "Server Settings…"));
    invoke(findItem(findMenu(menuTemplate, "BayClaw"), "Check for Updates…"));
    invoke(findItem(findMenu(menuTemplate, "BayClaw"), "Sync CLI & Agent Skills…"));
    const navigate = findMenu(menuTemplate, "Navigate");
    invoke(findItem(navigate, "Back"));
    invoke(findItem(navigate, "Forward"));
    invoke(findItem(navigate, "Copy Current URL"));
    invoke(findItem(navigate, "Open Current Page in Browser"));

    expect(actions.openServerSettings).toHaveBeenCalledTimes(1);
    expect(actions.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(actions.syncCliAndSkills).toHaveBeenCalledTimes(1);
    expect(actions.goBack).toHaveBeenCalledTimes(1);
    expect(actions.goForward).toHaveBeenCalledTimes(1);
    expect(actions.copyCurrentUrl).toHaveBeenCalledTimes(1);
    expect(actions.openCurrentPageInBrowser).toHaveBeenCalledTimes(1);
  });
});

describe("buildApplicationMenuTemplate on Windows and Linux", () => {
  for (const platform of ["win32", "linux"] as const) {
    describe(platform, () => {
      const actions = createActions();
      const template = buildApplicationMenuTemplate({
        platform,
        appName: "BayClaw",
        actions,
      });

      it("has no appMenu role and one app-named menu", () => {
        expect(template.some((item) => item.role === "appMenu")).toBe(false);
        expect(template.filter((item) => item.label === "BayClaw")).toHaveLength(1);
      });

      it("puts Server Settings and quit in the app menu", () => {
        const appMenu = findMenu(template, "BayClaw");
        expect(findItem(appMenu, "Server Settings…").accelerator).toBe("CmdOrCtrl+,");
        expect(roles(appMenu)).toEqual(expect.arrayContaining(["close", "quit"]));
      });

      it("puts Check for Updates directly after Server Settings", () => {
        const submenu = submenuOf(findMenu(template, "BayClaw"));
        const settingsIndex = submenu.findIndex(
          (item) => item.label === "Server Settings…",
        );
        expect(settingsIndex).toBeGreaterThanOrEqual(0);
        expect(submenu[settingsIndex + 1]?.label).toBe("Check for Updates…");
      });

      it("puts Sync CLI & Agent Skills right after Check for Updates", () => {
        const submenu = submenuOf(findMenu(template, "BayClaw"));
        const updateIndex = submenu.findIndex(
          (item) => item.label === "Check for Updates…",
        );
        expect(updateIndex).toBeGreaterThanOrEqual(0);
        expect(submenu[updateIndex + 1]?.label).toBe("Sync CLI & Agent Skills…");
      });

      it("uses Alt+Left / Alt+Right for Navigate", () => {
        const navigate = findMenu(template, "Navigate");
        expect(findItem(navigate, "Back").accelerator).toBe("Alt+Left");
        expect(findItem(navigate, "Forward").accelerator).toBe("Alt+Right");
      });

      it("invokes the injected actions", () => {
        const localActions = createActions();
        const menuTemplate = buildApplicationMenuTemplate({
          platform,
          appName: "BayClaw",
          actions: localActions,
        });

        invoke(findItem(findMenu(menuTemplate, "BayClaw"), "Server Settings…"));
        invoke(findItem(findMenu(menuTemplate, "BayClaw"), "Check for Updates…"));
        invoke(findItem(findMenu(menuTemplate, "BayClaw"), "Sync CLI & Agent Skills…"));
        const navigate = findMenu(menuTemplate, "Navigate");
        invoke(findItem(navigate, "Back"));
        invoke(findItem(navigate, "Forward"));
        invoke(findItem(navigate, "Copy Current URL"));
        invoke(findItem(navigate, "Open Current Page in Browser"));

        expect(localActions.openServerSettings).toHaveBeenCalledTimes(1);
        expect(localActions.checkForUpdates).toHaveBeenCalledTimes(1);
        expect(localActions.syncCliAndSkills).toHaveBeenCalledTimes(1);
        expect(localActions.goBack).toHaveBeenCalledTimes(1);
        expect(localActions.goForward).toHaveBeenCalledTimes(1);
        expect(localActions.copyCurrentUrl).toHaveBeenCalledTimes(1);
        expect(localActions.openCurrentPageInBrowser).toHaveBeenCalledTimes(1);
      });
    });
  }
});

describe("link actions in the Navigate menu", () => {
  it.each(["darwin", "win32", "linux"] as const)("adds the optional actions on %s", (platform) => {
    const actions = createActions();
    const focusAddressBar = vi.fn();
    const copyShareUrl = vi.fn();
    const build = (wired: boolean) => findMenu(buildApplicationMenuTemplate({
      platform,
      appName: "BayClaw",
      actions: wired ? { ...actions, focusAddressBar, copyShareUrl } : actions,
    }), "Navigate");

    expect(submenuOf(build(false)).map((item) => item.label)).not.toContain("Open Link…");
    expect(submenuOf(build(false)).map((item) => item.label)).not.toContain("Copy Share Link");
    const navigate = build(true);
    const open = findItem(navigate, "Open Link…");
    const labels = submenuOf(navigate).map((item) => item.label);
    expect(open.accelerator).toBe("CmdOrCtrl+L");
    expect(labels[labels.indexOf("Copy Current URL") + 1]).toBe("Copy Share Link");
    invoke(open);
    invoke(findItem(navigate, "Copy Share Link"));
    expect(focusAddressBar).toHaveBeenCalledOnce();
    expect(copyShareUrl).toHaveBeenCalledOnce();
  });
});

describe("system permissions menu item", () => {
  it.each([
    ["darwin", "Server Settings…"],
    ["win32", "Sync Unified Login…"],
    ["linux", "Sync Unified Login…"],
  ] as const)("places the optional action in the expected position on %s", (platform, preceding) => {
    const openSystemPermissions = vi.fn();
    const actions = { ...createActions(), syncUnifiedLogin: vi.fn() };
    const build = (wired: boolean) => findMenu(buildApplicationMenuTemplate({
      platform,
      appName: "BayClaw",
      actions: wired ? { ...actions, openSystemPermissions } : actions,
    }), "BayClaw");
    expect(submenuOf(build(false)).some((item) => item.label === "System Permissions…")).toBe(false);
    const menu = build(true);
    const labels = submenuOf(menu).map((item) => item.label);
    expect(labels[labels.indexOf(preceding) + 1]).toBe("System Permissions…");
    if (platform !== "darwin") {
      expect(labels[labels.indexOf("Server Settings…") + 1]).toBe("Check for Updates…");
    }
    invoke(findItem(menu, "System Permissions…"));
    expect(openSystemPermissions).toHaveBeenCalledOnce();
  });
});

describe("unified login menu item", () => {
  it("appears right after Sync CLI & Agent Skills when wired", () => {
    const syncUnifiedLogin = vi.fn();
    const template = buildApplicationMenuTemplate({
      platform: "darwin",
      appName: "BayClaw",
      actions: { ...createActions(), syncUnifiedLogin },
    });
    const submenu = submenuOf(findMenu(template, "BayClaw"));
    const syncIndex = submenu.findIndex(
      (item) => item.label === "Sync CLI & Agent Skills…",
    );
    expect(submenu[syncIndex + 1]?.label).toBe("Sync Unified Login…");
    invoke(findItem(findMenu(template, "BayClaw"), "Sync Unified Login…"));
    expect(syncUnifiedLogin).toHaveBeenCalledTimes(1);
  });
});

describe("view switching menu items", () => {
  it("lists exactly the two view destinations with their accelerators", () => {
    const selectView = vi.fn();
    const template = buildApplicationMenuTemplate({
      platform: "darwin",
      appName: "BayClaw",
      starEnabled: true,
      actions: { ...createActions(), selectView },
    });
    const view = findMenu(template, "View");

    expect(submenuOf(view).map((item) => item.label ?? item.role ?? item.type)).toEqual([
      "Star Assistant",
      "Team Space",
      "separator",
      "reload",
      "forceReload",
      "toggleDevTools",
      "separator",
      "resetZoom",
      "zoomIn",
      "zoomOut",
      "separator",
      "togglefullscreen",
    ]);
    expect(findItem(view, "Star Assistant").accelerator).toBe("CmdOrCtrl+1");
    expect(findItem(view, "Team Space").accelerator).toBe("CmdOrCtrl+2");

    invoke(findItem(view, "Star Assistant"));
    invoke(findItem(view, "Team Space"));
    expect(selectView.mock.calls).toEqual([["star"], ["bayclaw"]]);
  });

  it("disables Star when Star is not enabled", () => {
    const template = buildApplicationMenuTemplate({
      platform: "linux",
      appName: "BayClaw",
      starEnabled: false,
      actions: { ...createActions(), selectView: vi.fn() },
    });
    expect(findItem(findMenu(template, "View"), "Star Assistant").enabled).toBe(false);
  });
});

describe("tab menu items", () => {
  function createTabActions() {
    return {
      newTab: vi.fn(),
      closeActiveTabOrWindow: vi.fn(),
      reopenClosedTab: vi.fn(),
      selectNextTab: vi.fn(),
      selectPreviousTab: vi.fn(),
    };
  }

  it("adds a Tab menu after Navigate with expected accelerators on macOS while keeping View shortcuts intact", () => {
    const tabActions = createTabActions();
    const selectView = vi.fn();
    const template = buildApplicationMenuTemplate({
      platform: "darwin",
      appName: "BayClaw",
      starEnabled: true,
      actions: { ...createActions(), selectView, ...tabActions },
    });

    expect(template.map((item) => item.label ?? item.role)).toEqual([
      "BayClaw",
      "editMenu",
      "View",
      "Navigate",
      "Tab",
      "windowMenu",
    ]);

    const view = findMenu(template, "View");
    expect(findItem(view, "Star Assistant").accelerator).toBe("CmdOrCtrl+1");
    expect(findItem(view, "Team Space").accelerator).toBe("CmdOrCtrl+2");

    const tab = findMenu(template, "Tab");
    expect(findItem(tab, "New Tab").accelerator).toBe("CmdOrCtrl+T");
    expect(findItem(tab, "Close Tab").accelerator).toBe("CmdOrCtrl+W");
    expect(findItem(tab, "Reopen Closed Tab").accelerator).toBe("CmdOrCtrl+Shift+T");
    expect(findItem(tab, "Next Tab").accelerator).toBe("Ctrl+Tab");
    expect(findItem(tab, "Previous Tab").accelerator).toBe("Ctrl+Shift+Tab");

    invoke(findItem(tab, "New Tab"));
    invoke(findItem(tab, "Close Tab"));
    invoke(findItem(tab, "Reopen Closed Tab"));
    invoke(findItem(tab, "Next Tab"));
    invoke(findItem(tab, "Previous Tab"));

    expect(tabActions.newTab).toHaveBeenCalledTimes(1);
    expect(tabActions.closeActiveTabOrWindow).toHaveBeenCalledTimes(1);
    expect(tabActions.reopenClosedTab).toHaveBeenCalledTimes(1);
    expect(tabActions.selectNextTab).toHaveBeenCalledTimes(1);
    expect(tabActions.selectPreviousTab).toHaveBeenCalledTimes(1);
  });

  it("omits the default close role on non-macOS when closeActiveTabOrWindow owns CmdOrCtrl+W", () => {
    const tabActions = createTabActions();
    const template = buildApplicationMenuTemplate({
      platform: "win32",
      appName: "BayClaw",
      actions: { ...createActions(), ...tabActions },
    });

    expect(roles(findMenu(template, "BayClaw"))).not.toContain("close");
    expect(roles(findMenu(template, "BayClaw"))).toContain("quit");

    const tab = findMenu(template, "Tab");
    expect(findItem(tab, "Close Tab").accelerator).toBe("CmdOrCtrl+W");
    invoke(findItem(tab, "Close Tab"));
    expect(tabActions.closeActiveTabOrWindow).toHaveBeenCalledTimes(1);
  });
});
