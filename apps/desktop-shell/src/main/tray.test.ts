// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import type { MenuItemConstructorOptions } from "electron";
import {
  buildTrayMenuTemplate,
  formatInboxMenuLabel,
  formatTrayTooltip,
  formatUpdateMenuLabel,
  resolveTrayIconPath,
} from "./tray";

function createActions() {
  return {
    openApp: vi.fn(),
    openInbox: vi.fn(),
    checkForUpdates: vi.fn(),
    openServerSettings: vi.fn(),
    quit: vi.fn(),
  };
}

function labelled(
  template: MenuItemConstructorOptions[],
  label: string,
): MenuItemConstructorOptions {
  const item = template.find((candidate) => candidate.label === label);
  if (!item) throw new Error(`missing item: ${label}`);
  return item;
}

function invoke(item: MenuItemConstructorOptions): void {
  if (!item.click) throw new Error(`item ${item.label} has no click handler`);
  (item.click as unknown as () => void)();
}

describe("resolveTrayIconPath", () => {
  it("uses the macOS template image", () => {
    expect(resolveTrayIconPath("darwin", "/app/assets")).toBe(
      "/app/assets/tray/tray-iconTemplate.png",
    );
  });

  it("uses the color image on Windows and Linux", () => {
    for (const platform of ["win32", "linux"] as const) {
      expect(resolveTrayIconPath(platform, "/app/assets")).toBe(
        "/app/assets/tray/tray-icon.png",
      );
    }
  });
});

describe("formatTrayTooltip", () => {
  it("omits the count at zero", () => {
    expect(formatTrayTooltip("BayClaw", 0)).toBe("BayClaw");
    expect(formatTrayTooltip("BayClaw", -3)).toBe("BayClaw");
    expect(formatTrayTooltip("BayClaw", Number.NaN)).toBe("BayClaw");
  });

  it("shows the count and the 99+ cap", () => {
    expect(formatTrayTooltip("BayClaw", 1)).toBe("BayClaw (1 unread)");
    expect(formatTrayTooltip("BayClaw", 3.9)).toBe("BayClaw (3 unread)");
    expect(formatTrayTooltip("BayClaw", 99)).toBe("BayClaw (99 unread)");
    expect(formatTrayTooltip("BayClaw", 100)).toBe("BayClaw (99+ unread)");
  });
});

describe("formatInboxMenuLabel", () => {
  it("appends the count and the 99+ cap", () => {
    expect(formatInboxMenuLabel(0)).toBe("Open Inbox");
    expect(formatInboxMenuLabel(4)).toBe("Open Inbox (4)");
    expect(formatInboxMenuLabel(150)).toBe("Open Inbox (99+)");
  });
});

