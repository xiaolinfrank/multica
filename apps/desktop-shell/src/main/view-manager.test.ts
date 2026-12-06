// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { ShellConfig } from "../shared/types";
import {
  ACTIVITY_BAR_HEIGHT,
  DEFAULT_DRAWER_WIDTH,
  MIN_CONTENT_WIDTH_WITH_DRAWER,
  RAIL_WIDTH,
  RECENT_COMPLETED_WINDOW_MS,
  computeActivityBarSignature,
  computeViewBounds,
  resolveInitialView,
  shouldGateDesktopOnBayClawLogin,
  shouldShowActivityBar,
  shouldShowRail,
} from "./view-manager";

function config(patch: Partial<ShellConfig> = {}): ShellConfig {
  return { serverUrl: "https://bayclaw.example.com", allowSelfSignedCert: false, ...patch };
}

describe("shouldShowRail", () => {
  it("stays hidden for a team-only config", () => {
    expect(shouldShowRail(config(), false)).toBe(false);
    expect(shouldShowRail(config(), true)).toBe(false);
  });

  it("shows the rail when Star or Herdr is enabled", () => {
    expect(
      shouldShowRail(
        config({ star: { enabled: true, mode: "local", defaultLanding: "star" } }),
        false,
      ),
    ).toBe(true);
    expect(
      shouldShowRail(
        config({ herdr: { enabled: true, autoDiscoverAgents: true } }),
        false,
      ),
    ).toBe(true);
    expect(
      shouldShowRail(
        config({ star: { enabled: true, mode: "local", defaultLanding: "star" } }),
        true,
      ),
    ).toBe(true);
  });

  it("stays hidden when Star and Herdr are explicitly disabled", () => {
    expect(
      shouldShowRail(
        config({
          star: { enabled: false, mode: "local", defaultLanding: "bayclaw" },
          herdr: { enabled: false, autoDiscoverAgents: false },
        }),
        true,
      ),
    ).toBe(false);
  });

  it("hides the rail regardless of Star/Herdr settings while BayClaw auth is locked", () => {
    expect(
      shouldShowRail(
        config({
          star: { enabled: true, mode: "local", defaultLanding: "star" },
          herdr: { enabled: true, autoDiscoverAgents: true },
        }),
        true,
        false,
      ),
    ).toBe(false);
    expect(
      shouldShowRail(
        config({ star: { enabled: true, mode: "attached", defaultLanding: "star" } }),
        true,
        false,
      ),
    ).toBe(false);
  });
});

describe("shouldGateDesktopOnBayClawLogin", () => {
  it("gates only when Star or Herdr views are enabled", () => {
    expect(shouldGateDesktopOnBayClawLogin(config())).toBe(false);
    expect(
      shouldGateDesktopOnBayClawLogin(
        config({ star: { enabled: true, mode: "local", defaultLanding: "star" } }),
      ),
    ).toBe(true);
    expect(
      shouldGateDesktopOnBayClawLogin(
        config({ star: { enabled: true, mode: "attached", defaultLanding: "star" } }),
      ),
    ).toBe(true);
    expect(
      shouldGateDesktopOnBayClawLogin(
        config({ herdr: { enabled: true, autoDiscoverAgents: true } }),
      ),
    ).toBe(true);
  });
});

describe("resolveInitialView", () => {
  it("always lands on BayClaw when Star is disabled", () => {
    expect(resolveInitialView(config(), "star")).toBe("bayclaw");
    expect(
      resolveInitialView(
        config({ star: { enabled: false, mode: "local", defaultLanding: "star" } }),
        "star",
      ),
    ).toBe("bayclaw");
  });

  it("honors every Star landing preference", () => {
    const base = { enabled: true, mode: "local" as const };
    expect(
      resolveInitialView(config({ star: { ...base, defaultLanding: "star" } }), "bayclaw"),
    ).toBe("star");
    expect(
      resolveInitialView(config({ star: { ...base, defaultLanding: "bayclaw" } }), "star"),
    ).toBe("bayclaw");
    expect(
      resolveInitialView(config({ star: { ...base, defaultLanding: "last" } }), "monitor"),
    ).toBe("monitor");
    expect(
      resolveInitialView(config({ star: { ...base, defaultLanding: "last" } }), null),
    ).toBe("star");
  });

  it("forces BayClaw login screen across all Star modes while auth is locked", () => {
    for (const mode of ["local", "attached", "remote"] as const) {
      expect(
        resolveInitialView(
          config({ star: { enabled: true, mode, defaultLanding: "star" } }),
          "star",
          false,
        ),
      ).toBe("bayclaw");
    }
  });
});

