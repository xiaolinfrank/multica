// @vitest-environment node
import { join } from "node:path";
import type { SystemPreferences } from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  NetworkTransportSnapshot,
  StarMode,
  SystemPermissionId,
  SystemPermissionsSnapshot,
} from "../shared/types";
import { createMicPermission } from "./mic-permission";
import {
  checkComputerControlPermissions,
  createSystemPermissionsController,
  detectAdHocSignature,
  pathExists,
  probePathReadable,
  runAutomationCheck,
  type SystemPermissionsDependencies,
} from "./system-permissions";

const native = vi.hoisted(() => ({
  execFile: vi.fn(),
  lstat: vi.fn(),
  open: vi.fn(),
  readdir: vi.fn(),
}));
vi.mock("node:child_process", () => ({ execFile: native.execFile }));
vi.mock("node:fs/promises", () => ({ lstat: native.lstat, open: native.open, readdir: native.readdir }));

const home = "/test-home";
const container = join(home, "Library/Containers/com.tencent.xinWeChat");
const wechat4 = join(container, "Data/Documents/xwechat_files");
const wechat3 = join(container, "Data/Library/Application Support/com.tencent.xinWeChat");
const data = join(container, "Data");
const tcc = join(home, "Library/Application Support/com.apple.TCC/TCC.db");
const safari = join(home, "Library/Safari");
const checkedAt = "2026-12-09T10:00:00.000Z";
const network: NetworkTransportSnapshot = {
  state: "disabled",
  enrolled: false,
  tunnelReady: false,
  relay: null,
  lanBlockedByOSPermission: false,
  canonicalHost: null,
  proxyPort: null,
  rttMs: null,
  lastCheckedAt: null,
};

function setup(platform: NodeJS.Platform = "darwin") {
  const systemPreferences = {
    getMediaAccessStatus: vi.fn<SystemPreferences["getMediaAccessStatus"]>().mockReturnValue("not-determined"),
    askForMediaAccess: vi.fn<SystemPreferences["askForMediaAccess"]>().mockResolvedValue(true),
    isTrustedAccessibilityClient: vi.fn<(prompt: boolean) => boolean>().mockReturnValue(false),
  };
  const openExternal = vi.fn<SystemPermissionsDependencies["openExternal"]>().mockResolvedValue(undefined);
  const deps = {
    platform,
    homeDir: home,
    micPermission: createMicPermission({ systemPreferences, platform, openExternal }),
    systemPreferences,
    openExternal,
    getNetworkSnapshot: vi.fn(() => network),
    probeNetwork: vi.fn<SystemPermissionsDependencies["probeNetwork"]>().mockResolvedValue(network),
    getStarMode: vi.fn<() => StarMode | null>().mockReturnValue("local"),
    getHerdrHostHint: vi.fn<() => string | null>().mockReturnValue(null),
    detectIsAdHocSigned: vi.fn<() => Promise<boolean | null>>().mockResolvedValue(true),
    sendTestNotification: vi.fn<SystemPermissionsDependencies["sendTestNotification"]>().mockResolvedValue({ ok: true }),
    isNotificationSupported: vi.fn(() => true),
    probePathReadable: vi.fn<SystemPermissionsDependencies["probePathReadable"]>().mockResolvedValue("missing"),
    pathExists: vi.fn<SystemPermissionsDependencies["pathExists"]>().mockResolvedValue("missing"),
    runAutomationCheck: vi.fn<SystemPermissionsDependencies["runAutomationCheck"]>().mockResolvedValue({ ok: true, message: "Finder 自动化测试通过。" }),
    now: () => new Date(checkedAt),
  };
  return { ...deps, ...createSystemPermissionsController(deps) };
}

function getItem(snapshot: SystemPermissionsSnapshot, id: SystemPermissionId) {
  const item = snapshot.items.find((row) => row.id === id);
  if (!item) throw new Error(`Missing permission: ${id}`);
  return item;
}

beforeEach(() => vi.resetAllMocks());

