// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { ShellConfig } from "../shared/types";
import {
  RAIL_WIDTH,
  computeViewBounds,
  resolveInitialView,
  shouldGateDesktopOnBayClawLogin,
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
    });
  });

  it("uses the full content area when the rail is hidden", () => {
    expect(computeViewBounds({ width: 1024, height: 768 }, false)).toEqual({
      rail: null,
      content: { x: 0, y: 0, width: 1024, height: 768 },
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
      });
  });
});