describe("computeViewBounds", () => {
  it("reserves the rail on the left when shown", () => {
    expect(computeViewBounds({ width: 1280, height: 800 }, true)).toEqual({
      rail: { x: 0, y: 0, width: RAIL_WIDTH, height: 800 },
      content: { x: RAIL_WIDTH, y: 0, width: 1280 - RAIL_WIDTH, height: 800 },
      activityBar: null,
      drawer: null,
    });
  });

  it("uses the full content area when the rail is hidden", () => {
    expect(computeViewBounds({ width: 1024, height: 768 }, false)).toEqual({
      rail: null,
      content: { x: 0, y: 0, width: 1024, height: 768 },
      activityBar: null,
      drawer: null,
    });
  });

  it("collapses the rail at or below its own width", () => {
    for (const width of [0, 10, RAIL_WIDTH]) {
      expect(computeViewBounds({ width, height: 600 }, true).rail).toBeNull();
    }
    expect(computeViewBounds({ width: RAIL_WIDTH + 1, height: 600 }, true).rail).toEqual({
      x: 0,
      y: 0,
      width: RAIL_WIDTH,
      height: 600,
    });
  });

  it("clamps negative, fractional, and non-finite sizes", () => {
    expect(computeViewBounds({ width: -50, height: -10 }, false)).toEqual({
      rail: null,
      content: { x: 0, y: 0, width: 0, height: 0 },
      activityBar: null,
      drawer: null,
    });
    expect(computeViewBounds({ width: 100.9, height: 80.2 }, false).content).toEqual({
      x: 0,
      y: 0,
      width: 100,
      height: 80,
    });
    expect(computeViewBounds({ width: Number.NaN, height: Number.POSITIVE_INFINITY }, true))
      .toEqual({
        rail: null,
        content: { x: 0, y: 0, width: 0, height: 0 },
        activityBar: null,
        drawer: null,
      });
  });

  it("computes non-overlapping rail, content, drawer, and bottom activity bar bounds", () => {
    const bounds = computeViewBounds({ width: 1400, height: 900 }, true, {
      showActivityBar: true,
      showDrawer: true,
    });
    const areaW = 1400 - RAIL_WIDTH;
    const bodyH = 900 - ACTIVITY_BAR_HEIGHT;
    expect(bounds).toEqual({
      rail: { x: 0, y: 0, width: RAIL_WIDTH, height: 900 },
      activityBar: {
        x: RAIL_WIDTH,
        y: bodyH,
        width: areaW,
        height: ACTIVITY_BAR_HEIGHT,
      },
      drawer: {
        x: RAIL_WIDTH + (areaW - DEFAULT_DRAWER_WIDTH),
        y: 0,
        width: DEFAULT_DRAWER_WIDTH,
        height: bodyH,
      },
      content: {
        x: RAIL_WIDTH,
        y: 0,
        width: areaW - DEFAULT_DRAWER_WIDTH,
        height: bodyH,
      },
    });
  });

  it("clamps drawer width to 52% and keeps minimum content width, hiding drawer on narrow windows", () => {
    const tight = computeViewBounds({ width: 800, height: 700 }, false, {
      showDrawer: true,
      drawerWidth: 900,
    });
    expect(tight.drawer).toEqual({ x: 400, y: 0, width: 400, height: 700 });
    expect(tight.content).toEqual({ x: 0, y: 0, width: 400, height: 700 });
    expect(tight.content.width).toBeGreaterThanOrEqual(MIN_CONTENT_WIDTH_WITH_DRAWER);

    const tooNarrow = computeViewBounds({ width: 700, height: 700 }, false, {
      showDrawer: true,
    });
    expect(tooNarrow.drawer).toBeNull();
    expect(tooNarrow.content).toEqual({ x: 0, y: 0, width: 700, height: 700 });

    const tooShortForBar = computeViewBounds({ width: 900, height: 190 }, false, {
      showActivityBar: true,
    });
    expect(tooShortForBar.activityBar).toBeNull();
    expect(tooShortForBar.content.height).toBe(190);
  });
});

