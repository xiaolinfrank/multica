// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
  ALLOWED_PERMISSIONS,
  installSessionPermissionHandlers,
  isPermissionAllowedForOrigin,
  type PermissionSession,
} from "./permissions";

const serverUrl = "https://bayclaw.example.com";

function check(
  permission: string,
  requestingUrlOrOrigin: string | null | undefined,
  embeddingOrigin?: string | null,
): boolean {
  return isPermissionAllowedForOrigin({
    permission,
    requestingUrlOrOrigin,
    serverUrl,
    embeddingOrigin,
  });
}

type CheckDetails = {
  securityOrigin: string;
  embeddingOrigin?: string;
  mediaType?: "audio" | "video" | "unknown";
};

type RequestDetails = {
  requestingUrl?: string;
  mediaTypes?: Array<"audio" | "video">;
};

type CheckHandler = (
  webContents: unknown,
  permission: string,
  requestingOrigin: string,
  details: CheckDetails,
) => boolean;

type RequestHandler = (
  webContents: { getURL: () => string },
  permission: string,
  callback: (granted: boolean) => void,
  details: RequestDetails,
) => void;

function createMockSession() {
  const record = {
    checkHandler: null as unknown,
    requestHandler: null as unknown,
    checkRegistrations: 0,
    requestRegistrations: 0,
  };

  const session = {
    setPermissionCheckHandler: (handler: unknown) => {
      record.checkHandler = handler;
      record.checkRegistrations += 1;
    },
    setPermissionRequestHandler: (handler: unknown) => {
      record.requestHandler = handler;
      record.requestRegistrations += 1;
    },
  } as unknown as PermissionSession;

  const runCheck = (
    permission: string,
    origin: string,
    details: CheckDetails = { securityOrigin: origin },
  ): boolean => (record.checkHandler as CheckHandler)(null, permission, origin, details);

  const runRequest = (
    permission: string,
    requestingUrl: string | undefined,
    windowUrl: string,
    mediaTypes?: RequestDetails["mediaTypes"],
  ): boolean => {
    let granted: boolean | null = null;
    (record.requestHandler as RequestHandler)(
      { getURL: () => windowUrl },
      permission,
      (value) => {
        granted = value;
      },
      { requestingUrl, mediaTypes },
    );
    if (granted === null) throw new Error("permission request callback not called");
    return granted;
  };

  return { session, record, runCheck, runRequest };
}

describe("ALLOWED_PERMISSIONS", () => {
  it("holds exactly the four scoped capabilities", () => {
    expect([...ALLOWED_PERMISSIONS].sort()).toEqual([
      "clipboard-read",
      "clipboard-sanitized-write",
      "fullscreen",
      "notifications",
    ]);
  });
});

describe("isPermissionAllowedForOrigin", () => {
  it("allows the allowlisted permissions for the configured origin", () => {
    for (const permission of ALLOWED_PERMISSIONS) {
      expect(check(permission, "https://bayclaw.example.com")).toBe(true);
    }
  });

  it("allows a full URL with path and query on the configured origin", () => {
    expect(check("notifications", "https://bayclaw.example.com/app/issues?x=1#top")).toBe(
      true,
    );
    expect(check("clipboard-read", "https://bayclaw.example.com/")).toBe(true);
  });

  it("denies non-allowlisted permissions even on the configured origin", () => {
    for (const permission of [
      "media",
      "geolocation",
      "openExternal",
      "usb",
      "serial",
      "hid",
      "fileSystem",
      "local-fonts",
      "display-capture",
      "unknown",
    ]) {
      expect(check(permission, "https://bayclaw.example.com")).toBe(false);
    }
  });

  it("denies allowlisted permissions for foreign, mismatched, or missing origins", () => {
    for (const origin of [
      "https://evil.example.com",
      "http://bayclaw.example.com",
      "https://bayclaw.example.com:8443",
      "file:///Users/someone/.config/bayclaw/setup.html",
      "",
      "   ",
      null,
      undefined,
    ]) {
      expect(check("notifications", origin)).toBe(false);
      expect(check("clipboard-sanitized-write", origin)).toBe(false);
    }
  });

  it("denies everything when the server URL is missing or empty", () => {
    for (const unconfigured of [null, undefined, "", "   "]) {
      expect(
        isPermissionAllowedForOrigin({
          permission: "notifications",
          requestingUrlOrOrigin: "https://bayclaw.example.com",
          serverUrl: unconfigured,
        }),
      ).toBe(false);
    }
  });

  it("scopes embedded frames to the configured origin", () => {
    expect(
      check("notifications", "https://bayclaw.example.com", "https://evil.example.com"),
    ).toBe(false);
    expect(
      check("notifications", "https://bayclaw.example.com", "https://bayclaw.example.com"),
    ).toBe(true);
    expect(check("notifications", "https://bayclaw.example.com", "")).toBe(true);
    expect(check("notifications", "https://bayclaw.example.com", "   ")).toBe(true);
    expect(check("notifications", "https://bayclaw.example.com", null)).toBe(true);
    expect(check("notifications", "https://bayclaw.example.com", undefined)).toBe(true);
  });
});