describe("computer control permission hints", () => {
  it.each([
    [true, "granted", "granted", true],
    [true, "denied", "denied", false],
    [true, "restricted", "denied", false],
    [true, "not-determined", "not-determined", false],
    [false, "granted", "granted", false],
  ] as const)("checks macOS accessibility %s and screen access %s without prompting", async (trusted, status, screenRecording, ready) => {
    const ctl = setup();
    ctl.systemPreferences.isTrustedAccessibilityClient.mockReturnValue(trusted);
    ctl.systemPreferences.getMediaAccessStatus.mockReturnValue(status);
    await expect(ctl.checkComputerControlPermissions()).resolves.toEqual({
      platform: "darwin", supported: true, ready,
      accessibility: trusted ? "granted" : "not-determined", screenRecording, adHocSigned: true,
    });
    expect(ctl.systemPreferences.isTrustedAccessibilityClient).toHaveBeenCalledExactlyOnceWith(false);
    expect(ctl.systemPreferences.getMediaAccessStatus).toHaveBeenCalledExactlyOnceWith("screen");
    expect(ctl.probePathReadable).not.toHaveBeenCalled();
  });

  it("reports manual checks when macOS APIs are unavailable and normalizes a failed signature check", async () => {
    await expect(checkComputerControlPermissions({
      platform: "darwin", systemPreferences: {}, detectIsAdHocSigned: vi.fn().mockRejectedValue(new Error("codesign failed")),
    })).resolves.toEqual({
      platform: "darwin", supported: true, ready: false,
      accessibility: "manual", screenRecording: "manual", adHocSigned: false,
    });
  });

  it.each([
    ["win32", "win32", true], ["linux", "linux", true], ["freebsd", "unsupported", false],
  ] as const)("reports support on %s without calling macOS APIs", async (platform, reportedPlatform, supported) => {
    const ctl = setup(platform);
    await expect(ctl.checkComputerControlPermissions()).resolves.toEqual({
      platform: reportedPlatform, supported, ready: supported,
      accessibility: "unsupported", screenRecording: "unsupported", adHocSigned: false,
    });
    expect(ctl.systemPreferences.isTrustedAccessibilityClient).not.toHaveBeenCalled();
    expect(ctl.systemPreferences.getMediaAccessStatus).not.toHaveBeenCalled();
    expect(ctl.detectIsAdHocSigned).not.toHaveBeenCalled();
  });
});

describe("system permission snapshots", () => {
  it.each([
    ["darwin", ["local_network", "microphone", "full_disk_access", "automation", "notifications"], ["screen_recording", "accessibility"]],
    ["win32", ["microphone", "notifications"], []],
    ["linux", ["notifications"], []],
  ] as const)("lists permissions for %s in order without initiating interactive checks", async (platform, core, advanced) => {
    const ctl = setup(platform);
    const snapshot = await ctl.getSnapshot();
    expect(snapshot.items.filter((item) => item.tier === "core").map((item) => item.id)).toEqual(core);
    expect(snapshot.items.filter((item) => item.tier === "advanced").map((item) => item.id)).toEqual(advanced);
    expect(snapshot).toMatchObject({ platform, checkedAt, attentionCount: 0 });
    expect(ctl.systemPreferences.askForMediaAccess).not.toHaveBeenCalled();
    expect(ctl.systemPreferences.isTrustedAccessibilityClient.mock.calls).toEqual(platform === "darwin" ? [[false]] : []);
    expect(ctl.runAutomationCheck).not.toHaveBeenCalled();
    expect(ctl.sendTestNotification).not.toHaveBeenCalled();
    expect(ctl.probeNetwork).not.toHaveBeenCalled();
    if (platform !== "darwin") {
      expect(snapshot.wechatDiskAccess).toEqual({ platform, wechatInstalled: false, readable: true, needsPermission: false, message: "" });
      expect(snapshot.isAdHocSigned).toBeNull();
      expect(ctl.pathExists).not.toHaveBeenCalled();
      expect(ctl.probePathReadable).not.toHaveBeenCalled();
      expect(ctl.detectIsAdHocSigned).not.toHaveBeenCalled();
    }
  });

  it("shares the signature check across refreshes and reads the current Herdr hint", async () => {
    const ctl = setup();
    const herdrHostHint = "本机 Agent 继承启动 Herdr 的终端应用权限。";
    ctl.getHerdrHostHint.mockReturnValue(herdrHostHint);
    const [first, second] = await Promise.all([ctl.getSnapshot(), ctl.getSnapshot()]);
    expect(first).toMatchObject({ isAdHocSigned: true, herdrHostHint, starMode: "local" });
    expect(second).toMatchObject({ isAdHocSigned: true, herdrHostHint });
    expect(ctl.detectIsAdHocSigned).toHaveBeenCalledTimes(1);
  });

  it("counts a network block even if the last transport state was LAN", async () => {
    const ctl = setup();
    ctl.getNetworkSnapshot.mockReturnValue({ ...network, state: "lan", lanBlockedByOSPermission: true });
    const blocked = await ctl.getSnapshot();
    expect(getItem(blocked, "local_network")).toMatchObject({ status: "denied", tone: "danger", statusLabel: "已拦截" });
    expect(blocked.attentionCount).toBe(1);

    ctl.getNetworkSnapshot.mockReturnValue({ ...network, state: "lan" });
    const connected = await ctl.getSnapshot();
    expect(getItem(connected, "local_network")).toMatchObject({ status: "granted", tone: "ok", statusLabel: "内网直连正常" });
    expect(connected.attentionCount).toBe(0);
  });

  it.each(["granted", "denied", "not-determined", "restricted", "unknown"] as const)("maps the Electron media status %s", async (status) => {
    const ctl = setup();
    ctl.systemPreferences.getMediaAccessStatus.mockReturnValue(status);
    const snapshot = await ctl.getSnapshot();
    expect(getItem(snapshot, "microphone")).toMatchObject({
      status: status === "unknown" ? "not-determined" : status,
      canRequest: status === "unknown" || status === "not-determined",
    });
    expect(getItem(snapshot, "screen_recording")).toMatchObject({
      status: status === "unknown" ? "manual" : status,
      canOpenSettings: true,
      needsRestartHint: true,
    });
    expect(snapshot.attentionCount).toBe(status === "denied" || status === "restricted" ? 1 : 0);
  });
});

