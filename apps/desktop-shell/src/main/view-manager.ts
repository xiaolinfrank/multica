import type { DesktopViewId, ShellConfig } from "../shared/types";

/** Width of the left navigation rail in device-independent pixels. */
export const RAIL_WIDTH = 52;

export interface ViewRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * The rail appears only when the user opted into Star or Herdr. A team-only
 * v0.3.5 config has neither key, so it keeps the exact full-bleed layout.
 */
export function shouldShowRail(config: ShellConfig, herdrAvailable: boolean): boolean {
  void herdrAvailable;
  return config.star?.enabled === true || config.herdr?.enabled === true;
}

/**
 * Star-enabled users land on Star unless they explicitly chose BayClaw or the
 * last visited view. Users without Star can never land anywhere but BayClaw.
 */
export function resolveInitialView(
  config: ShellConfig,
  lastView?: DesktopViewId | null,
): DesktopViewId {
  if (config.star?.enabled !== true) return "bayclaw";
  const landing = config.star.defaultLanding;
  if (landing === "bayclaw") return "bayclaw";
  if (landing === "last") return lastView ?? "star";
  return "star";
}

function clampSize(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.floor(value));
}

/**
 * Splits the content area into an optional rail and the remaining view area.
 * A width narrower than the rail collapses the rail so content stays usable.
 */
export function computeViewBounds(
  contentSize: { width: number; height: number },
  showRail: boolean,
): { rail: ViewRect | null; content: ViewRect } {
  const width = clampSize(contentSize.width);
  const height = clampSize(contentSize.height);
  if (showRail && width > RAIL_WIDTH) {
    return {
      rail: { x: 0, y: 0, width: RAIL_WIDTH, height },
      content: {
        x: RAIL_WIDTH,
        y: 0,
        width: width - RAIL_WIDTH,
        height,
      },
    };
  }
  return {
    rail: null,
    content: { x: 0, y: 0, width, height },
  };
}