describe("installSessionPermissionHandlers", () => {
  it("allows audio only for the main Star view and floating chat on the shared session", () => {
    const { session, record } = createMockSession();
    const mainContents = { getURL: () => serverUrl };
    const chatContents = { getURL: () => `${serverUrl}/star?floating=chat` };
    const orbContents = { getURL: () => `${serverUrl}/star?floating=orb` };
    installSessionPermissionHandlers(session, () => serverUrl, { allowAudioCapture: true });
    installSessionPermissionHandlers(session, () => serverUrl, {
      allowAudioCapture: true,
      allowWebContents: (contents) => contents === mainContents || contents === chatContents,
    });
    const check = record.checkHandler as CheckHandler;
    const request = record.requestHandler as RequestHandler;
    const details: CheckDetails = { securityOrigin: serverUrl, mediaType: "audio" };
    expect(check(null, "media", serverUrl, details)).toBe(false);
    for (const [contents, allowed] of [[mainContents, true], [chatContents, true], [orbContents, false]] as const) {
      expect(check(contents, "media", serverUrl, details)).toBe(allowed);
      const callback = vi.fn();
      request(contents, "media", callback, { requestingUrl: serverUrl, mediaTypes: ["audio"] });
      expect(callback).toHaveBeenCalledExactlyOnceWith(allowed);
    }
    expect(check(orbContents, "notifications", serverUrl, details)).toBe(false);
  });

  it("allows microphone capture for the trusted Star origin", () => {
    const { session, runCheck, runRequest } = createMockSession();
    installSessionPermissionHandlers(session, () => serverUrl, { allowAudioCapture: true });

    expect(runCheck("media", serverUrl, { securityOrigin: serverUrl, mediaType: "audio" })).toBe(true);
    expect(runRequest("media", serverUrl, serverUrl, ["audio"])).toBe(true);
  });

  it("denies video, mixed media, unspecified media, and display capture for Star", () => {
    const { session, runCheck, runRequest } = createMockSession();
    installSessionPermissionHandlers(session, () => serverUrl, { allowAudioCapture: true });

    for (const mediaType of ["video", "unknown", undefined] as const) {
      expect(runCheck("media", serverUrl, { securityOrigin: serverUrl, mediaType })).toBe(false);
    }
    expect(runRequest("media", serverUrl, serverUrl, ["video"])).toBe(false);
    expect(runRequest("media", serverUrl, serverUrl, ["audio", "video"])).toBe(false);
    expect(runRequest("media", serverUrl, serverUrl, [])).toBe(false);
    expect(runRequest("media", serverUrl, serverUrl)).toBe(false);
    expect(runCheck("display-capture", serverUrl, { securityOrigin: serverUrl, mediaType: "audio" })).toBe(false);
    expect(runRequest("display-capture", serverUrl, serverUrl, ["audio"])).toBe(false);
  });

  it("denies audio in Team Space and resets the opt-in when reinstalling with defaults", () => {
    const { session, runCheck, runRequest } = createMockSession();
    const details: CheckDetails = { securityOrigin: serverUrl, mediaType: "audio" };
    installSessionPermissionHandlers(session, () => serverUrl);
    expect(runCheck("media", serverUrl, details)).toBe(false);
    expect(runRequest("media", serverUrl, serverUrl, ["audio"])).toBe(false);

    installSessionPermissionHandlers(session, () => serverUrl, { allowAudioCapture: true });
    expect(runCheck("media", serverUrl, details)).toBe(true);
    expect(runRequest("media", serverUrl, serverUrl, ["audio"])).toBe(true);

    installSessionPermissionHandlers(session, () => serverUrl);
    expect(runCheck("media", serverUrl, details)).toBe(false);
    expect(runRequest("media", serverUrl, serverUrl, ["audio"])).toBe(false);
  });

  it("denies audio on a foreign origin even in the Star session", () => {
    const { session, runCheck, runRequest } = createMockSession();
    const foreignOrigin = "https://other.example.com";
    installSessionPermissionHandlers(session, () => serverUrl, { allowAudioCapture: true });

    expect(runCheck("media", foreignOrigin, { securityOrigin: foreignOrigin, mediaType: "audio" })).toBe(false);
    expect(runRequest("media", foreignOrigin, serverUrl, ["audio"])).toBe(false);
    expect(runCheck("media", serverUrl, {
      securityOrigin: serverUrl,
      embeddingOrigin: foreignOrigin,
      mediaType: "audio",
    })).toBe(false);
  });

  it("registers both handlers exactly once per session", () => {
    const { session, record } = createMockSession();

    installSessionPermissionHandlers(session, () => serverUrl);
    installSessionPermissionHandlers(session, () => serverUrl);
    installSessionPermissionHandlers(session, () => "https://other.example.com");

    expect(record.checkRegistrations).toBe(1);
    expect(record.requestRegistrations).toBe(1);
  });

  it("reads the server URL dynamically through the getter", () => {
    const { session, runCheck, runRequest } = createMockSession();
    let configured: string | null = serverUrl;
    installSessionPermissionHandlers(session, () => configured);

    expect(runCheck("notifications", "https://bayclaw.example.com")).toBe(true);
    expect(runRequest("notifications", "https://bayclaw.example.com", "...")).toBe(true);

    configured = "https://moved.example.com";

    expect(runCheck("notifications", "https://bayclaw.example.com")).toBe(false);
    expect(runCheck("notifications", "https://moved.example.com")).toBe(true);
    expect(runRequest("notifications", "https://moved.example.com", "...")).toBe(true);
    expect(runRequest("notifications", "https://bayclaw.example.com", "...")).toBe(false);
  });

  it("forgets the configuration when the getter starts returning null", () => {
    const { session, runCheck } = createMockSession();
    let configured: string | null = serverUrl;
    installSessionPermissionHandlers(session, () => configured);

    configured = null;
    expect(runCheck("notifications", "https://bayclaw.example.com")).toBe(false);
  });

  it("falls back to the window URL when the request has no requesting URL", () => {
    const { session, runRequest } = createMockSession();
    installSessionPermissionHandlers(session, () => serverUrl);

    expect(runRequest("clipboard-read", undefined, "https://bayclaw.example.com/inbox")).toBe(
      true,
    );
    expect(runRequest("clipboard-read", undefined, "https://evil.example.com/")).toBe(false);
  });

  it("uses the documented origin fallback in the check handler", () => {
    const { session, record } = createMockSession();
    installSessionPermissionHandlers(session, () => serverUrl);

    const handler = record.checkHandler as CheckHandler;
    expect(
      handler(null, "notifications", "", {
        securityOrigin: "https://bayclaw.example.com",
      }),
    ).toBe(true);
    expect(
      handler(null, "notifications", "", { securityOrigin: "https://evil.example.com" }),
    ).toBe(false);
  });

  it("denies a request whose embedding origin is foreign", () => {
    const { session, record } = createMockSession();
    installSessionPermissionHandlers(session, () => serverUrl);
    const handler = record.checkHandler as CheckHandler;

    expect(
      handler(null, "notifications", "https://bayclaw.example.com", {
        securityOrigin: "https://bayclaw.example.com",
        embeddingOrigin: "https://evil.example.com",
      }),
    ).toBe(false);
  });
});
