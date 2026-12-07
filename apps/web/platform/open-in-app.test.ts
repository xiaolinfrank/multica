import { afterEach, describe, expect, it, vi } from "vitest";
import {
  OPEN_IN_APP_PREFERENCE_KEY,
  OPEN_IN_APP_SESSION_DISMISSED_KEY,
  buildBayclawAppNavigateUrl,
  isDesktopBrowserUserAgent,
  isOpenInAppSessionDismissed,
  isRunningInsideDesktopApp,
  launchBayclawAppHandoff,
  markOpenInAppSessionDismissed,
  normalizeAppNavigatePath,
  readOpenInAppPreference,
  resolveOpenInAppTargetPath,
  writeOpenInAppPreference,
} from "./open-in-app";

afterEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  delete (window as unknown as Record<string, unknown>).desktopAPI;
  vi.useRealTimers();
});

describe("normalizeAppNavigatePath & buildBayclawAppNavigateUrl", () => {
  it("normalizes relative workspace routes and strips internal handoff query params", () => {
    expect(
      normalizeAppNavigatePath("/team/issues/MUL-12?tab=activity&open_in_app=1#c3"),
    ).toBe("/team/issues/MUL-12?tab=activity#c3");
    expect(
      buildBayclawAppNavigateUrl("/team/issues/MUL-12?tab=activity&web=1#c3"),
    ).toBe(
      `bayclaw-open://navigate?path=${encodeURIComponent("/team/issues/MUL-12?tab=activity#c3")}`,
    );
  });

  it("rejects open-redirect, scheme, backslash, control-char, and oversized paths", () => {
    for (const bad of [
      "",
      "   ",
      "team/issues/1",
      "//evil.example/phish",
      "/\\evil.example/phish",
      "https://evil.example/team",
      "javascript:alert(1)",
      "/team/issues\u0000/1",
      "/team/issues\n/1",
      `/${"a".repeat(2049)}`,
    ]) {
      expect(normalizeAppNavigatePath(bad)).toBeNull();
      expect(buildBayclawAppNavigateUrl(bad)).toBeNull();
    }
  });
});

describe("resolveOpenInAppTargetPath", () => {
  it("resolves workspace and deep-link paths", () => {
    expect(
      resolveOpenInAppTargetPath({
        pathname: "/team/projects/abc",
        search: "?view=cockpit",
        hash: "#milestones",
      }),
    ).toEqual({
      targetPath: "/team/projects/abc?view=cockpit#milestones",
      forcePrompt: false,
    });
  });

  it("recovers the deep-link destination from /login?next=...", () => {
    expect(
      resolveOpenInAppTargetPath({
        pathname: "/login",
        search: `?next=${encodeURIComponent("/team/issues/MUL-99#c2")}`,
        hash: "",
      }),
    ).toEqual({
      targetPath: "/team/issues/MUL-99#c2",
      forcePrompt: false,
    });

    // Bare /login maps to app root so desktop visitors can jump straight in.
    expect(
      resolveOpenInAppTargetPath({ pathname: "/login", search: "", hash: "" }),
    ).toEqual({
      targetPath: "/",
      forcePrompt: false,
    });
  });

  it("skips CLI/desktop auth handshakes, excluded browser routes, and ?web=1/?no_app=1", () => {
    expect(
      resolveOpenInAppTargetPath({
        pathname: "/login",
        search: "?cli_callback=http://127.0.0.1:9999&cli_state=abc",
        hash: "",
      }),
    ).toBeNull();
    expect(
      resolveOpenInAppTargetPath({
        pathname: "/login",
        search: "?desktop_nonce=xyz",
        hash: "",
      }),
    ).toBeNull();
    expect(
      resolveOpenInAppTargetPath({
        pathname: "/downloads/shell/",
        search: "",
        hash: "",
      }),
    ).toBeNull();
    expect(
      resolveOpenInAppTargetPath({
        pathname: "/auth/callback",
        search: "?code=123",
        hash: "",
      }),
    ).toBeNull();
    expect(
      resolveOpenInAppTargetPath({
        pathname: "/team/issues/MUL-1",
        search: "?web=1",
        hash: "",
      }),
    ).toBeNull();
    expect(
      resolveOpenInAppTargetPath({
        pathname: "/team/issues/MUL-1",
        search: "?no_app=1",
        hash: "",
      }),
    ).toBeNull();
  });

  it("supports ?open_in_app=1 to force showing the prompt", () => {
    expect(
      resolveOpenInAppTargetPath({
        pathname: "/team/inbox",
        search: "?open_in_app=1",
        hash: "",
      }),
    ).toEqual({
      targetPath: "/team/inbox",
      forcePrompt: true,
    });
  });
});

