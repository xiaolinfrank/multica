// @vitest-environment node
import type { SystemPreferences } from "electron";
import { describe, expect, it, vi } from "vitest";
import { createMicPermission } from "./mic-permission";

type MediaAccessStatus = ReturnType<SystemPreferences["getMediaAccessStatus"]>;

function setup(platform: NodeJS.Platform, status: MediaAccessStatus = "not-determined") {
  const systemPreferences = {
    getMediaAccessStatus: vi.fn<SystemPreferences["getMediaAccessStatus"]>().mockReturnValue(status),
    askForMediaAccess: vi.fn<SystemPreferences["askForMediaAccess"]>().mockResolvedValue(true),
  };
  const openExternal = vi.fn<(url: string) => Promise<void>>().mockResolvedValue(undefined);
  const controller = createMicPermission({ systemPreferences, openExternal, platform });
  return { ...controller, systemPreferences, openExternal };
}

describe("getMicPermission", () => {
  describe.each(["darwin", "win32"] as const)("on %s", (platform) => {
    it.each([
      ["granted", "granted"],
      ["denied", "denied"],
      ["restricted", "restricted"],
      ["not-determined", "not-determined"],
      ["unknown", "not-determined"],
    ] as const)("maps %s to %s", (status, expected) => {
      const mic = setup(platform, status);
      expect(mic.getMicPermission()).toBe(expected);
      expect(mic.systemPreferences.getMediaAccessStatus).toHaveBeenCalledWith("microphone");
    });
  });

  it("returns unsupported without querying the OS on Linux", () => {
    const mic = setup("linux");
    expect(mic.getMicPermission()).toBe("unsupported");
    expect(mic.systemPreferences.getMediaAccessStatus).not.toHaveBeenCalled();
  });
});

describe("requestMicPermission", () => {
  it.each([
    ["not-determined", "granted", true],
    ["unknown", "denied", false],
  ] as const)("prompts on macOS when Electron reports %s and returns the updated state", async (initial, latest, granted) => {
    const mic = setup("darwin", initial);
    mic.systemPreferences.askForMediaAccess.mockImplementation(async () => {
      mic.systemPreferences.getMediaAccessStatus.mockReturnValue(latest);
      return granted;
    });

    await expect(mic.requestMicPermission()).resolves.toBe(latest);
    expect(mic.systemPreferences.askForMediaAccess).toHaveBeenCalledExactlyOnceWith("microphone");
  });

  it.each([
    ["darwin", "granted", "granted"],
    ["darwin", "denied", "denied"],
    ["darwin", "restricted", "restricted"],
    ["win32", "not-determined", "not-determined"],
    ["linux", "not-determined", "unsupported"],
  ] as const)("returns the %s status %s without prompting", async (platform, status, expected) => {
    const mic = setup(platform, status);
    await expect(mic.requestMicPermission()).resolves.toBe(expected);
    expect(mic.systemPreferences.askForMediaAccess).not.toHaveBeenCalled();
  });
});

describe("openMicSettings", () => {
  it.each([
    ["darwin", "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone"],
    ["win32", "ms-settings:privacy-microphone"],
  ] as const)("opens the microphone privacy page on %s", async (platform, url) => {
    const mic = setup(platform);
    await expect(mic.openMicSettings()).resolves.toEqual({ ok: true });
    expect(mic.openExternal).toHaveBeenCalledExactlyOnceWith(url);
  });

  it("returns failure without opening a URL on an unsupported platform", async () => {
    const mic = setup("linux");
    await expect(mic.openMicSettings()).resolves.toEqual({ ok: false });
    expect(mic.openExternal).not.toHaveBeenCalled();
  });

  it("returns failure when the OS rejects the settings URL", async () => {
    const mic = setup("darwin");
    mic.openExternal.mockRejectedValue(new Error("Could not open settings"));
    await expect(mic.openMicSettings()).resolves.toEqual({ ok: false });
  });
});
