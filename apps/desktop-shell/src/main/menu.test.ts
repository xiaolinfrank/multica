// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import type { MenuItemConstructorOptions } from "electron";
import { buildApplicationMenuTemplate } from "./menu";

function createActions() {
  return {
    openServerSettings: vi.fn(),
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
    const navigate = findMenu(menuTemplate, "Navigate");
    invoke(findItem(navigate, "Back"));
    invoke(findItem(navigate, "Forward"));
    invoke(findItem(navigate, "Copy Current URL"));
    invoke(findItem(navigate, "Open Current Page in Browser"));

    expect(actions.openServerSettings).toHaveBeenCalledTimes(1);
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
        const navigate = findMenu(menuTemplate, "Navigate");
        invoke(findItem(navigate, "Back"));
        invoke(findItem(navigate, "Forward"));
        invoke(findItem(navigate, "Copy Current URL"));
        invoke(findItem(navigate, "Open Current Page in Browser"));

        expect(localActions.openServerSettings).toHaveBeenCalledTimes(1);
        expect(localActions.goBack).toHaveBeenCalledTimes(1);
        expect(localActions.goForward).toHaveBeenCalledTimes(1);
        expect(localActions.copyCurrentUrl).toHaveBeenCalledTimes(1);
        expect(localActions.openCurrentPageInBrowser).toHaveBeenCalledTimes(1);
      });
    });
  }
});
