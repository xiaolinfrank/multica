import type {
  DesktopViewId,
  HerdrTerminalSummary,
  ShellConfig,
} from "../shared/types";

/** Width of the left navigation rail in device-independent pixels. */
export const RAIL_WIDTH = 52;

/** Height of the Layer 1 global bottom activity bar in device-independent pixels. */
export const ACTIVITY_BAR_HEIGHT = 38;

/** Height of the BayClaw multi-tab bar in device-independent pixels. */
export const BAYCLAW_TAB_BAR_HEIGHT = 36;

/** Default width of the Layer 2 right-side live execution drawer. */
export const DEFAULT_DRAWER_WIDTH = 460;

/** Minimum width kept for the primary content view when the right drawer is open. */
export const MIN_CONTENT_WIDTH_WITH_DRAWER = 400;

/** Duration a recently completed managed task keeps the bottom activity bar visible. */
export const RECENT_COMPLETED_WINDOW_MS = 30_000;

export interface ViewRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ViewLayoutOptions {
  showBayClawTabBar?: boolean;
  showActivityBar?: boolean;
  showDrawer?: boolean;
  drawerWidth?: number;
}

export interface ComputedViewBounds {
  rail: ViewRect | null;
  tabBar: ViewRect | null;
  content: ViewRect;
  activityBar: ViewRect | null;
  drawer: ViewRect | null;
}

export interface ActivityBarVisibilityInput {
  bayclawAuthUnlocked: boolean;
  railVisible: boolean;
  activeView: DesktopViewId;
  terminals: readonly Pick<
    HerdrTerminalSummary,
    "address" | "managedByBayclaw" | "alive" | "status"
  >[];
  recentCompletedAddresses: ReadonlyMap<string, number>;
  nowMs: number;
  drawerOpen: boolean;
  dismissedKey: string | null;
  starNativeUiActive?: boolean;
}

/**
 * True when the shell hosts additional views (Star / Herdr monitor) that must
 * stay behind the single BayClaw login screen until the user signs in.
 */
export function shouldGateDesktopOnBayClawLogin(config: ShellConfig): boolean {
  return config.star?.enabled === true || config.herdr?.enabled === true;
}

/**
 * The rail appears only when the user opted into Star or Herdr AND has an
 * active BayClaw session (so unauthenticated users see a single login door).
 * A team-only v0.3.5 config has neither key, so it keeps the exact full-bleed
 * layout.
 */
export function shouldShowRail(
  config: ShellConfig,
  herdrAvailable: boolean,
  authUnlocked = true,
): boolean {
  void herdrAvailable;
  if (!authUnlocked) return false;
  return config.star?.enabled === true || config.herdr?.enabled === true;
}

/**
 * Star-enabled users land on Star unless they explicitly chose BayClaw or the
 * last visited view. Unauthenticated sessions and users without Star always
 * land on BayClaw so only a single login screen is ever shown.
 */