describe("environment & preference helpers", () => {
  it("distinguishes desktop browsers from mobile user agents", () => {
    expect(
      isDesktopBrowserUserAgent(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
      ),
    ).toBe(true);
    expect(
      isDesktopBrowserUserAgent(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148",
      ),
    ).toBe(false);
    expect(
      isDesktopBrowserUserAgent(
        "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36",
      ),
    ).toBe(false);
  });

  it("detects when running inside the Electron desktop shell", () => {
    expect(isRunningInsideDesktopApp(window)).toBe(false);
    Object.defineProperty(window, "desktopAPI", {
      configurable: true,
      value: { shellKind: "thin" },
    });
    expect(isRunningInsideDesktopApp(window)).toBe(true);
  });

  it("persists open-in-app preferences and session dismissal", () => {
    expect(readOpenInAppPreference()).toBe("ask");
    writeOpenInAppPreference("always");
    expect(window.localStorage.getItem(OPEN_IN_APP_PREFERENCE_KEY)).toBe("always");
    expect(readOpenInAppPreference()).toBe("always");

    writeOpenInAppPreference("browser");
    expect(readOpenInAppPreference()).toBe("browser");

    writeOpenInAppPreference("ask");
    expect(window.localStorage.getItem(OPEN_IN_APP_PREFERENCE_KEY)).toBeNull();
    expect(readOpenInAppPreference()).toBe("ask");

    expect(isOpenInAppSessionDismissed()).toBe(false);
    markOpenInAppSessionDismissed();
    expect(window.sessionStorage.getItem(OPEN_IN_APP_SESSION_DISMISSED_KEY)).toBe("1");
    expect(isOpenInAppSessionDismissed()).toBe(true);
  });
});

describe("launchBayclawAppHandoff", () => {
  it("resolves onOpened when the browser window blurs after protocol trigger", () => {
    vi.useFakeTimers();
    const onOpened = vi.fn();
    const onTimeout = vi.fn();
    const trigger = vi.fn();

    launchBayclawAppHandoff(
      "bayclaw-open://navigate?path=%2Fteam%2Finbox",
      { onOpened, onTimeout },
      { timeoutMs: 1500, trigger },
    );

    expect(trigger).toHaveBeenCalledWith(
      "bayclaw-open://navigate?path=%2Fteam%2Finbox",
    );
    window.dispatchEvent(new Event("blur"));
    vi.advanceTimersByTime(2000);

    expect(onOpened).toHaveBeenCalledTimes(1);
    expect(onTimeout).not.toHaveBeenCalled();
  });

  it("resolves onTimeout when the desktop app does not claim focus", () => {
    vi.useFakeTimers();
    const onOpened = vi.fn();
    const onTimeout = vi.fn();
    const trigger = vi.fn();

    launchBayclawAppHandoff(
      "bayclaw-open://navigate?path=%2Fteam%2Finbox",
      { onOpened, onTimeout },
      { timeoutMs: 1200, trigger },
    );

    vi.advanceTimersByTime(1200);
    expect(onTimeout).toHaveBeenCalledTimes(1);
    expect(onOpened).not.toHaveBeenCalled();
  });
});