describe("WeChat and Full Disk Access", () => {
  it.each([wechat4, wechat3, data])("checks %s for readability", async (directory) => {
    const ctl = setup();
    ctl.probePathReadable.mockImplementation(async (path) => path === directory || path === tcc ? "ok" : "missing");
    const snapshot = await ctl.getSnapshot();
    expect(snapshot.wechatDiskAccess).toMatchObject({ wechatInstalled: true, readable: true, needsPermission: false });
    expect(ctl.pathExists.mock.calls).toEqual([["/Applications/WeChat.app"], [container]]);
    expect(ctl.probePathReadable).toHaveBeenCalledWith(directory, "dir");
    expect(getItem(snapshot, "full_disk_access")).toMatchObject({ status: "granted", detail: snapshot.wechatDiskAccess.message });
  });

  it.each([wechat4, wechat3, container])("surfaces a blocked local WeChat location at %s", async (blocked) => {
    const ctl = setup();
    ctl.pathExists.mockImplementation(async (path) => path === blocked ? "denied" : "missing");
    ctl.probePathReadable.mockImplementation(async (path) => path === tcc || path === blocked ? "denied" : "missing");
    const snapshot = await ctl.getSnapshot();
    expect(snapshot.wechatDiskAccess).toMatchObject({ wechatInstalled: true, readable: false, needsPermission: true });
    expect(getItem(snapshot, "full_disk_access")).toMatchObject({
      status: "needs-check",
      needsRestartHint: true,
      detail: expect.stringContaining("微信新增文件理解"),
    });
    expect(snapshot.attentionCount).toBe(1);
  });

  it("accepts a readable candidate after an earlier denial", async () => {
    const ctl = setup();
    ctl.probePathReadable.mockResolvedValueOnce("denied").mockResolvedValueOnce("ok");
    await expect(ctl.checkWechatDiskAccess()).resolves.toMatchObject({ readable: true, needsPermission: false });
    expect(ctl.probePathReadable.mock.calls).toEqual([[wechat4, "dir"], [wechat3, "dir"]]);
  });

  it("returns an informational hint when only the WeChat application is present", async () => {
    const ctl = setup();
    ctl.pathExists.mockImplementation(async (path) => path === "/Applications/WeChat.app" ? "exists" : "missing");
    await expect(ctl.checkWechatDiskAccess()).resolves.toMatchObject({
      wechatInstalled: true, readable: false, needsPermission: false, message: expect.stringContaining("尚未发现"),
    });
  });

  it("does not flag WeChat permission for remote Star mode or when WeChat is absent", async () => {
    const ctl = setup();
    await expect(ctl.checkWechatDiskAccess()).resolves.toMatchObject({ wechatInstalled: false, needsPermission: false });
    ctl.getStarMode.mockReturnValue("remote");
    ctl.probePathReadable.mockResolvedValue("denied");
    const snapshot = await ctl.getSnapshot();
    expect(snapshot.wechatDiskAccess).toMatchObject({ wechatInstalled: true, readable: false, needsPermission: false });
    expect(getItem(snapshot, "full_disk_access")).toMatchObject({ status: "not-determined", tone: "idle", needsRestartHint: true });
    expect(snapshot.attentionCount).toBe(0);
  });

  it.each([
    ["ok", "granted"], ["denied", "not-determined"], ["missing", "manual"], ["error", "manual"],
  ] as const)("falls back from a missing TCC database to a Safari directory probe returning %s", async (readability, status) => {
    const ctl = setup();
    ctl.probePathReadable.mockImplementation(async (path) => path === safari ? readability : "missing");
    expect(getItem(await ctl.getSnapshot(), "full_disk_access").status).toBe(status);
    expect(ctl.probePathReadable).toHaveBeenCalledWith(tcc, "file");
    expect(ctl.probePathReadable).toHaveBeenCalledWith(safari, "dir");
  });
});