export function resolveInitialView(
  config: ShellConfig,
  lastView?: DesktopViewId | null,
  authUnlocked = true,
): DesktopViewId {
  if (!authUnlocked) return "bayclaw";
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
 * Splits the content area into an optional left rail, optional bottom activity
 * bar, optional right live drawer, and the primary content area with zero
 * overlap. Existing 2-argument callers keep working unchanged.
 */
export function computeViewBounds(
  contentSize: { width: number; height: number },
  showRail: boolean,
  options?: ViewLayoutOptions,
): ComputedViewBounds {
  const width = clampSize(contentSize.width);
  const height = clampSize(contentSize.height);

  const hasRail = showRail && width > RAIL_WIDTH;
  const rail: ViewRect | null = hasRail
    ? { x: 0, y: 0, width: RAIL_WIDTH, height }
    : null;
  const areaX = hasRail ? RAIL_WIDTH : 0;
  const areaW = hasRail ? width - RAIL_WIDTH : width;
  const areaH = height;

  const hasActivityBar =
    options?.showActivityBar === true &&
    areaH > ACTIVITY_BAR_HEIGHT + 160 &&
    areaW >= 320;
  const activityBar: ViewRect | null = hasActivityBar
    ? {
        x: areaX,
        y: areaH - ACTIVITY_BAR_HEIGHT,
        width: areaW,
        height: ACTIVITY_BAR_HEIGHT,
      }
    : null;
  const bodyH = hasActivityBar ? areaH - ACTIVITY_BAR_HEIGHT : areaH;

  const hasTabBar =
    options?.showBayClawTabBar === true &&
    areaW > 0 &&
    bodyH > BAYCLAW_TAB_BAR_HEIGHT + 120;
  const tabBar: ViewRect | null = hasTabBar
    ? { x: areaX, y: 0, width: areaW, height: BAYCLAW_TAB_BAR_HEIGHT }
    : null;
  const contentTop = hasTabBar ? BAYCLAW_TAB_BAR_HEIGHT : 0;
  const contentH = hasTabBar ? bodyH - BAYCLAW_TAB_BAR_HEIGHT : bodyH;

  let drawer: ViewRect | null = null;
  let content: ViewRect;
  if (
    options?.showDrawer === true &&
    areaW >= MIN_CONTENT_WIDTH_WITH_DRAWER + 320
  ) {
    const rawRequested = options.drawerWidth ?? DEFAULT_DRAWER_WIDTH;
    const safeRequested = Number.isFinite(rawRequested)
      ? Math.floor(rawRequested)
      : DEFAULT_DRAWER_WIDTH;
    const clampedByRatio = Math.min(
      Math.max(320, safeRequested),
      Math.floor(areaW * 0.52),
    );
    const drawerW = Math.min(clampedByRatio, areaW - MIN_CONTENT_WIDTH_WITH_DRAWER);
    drawer = {
      x: areaX + (areaW - drawerW),
      y: contentTop,
      width: drawerW,
      height: contentH,
    };
    content = {
      x: areaX,
      y: contentTop,
      width: areaW - drawerW,
      height: contentH,
    };
  } else {
    content = {
      x: areaX,
      y: contentTop,
      width: areaW,
      height: contentH,
    };
  }

  return {
    rail,
    tabBar,
    content,
    activityBar,
    drawer,
  };
}

/**
 * Stable signature of the active and recently completed BayClaw-managed tasks
 * driving bottom-bar dismissal. Any new started task or transition into
 * `blocked` produces a new signature, waking a dismissed bar automatically.
 */
export function computeActivityBarSignature(
  terminals: readonly Pick<
    HerdrTerminalSummary,
    "address" | "managedByBayclaw" | "alive" | "status"
  >[],
  recentCompletedAddresses: ReadonlyMap<string, number>,
  nowMs: number,
): string {
  const active = terminals
    .filter(
      (terminal) =>
        terminal.managedByBayclaw &&
        terminal.alive &&
        (terminal.status === "working" || terminal.status === "blocked"),
    )
    .map((terminal) => `${terminal.address}:${terminal.status}`)
    .sort();
  const recent = [...recentCompletedAddresses.entries()]
    .filter(
      ([, completedAt]) =>
        nowMs - completedAt >= 0 && nowMs - completedAt <= RECENT_COMPLETED_WINDOW_MS,
    )
    .map(([address]) => address)
    .sort();
  return `${active.join(",")}|${recent.join(",")}`;
}

/**
 * Determines whether the Layer 1 global bottom activity bar should be visible.
 */
export function shouldShowActivityBar(input: ActivityBarVisibilityInput): boolean {
  if (!input.bayclawAuthUnlocked || !input.railVisible) return false;
  if (input.activeView === "monitor") return false;
  if (input.starNativeUiActive && input.activeView === "star") return false;

  const hasActiveManaged = input.terminals.some(
    (terminal) =>
      terminal.managedByBayclaw &&
      terminal.alive &&
      (terminal.status === "working" || terminal.status === "blocked"),
  );
  const hasRecentCompleted = [...input.recentCompletedAddresses.values()].some(
    (completedAt) =>
      input.nowMs - completedAt >= 0 &&
      input.nowMs - completedAt <= RECENT_COMPLETED_WINDOW_MS,
  );

  if (!hasActiveManaged && !hasRecentCompleted && !input.drawerOpen) {
    return false;
  }
  if (input.drawerOpen) return true;

  const signature = computeActivityBarSignature(
    input.terminals,
    input.recentCompletedAddresses,
    input.nowMs,
  );
  if (input.dismissedKey !== null && input.dismissedKey === signature) {
    return false;
  }
  return true;
}
