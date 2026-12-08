import type { SystemPreferences } from "electron";
import type { StarMicPermission } from "../shared/types";

interface MicPermissionDependencies {
  systemPreferences: Pick<SystemPreferences, "getMediaAccessStatus" | "askForMediaAccess">;
  openExternal: (url: string) => Promise<void>;
  platform: NodeJS.Platform;
}

export function createMicPermission({
  systemPreferences,
  openExternal,
  platform,
}: MicPermissionDependencies) {
  function getMicPermission(): StarMicPermission {
    if (platform !== "darwin" && platform !== "win32") return "unsupported";

    const status = systemPreferences.getMediaAccessStatus("microphone");
    return status === "unknown" ? "not-determined" : status;
  }

  async function requestMicPermission(): Promise<StarMicPermission> {
    const status = getMicPermission();
    if (platform !== "darwin" || status !== "not-determined") return status;

    await systemPreferences.askForMediaAccess("microphone");
    return getMicPermission();
  }

  async function openMicSettings(): Promise<{ ok: boolean }> {
    let url: string;
    switch (platform) {
      case "darwin":
        url = "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone";
        break;
      case "win32":
        url = "ms-settings:privacy-microphone";
        break;
      default:
        return { ok: false };
    }

    try {
      await openExternal(url);
      return { ok: true };
    } catch {
      return { ok: false };
    }
  }

  return { getMicPermission, requestMicPermission, openMicSettings };
}