describe("buildTrayMenuTemplate", () => {
  it("tracks the floating window toggle and availability only when Star is enabled", () => {
    const toggleStarFloating = vi.fn();
    const menu = (enabled: boolean, available: boolean, starEnabled = true) => buildTrayMenuTemplate({
      appName: "BayClaw",
      unreadCount: 0,
      configured: true,
      starEnabled,
      starFloating: { enabled, available },
      actions: { ...createActions(), toggleStarFloating },
    });
    expect(labelled(menu(false, false), "星舵浮窗不可用").enabled).toBe(false);
    const show = labelled(menu(false, true), "显示星舵浮窗");
    const hide = labelled(menu(true, true), "隐藏星舵浮窗");
    expect(show.enabled).toBe(true);
    expect(hide.enabled).toBe(true);
    invoke(show);
    invoke(hide);
    expect(toggleStarFloating).toHaveBeenCalledTimes(2);
    expect(menu(false, true, false).some((item) => item.label?.includes("星舵浮窗"))).toBe(false);
  });

  it("lists open, inbox, update, settings, and quit in order", () => {
    const template = buildTrayMenuTemplate({
      appName: "BayClaw",
      unreadCount: 0,
      configured: true,
      actions: createActions(),
    });

    expect(
      template.map((item) => (item.type === "separator" ? "---" : item.label)),
    ).toEqual([
      "Open BayClaw",
      "Open Inbox",
      "---",
      "Check for Updates…",
      "Server Settings…",
      "---",
      "Quit BayClaw",
    ]);
  });

  it("disables the inbox entry until a server is configured", () => {
    const template = buildTrayMenuTemplate({
      appName: "BayClaw",
      unreadCount: 0,
      configured: false,
      actions: createActions(),
    });
    expect(labelled(template, "Open Inbox").enabled).toBe(false);
  });

  it("reflects the unread count in the inbox label", () => {
    const template = buildTrayMenuTemplate({
      appName: "BayClaw",
      unreadCount: 12,
      configured: true,
      actions: createActions(),
    });
    expect(labelled(template, "Open Inbox (12)").enabled).toBe(true);
  });

  it("reflects a discovered update version in the update menu label", () => {
    expect(formatUpdateMenuLabel(null)).toBe("Check for Updates…");
    expect(formatUpdateMenuLabel("  ")).toBe("Check for Updates…");
    expect(formatUpdateMenuLabel("0.3.4")).toBe("Update Available (v0.3.4)…");

    const actions = createActions();
    const template = buildTrayMenuTemplate({
      appName: "BayClaw",
      unreadCount: 0,
      configured: true,
      availableUpdateVersion: "0.3.4",
      actions,
    });
    invoke(labelled(template, "Update Available (v0.3.4)…"));
    expect(actions.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it("invokes every injected action", () => {
    const actions = createActions();
    const template = buildTrayMenuTemplate({
      appName: "BayClaw",
      unreadCount: 2,
      configured: true,
      actions,
    });

    invoke(labelled(template, "Open BayClaw"));
    invoke(labelled(template, "Open Inbox (2)"));
    invoke(labelled(template, "Check for Updates…"));
    invoke(labelled(template, "Server Settings…"));
    invoke(labelled(template, "Quit BayClaw"));

    expect(actions.openApp).toHaveBeenCalledTimes(1);
    expect(actions.openInbox).toHaveBeenCalledTimes(1);
    expect(actions.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(actions.openServerSettings).toHaveBeenCalledTimes(1);
    expect(actions.quit).toHaveBeenCalledTimes(1);
  });

  it("inserts System Permissions directly after Server Settings when wired", () => {
    const openSystemPermissions = vi.fn();
    const template = buildTrayMenuTemplate({
      appName: "BayClaw",
      unreadCount: 0,
      configured: true,
      actions: { ...createActions(), openSystemPermissions },
    });
    const settingsIndex = template.findIndex((item) => item.label === "Server Settings…");
    expect(template[settingsIndex + 1]?.label).toBe("System Permissions…");
    invoke(labelled(template, "System Permissions…"));
    expect(openSystemPermissions).toHaveBeenCalledOnce();
  });

  it("inserts the unified login sync entry when wired", () => {
    const actions = { ...createActions(), syncUnifiedLogin: vi.fn() };
    const template = buildTrayMenuTemplate({
      appName: "BayClaw",
      unreadCount: 0,
      configured: true,
      actions,
    });
    expect(
      template.map((item) => (item.type === "separator" ? "---" : item.label)),
    ).toEqual([
      "Open BayClaw",
      "Open Inbox",
      "Sync Unified Login…",
      "---",
      "Check for Updates…",
      "Server Settings…",
      "---",
      "Quit BayClaw",
    ]);
    invoke(labelled(template, "Sync Unified Login…"));
    expect(actions.syncUnifiedLogin).toHaveBeenCalledTimes(1);
  });

  it("keeps the default menu when Star is disabled", () => {
    const template = buildTrayMenuTemplate({
      appName: "BayClaw",
      unreadCount: 0,
      configured: true,
      starEnabled: false,
      actions: createActions(),
    });
    expect(
      template.map((item) => (item.type === "separator" ? "---" : item.label)),
    ).toEqual([
      "Open BayClaw",
      "Open Inbox",
      "---",
      "Check for Updates…",
      "Server Settings…",
      "---",
      "Quit BayClaw",
    ]);
  });

  it("adds the available Star actions when Star is enabled", () => {
    const actions = {
      ...createActions(),
      openStar: vi.fn(),
      restartStar: vi.fn(),
      linkStarWorkspace: vi.fn(),
    };
    const template = buildTrayMenuTemplate({
      appName: "BayClaw",
      unreadCount: 0,
      configured: true,
      starEnabled: true,
      starState: "running",
      actions,
    });

    expect(
      template.map((item) => (item.type === "separator" ? "---" : item.label)),
    ).toEqual([
      "Open BayClaw",
      "Open Inbox",
      "Open Star Assistant",
      "Restart Star",
      "Link Star to Team Workspace…",
      "---",
      "Check for Updates…",
      "Server Settings…",
      "---",
      "Quit BayClaw",
    ]);

    invoke(labelled(template, "Open Star Assistant"));
    invoke(labelled(template, "Restart Star"));
    invoke(labelled(template, "Link Star to Team Workspace…"));
    expect(actions.openStar).toHaveBeenCalledTimes(1);
    expect(actions.restartStar).toHaveBeenCalledTimes(1);
    expect(actions.linkStarWorkspace).toHaveBeenCalledTimes(1);
  });

  it("disables Restart Star while the runtime is starting", () => {
    const actions = { ...createActions(), restartStar: vi.fn() };
    const template = buildTrayMenuTemplate({
      appName: "BayClaw",
      unreadCount: 0,
      configured: true,
      starEnabled: true,
      starState: "starting",
      actions,
    });
    expect(labelled(template, "Star Starting…").enabled).toBe(false);
  });
});