describe("system permission actions", () => {
  it("requests the Mac microphone through the existing controller", async () => {
    const ctl = setup();
    ctl.systemPreferences.askForMediaAccess.mockImplementation(async () => {
      ctl.systemPreferences.getMediaAccessStatus.mockReturnValue("granted");
      return true;
    });
    const result = await ctl.requestPermission("microphone");
    expect(result).toMatchObject({ ok: true, tone: "ok" });
    expect(getItem(result.snapshot, "microphone")).toMatchObject({ status: "granted", canRequest: false });
    expect(ctl.systemPreferences.askForMediaAccess).toHaveBeenCalledExactlyOnceWith("microphone");
  });

  it("requests accessibility only on click and refreshes the state afterwards", async () => {
    const ctl = setup();
    let trusted = false;
    ctl.systemPreferences.isTrustedAccessibilityClient.mockImplementation((prompt) => {
      if (prompt) trusted = true;
      return trusted;
    });
    expect(getItem(await ctl.getSnapshot(), "accessibility")).toMatchObject({ status: "not-determined", canRequest: true });
    const result = await ctl.requestPermission("accessibility");
    expect(result.ok).toBe(true);
    expect(getItem(result.snapshot, "accessibility")).toMatchObject({ status: "granted", canRequest: false });
    expect(ctl.systemPreferences.isTrustedAccessibilityClient.mock.calls).toEqual([[false], [false], [true], [false]]);
  });

  it.each([
    [true, "", "ok"],
    [false, "execution error: Not authorized to send Apple events to Finder. (-1743)", "danger"],
    [false, "application unavailable", "warn"],
  ] as const)("runs the Finder check only from requestPermission, returning %s with %s", async (ok, stderr, tone) => {
    const ctl = setup();
    ctl.runAutomationCheck.mockImplementation(runAutomationCheck);
    native.execFile.mockImplementation((_file, _args, _options, callback) => {
      callback(ok ? null : new Error("osascript failed"), "", stderr);
    });
    await ctl.getSnapshot();
    expect((await ctl.testPermission("automation")).ok).toBe(false);
    expect(native.execFile).not.toHaveBeenCalled();
    expect(await ctl.requestPermission("automation")).toMatchObject({ ok, tone });
    expect(native.execFile).toHaveBeenCalledExactlyOnceWith(
      "/usr/bin/osascript", ["-e", 'tell application "Finder" to get name'], { timeout: 10_000 }, expect.any(Function),
    );
  });

  it("uses the explicit network test result in the returned snapshot", async () => {
    const ctl = setup();
    ctl.probeNetwork.mockResolvedValue({ ...network, state: "lan" });
    const result = await ctl.testPermission("local_network");
    expect(result).toMatchObject({ ok: true, tone: "ok" });
    expect(getItem(result.snapshot, "local_network").status).toBe("granted");
    expect(ctl.probeNetwork).toHaveBeenCalledTimes(1);
  });

  it("sends a test notification only when supported", async () => {
    const ctl = setup("linux");
    expect(await ctl.testPermission("notifications")).toMatchObject({ ok: true, tone: "ok" });
    ctl.isNotificationSupported.mockReturnValue(false);
    const unavailable = await ctl.testPermission("notifications");
    expect(unavailable.ok).toBe(false);
    expect(getItem(unavailable.snapshot, "notifications")).toMatchObject({ status: "unsupported", canTest: false, canOpenSettings: false });
    expect(ctl.sendTestNotification).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["darwin", "local_network", "x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork"],
    ["darwin", "microphone", "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone"],
    ["darwin", "full_disk_access", "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"],
    ["darwin", "automation", "x-apple.systempreferences:com.apple.preference.security?Privacy_Automation"],
    ["darwin", "notifications", "x-apple.systempreferences:com.apple.preference.notifications"],
    ["darwin", "screen_recording", "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"],
    ["darwin", "accessibility", "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"],
    ["win32", "microphone", "ms-settings:privacy-microphone"],
    ["win32", "notifications", "ms-settings:notifications"],
  ] as const)("opens the %s settings for %s", async (platform, id, url) => {
    const ctl = setup(platform);
    expect(await ctl.openPermissionSettings(id)).toMatchObject({ ok: true });
    expect(ctl.openExternal).toHaveBeenCalledExactlyOnceWith(url);
  });

  it.each(["__proto__", "constructor", ["automation"], { id: "microphone" }, null, "unknown"])("rejects the permission ID %j", async (id) => {
    const ctl = setup();
    const results = await Promise.all([ctl.requestPermission(id), ctl.testPermission(id), ctl.openPermissionSettings(id)]);
    expect(results).toEqual(results.map(() => expect.objectContaining({ ok: false, snapshot: expect.any(Object) })));
    expect(ctl.openExternal).not.toHaveBeenCalled();
    expect(ctl.systemPreferences.askForMediaAccess).not.toHaveBeenCalled();
    expect(ctl.runAutomationCheck).not.toHaveBeenCalled();
    expect(ctl.probeNetwork).not.toHaveBeenCalled();
    expect(ctl.sendTestNotification).not.toHaveBeenCalled();
  });

  it("rejects unsupported platform actions and returns safe feedback when an action throws", async () => {
    const windows = setup("win32");
    expect(await windows.openPermissionSettings("full_disk_access")).toMatchObject({ ok: false });
    expect(await windows.requestPermission("microphone")).toMatchObject({ ok: false });
    expect(windows.openExternal).not.toHaveBeenCalled();
    expect(windows.systemPreferences.askForMediaAccess).not.toHaveBeenCalled();
    const mac = setup();
    mac.openExternal.mockRejectedValue(new Error("private OS diagnostic"));
    const result = await mac.openPermissionSettings("automation");
    expect(result).toMatchObject({ ok: false, tone: "warn", message: "未能打开系统设置。" });
  });
});