describe("shouldShowActivityBar", () => {
  const now = 1_000_000;
  const activeTask = {
    address: "t1",
    managedByBayclaw: true,
    alive: true,
    status: "working" as const,
  };

  it("hides when auth is locked, rail is hidden, or monitor view is active", () => {
    expect(
      shouldShowActivityBar({
        bayclawAuthUnlocked: false,
        railVisible: true,
        activeView: "star",
        terminals: [activeTask],
        recentCompletedAddresses: new Map(),
        nowMs: now,
        drawerOpen: false,
        dismissedKey: null,
      }),
    ).toBe(false);
    expect(
      shouldShowActivityBar({
        bayclawAuthUnlocked: true,
        railVisible: true,
        activeView: "monitor",
        terminals: [activeTask],
        recentCompletedAddresses: new Map(),
        nowMs: now,
        drawerOpen: true,
        dismissedKey: null,
      }),
    ).toBe(false);
  });

  it("ignores unmanaged terminals and shows for managed active or recent completed tasks", () => {
    expect(
      shouldShowActivityBar({
        bayclawAuthUnlocked: true,
        railVisible: true,
        activeView: "bayclaw",
        terminals: [{ ...activeTask, managedByBayclaw: false }],
        recentCompletedAddresses: new Map(),
        nowMs: now,
        drawerOpen: false,
        dismissedKey: null,
      }),
    ).toBe(false);

    expect(
      shouldShowActivityBar({
        bayclawAuthUnlocked: true,
        railVisible: true,
        activeView: "star",
        terminals: [activeTask],
        recentCompletedAddresses: new Map(),
        nowMs: now,
        drawerOpen: false,
        dismissedKey: null,
      }),
    ).toBe(true);

    expect(
      shouldShowActivityBar({
        bayclawAuthUnlocked: true,
        railVisible: true,
        activeView: "star",
        terminals: [],
        recentCompletedAddresses: new Map([["t1", now - 5_000]]),
        nowMs: now,
        drawerOpen: false,
        dismissedKey: null,
      }),
    ).toBe(true);

    expect(
      shouldShowActivityBar({
        bayclawAuthUnlocked: true,
        railVisible: true,
        activeView: "star",
        terminals: [],
        recentCompletedAddresses: new Map([["t1", now - RECENT_COMPLETED_WINDOW_MS - 1]]),
        nowMs: now,
        drawerOpen: false,
        dismissedKey: null,
      }),
    ).toBe(false);
  });

  it("respects dismissal until a new task or blocked transition changes the signature", () => {
    const sig = computeActivityBarSignature([activeTask], new Map(), now);
    expect(
      shouldShowActivityBar({
        bayclawAuthUnlocked: true,
        railVisible: true,
        activeView: "star",
        terminals: [activeTask],
        recentCompletedAddresses: new Map(),
        nowMs: now,
        drawerOpen: false,
        dismissedKey: sig,
      }),
    ).toBe(false);

    // Same task becomes blocked -> signature changes -> bar re-appears.
    expect(
      shouldShowActivityBar({
        bayclawAuthUnlocked: true,
        railVisible: true,
        activeView: "star",
        terminals: [{ ...activeTask, status: "blocked" }],
        recentCompletedAddresses: new Map(),
        nowMs: now,
        drawerOpen: false,
        dismissedKey: sig,
      }),
    ).toBe(true);

    // Drawer open keeps bar visible even if dismissed earlier.
    expect(
      shouldShowActivityBar({
        bayclawAuthUnlocked: true,
        railVisible: true,
        activeView: "star",
        terminals: [activeTask],
        recentCompletedAddresses: new Map(),
        nowMs: now,
        drawerOpen: true,
        dismissedKey: sig,
      }),
    ).toBe(true);
  });

  it("hides Electron activity bar on Star when Star native local-agents UI is active, while keeping it on Team Space", () => {
    expect(
      shouldShowActivityBar({
        bayclawAuthUnlocked: true,
        railVisible: true,
        activeView: "star",
        terminals: [activeTask],
        recentCompletedAddresses: new Map(),
        nowMs: now,
        drawerOpen: true,
        dismissedKey: null,
        starNativeUiActive: true,
      }),
    ).toBe(false);

    expect(
      shouldShowActivityBar({
        bayclawAuthUnlocked: true,
        railVisible: true,
        activeView: "bayclaw",
        terminals: [activeTask],
        recentCompletedAddresses: new Map(),
        nowMs: now,
        drawerOpen: false,
        dismissedKey: null,
        starNativeUiActive: true,
      }),
    ).toBe(true);
  });
});
