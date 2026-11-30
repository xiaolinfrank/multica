import fs from "node:fs";
import path from "node:path";

export const DEFAULT_WINDOW_WIDTH = 1280;
export const DEFAULT_WINDOW_HEIGHT = 860;
export const MIN_WINDOW_WIDTH = 720;
export const MIN_WINDOW_HEIGHT = 520;
export const WINDOW_STATE_FILENAME = "window-state.json";

export interface WindowState {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  isMaximized?: boolean;
  isFullScreen?: boolean;
}

export interface Rectangle {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type DisplayWorkArea = Rectangle;

export interface ResolvedWindowOptions {
  width: number;
  height: number;
  x?: number;
  y?: number;
  isMaximized: boolean;
  isFullScreen: boolean;
}

export function windowStateFilePath(userDataPath: string): string {
  return path.join(userDataPath, WINDOW_STATE_FILENAME);
}

function finiteRounded(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.round(value);
}

/**
 * Reads a persisted geometry file. Malformed JSON, a non-object document, and
 * non-numeric fields each degrade to whatever could be salvaged, so a corrupted
 * file can never prevent a window from opening.
 */
export function parseWindowState(raw: string): WindowState {
  if (typeof raw !== "string" || raw.trim() === "") return {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};

  const record = parsed as Record<string, unknown>;
  const state: WindowState = {};

  const x = finiteRounded(record.x);
  if (x !== undefined) state.x = x;
  const y = finiteRounded(record.y);
  if (y !== undefined) state.y = y;
  const width = finiteRounded(record.width);
  if (width !== undefined) state.width = width;
  const height = finiteRounded(record.height);
  if (height !== undefined) state.height = height;
  if (typeof record.isMaximized === "boolean") state.isMaximized = record.isMaximized;
  if (typeof record.isFullScreen === "boolean") state.isFullScreen = record.isFullScreen;

  return state;
}

function isUsableArea(area: Rectangle | undefined | null): area is Rectangle {
  if (!area) return false;
  return (
    Number.isFinite(area.x) &&
    Number.isFinite(area.y) &&
    Number.isFinite(area.width) &&
    Number.isFinite(area.height) &&
    area.width > 0 &&
    area.height > 0
  );
}

function intersectionArea(a: Rectangle, b: Rectangle): number {
  const overlapWidth = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const overlapHeight = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  if (overlapWidth <= 0 || overlapHeight <= 0) return 0;
  return overlapWidth * overlapHeight;
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

/**
 * Turns persisted geometry into BrowserWindow options for the displays that are
 * actually attached now. A window that used to live on a disconnected monitor
 * keeps its size and maximize/full-screen state but drops its position, so
 * Electron centers it on the primary display instead of off-screen.
 */
export function resolveWindowOptions(
  saved: WindowState,
  displays: readonly DisplayWorkArea[],
  primaryWorkArea?: DisplayWorkArea,
): ResolvedWindowOptions {
  const savedWidth =
    typeof saved.width === "number" && saved.width > 0 ? saved.width : DEFAULT_WINDOW_WIDTH;
  const savedHeight =
    typeof saved.height === "number" && saved.height > 0 ? saved.height : DEFAULT_WINDOW_HEIGHT;

  const width = Math.max(MIN_WINDOW_WIDTH, savedWidth);
  const height = Math.max(MIN_WINDOW_HEIGHT, savedHeight);

  const usableDisplays = displays.filter((display) => isUsableArea(display));
  const hasCompleteBounds =
    typeof saved.x === "number" &&
    Number.isFinite(saved.x) &&
    typeof saved.y === "number" &&
    Number.isFinite(saved.y) &&
    typeof saved.width === "number" &&
    saved.width > 0 &&
    typeof saved.height === "number" &&
    saved.height > 0;

  let matched: Rectangle | null = null;
  if (hasCompleteBounds) {
    const savedBounds: Rectangle = {
      x: saved.x as number,
      y: saved.y as number,
      width: saved.width as number,
      height: saved.height as number,
    };
    let bestOverlap = 0;
    for (const display of usableDisplays) {
      const overlap = intersectionArea(savedBounds, display);
      if (overlap > bestOverlap) {
        bestOverlap = overlap;
        matched = display;
      }
    }
  }

  const clampTarget: Rectangle | null =
    matched ??
    (isUsableArea(primaryWorkArea) ? primaryWorkArea : null) ??
    usableDisplays[0] ??
    null;

  const resolved: ResolvedWindowOptions = {
    width: clampTarget ? Math.min(width, clampTarget.width) : width,
    height: clampTarget ? Math.min(height, clampTarget.height) : height,
    isMaximized: saved.isMaximized === true,
    isFullScreen: saved.isFullScreen === true,
  };

  if (matched && hasCompleteBounds) {
    resolved.x = clamp(
      saved.x as number,
      matched.x,
      matched.x + matched.width - resolved.width,
    );
    resolved.y = clamp(
      saved.y as number,
      matched.y,
      matched.y + matched.height - resolved.height,
    );
  }

  return resolved;
}

export interface SnapshotableWindow {
  isDestroyed(): boolean;
  getNormalBounds(): Rectangle;
  isMaximized(): boolean;
  isFullScreen(): boolean;
}

/** Captures restorable geometry; a window already torn down yields `null`. */
export function snapshotWindowState(win: SnapshotableWindow): WindowState | null {
  try {
    if (win.isDestroyed()) return null;
    const bounds = win.getNormalBounds();
    return {
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      isMaximized: win.isMaximized(),
      isFullScreen: win.isFullScreen(),
    };
  } catch {
    return null;
  }
}

/** Best-effort read: a missing, unreadable, or corrupt file yields `{}`. */
export function loadWindowState(filePath: string): WindowState {
  try {
    return parseWindowState(fs.readFileSync(filePath, "utf8"));
  } catch {
    return {};
  }
}

function serializeWindowState(state: WindowState): string {
  return `${JSON.stringify(state, null, 2)}\n`;
}

/**
 * Writes geometry atomically: a sibling temp file is renamed over the target so
 * a crash mid-write cannot leave truncated JSON. Failures (read-only profile,
 * full disk) are swallowed because this runs from resize/close handlers.
 */
export function saveWindowStateSync(filePath: string, state: WindowState): void {
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tempPath, serializeWindowState(state), {
      encoding: "utf8",
      mode: 0o600,
    });

    try {
      fs.renameSync(tempPath, filePath);
      return;
    } catch {
      // Windows refuses rename over an existing file; fall through to replace.
    }

    try {
      fs.unlinkSync(filePath);
    } catch {
      // Missing target is fine.
    }
    fs.renameSync(tempPath, filePath);
  } catch {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Best effort only.
    }
  }
}

const WINDOW_STATE_EVENTS = [
  "resize",
  "move",
  "maximize",
  "unmaximize",
  "enter-full-screen",
  "leave-full-screen",
] as const;

export interface TrackableWindow extends SnapshotableWindow {
  on(event: string, listener: () => void): unknown;
}

/**
 * Persists geometry as the user moves, resizes, or toggles window modes. Saves
 * are debounced so a drag writes once, while `close` flushes immediately so the
 * last position survives a quit.
 */
export function trackWindowState(
  win: TrackableWindow,
  filePath: string,
  debounceMs = 250,
): void {
  let timer: ReturnType<typeof setTimeout> | null = null;

  const cancel = (): void => {
    if (timer === null) return;
    clearTimeout(timer);
    timer = null;
  };

  const flush = (): void => {
    cancel();
    const state = snapshotWindowState(win);
    if (state) saveWindowStateSync(filePath, state);
  };

  const schedule = (): void => {
    cancel();
    timer = setTimeout(flush, debounceMs);
  };

  for (const event of WINDOW_STATE_EVENTS) win.on(event, schedule);
  win.on("close", flush);
  win.on("closed", cancel);
}