describe("native permission checks", () => {
  it("opens a file read-only and closes it, and discards directory entries", async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    native.open.mockResolvedValue({ close });
    native.readdir.mockResolvedValue(["private.txt"]);
    native.lstat.mockResolvedValue({});
    await expect(probePathReadable(tcc, "file")).resolves.toBe("ok");
    await expect(probePathReadable(wechat4, "dir")).resolves.toBe("ok");
    await expect(pathExists(container)).resolves.toBe("exists");
    expect(native.open).toHaveBeenCalledExactlyOnceWith(tcc, "r");
    expect(close).toHaveBeenCalledTimes(1);
    expect(native.readdir).toHaveBeenCalledExactlyOnceWith(wechat4);
    expect(native.lstat).toHaveBeenCalledExactlyOnceWith(container);
  });

  it.each([
    ["EACCES", "denied", "denied"], ["EPERM", "denied", "denied"],
    ["ENOENT", "missing", "missing"], ["ENOTDIR", "missing", "missing"], ["EIO", "error", "missing"],
  ])("classifies %s without returning the OS error", async (code, readability, existence) => {
    const error = Object.assign(new Error("private OS diagnostic"), { code });
    native.open.mockRejectedValue(error);
    native.readdir.mockRejectedValue(error);
    native.lstat.mockRejectedValue(error);
    await expect(probePathReadable(tcc, "file")).resolves.toBe(readability);
    await expect(probePathReadable(wechat4, "dir")).resolves.toBe(readability);
    await expect(pathExists(container)).resolves.toBe(existence);
  });

  it.each([
    [null, "Signature=adhoc", true], [null, "Authority=Developer ID Application", false], [new Error("failed"), "", null],
  ] as const)("recognizes the signature from codesign stderr (%s, %s)", async (error, stderr, expected) => {
    native.execFile.mockImplementation((_file, _args, _options, callback) => callback(error, "", stderr));
    await expect(detectAdHocSignature("/Applications/Test/BayClaw")).resolves.toBe(expected);
    expect(native.execFile).toHaveBeenCalledExactlyOnceWith(
      "/usr/bin/codesign", ["-dv", "/Applications/Test/BayClaw"], { timeout: 10_000 }, expect.any(Function),
    );
  });
});
