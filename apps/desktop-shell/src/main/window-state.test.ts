// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_WINDOW_HEIGHT,
  DEFAULT_WINDOW_WIDTH,
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
  WINDOW_STATE_FILENAME,
  loadWindowState,
  parseWindowState,
  resolveWindowOptions,
  saveWindowStateSync,
  snapshotWindowState,
  windowStateFilePath,
} from "./window-state";

const primary = { x: 0, y: 0, width: 1920, height: 1080 };
const secondary = { x: 1920, y: 0, width: 2560, height: 1440 };

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bayclaw-window-state-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("windowStateFilePath", () => {
  it("joins the user data directory with the state filename", () => {
    expect(windowStateFilePath("/tmp/user-data")).toBe(
      path.join("/tmp/user-data", WINDOW_STATE_FILENAME),
    );
  });
});

describe("parseWindowState", () => {
  it("reads a complete document", () => {
    expect(
      parseWindowState(
        JSON.stringify({
          x: 10,
          y: 20,
          width: 1000,
          height: 700,
          isMaximized: true,
          isFullScreen: false,
        }),
      ),
    ).toEqual({
      x: 10,
      y: 20,
      width: 1000,
      height: 700,
      isMaximized: true,
      isFullScreen: false,
    });
  });

  it("rounds finite numbers", () => {
    expect(parseWindowState('{"x":10.4,"y":20.6,"width":1000.5,"height":700.49}')).toEqual({
      x: 10,
      y: 21,
      width: 1001,
      height: 700,
    });
  });

  it("ignores non-finite, string, null, and boolean geometry fields", () => {
    expect(
      parseWindowState(
        '{ "x": "10", "y": null, "width": true, "height": -5, "isMaximized": "yes" }',
      ),
    ).toEqual({ height: -5 });
  });

  it("returns an empty state for corrupt or non-object documents", () => {
    for (const raw of ["", "   ", "{not json", "[]", '"string"', "42", "null"]) {
      expect(parseWindowState(raw)).toEqual({});
    }
  });

  it("keeps partial documents usable", () => {
    expect(parseWindowState('{"width": 900.6}')).toEqual({ width: 901 });
  });
});

describe("resolveWindowOptions", () => {
  it("returns defaults when nothing was saved", () => {
    expect(resolveWindowOptions({}, [primary], primary)).toEqual({
      width: DEFAULT_WINDOW_WIDTH,
      height: DEFAULT_WINDOW_HEIGHT,
      isMaximized: false,
      isFullScreen: false,
    });
  });

  it("preserves bounds on the primary display", () => {
    expect(
      resolveWindowOptions(
        { x: 100, y: 60, width: 1000, height: 700, isMaximized: true },
        [primary, secondary],
        primary,
      ),
    ).toEqual({
      x: 100,
      y: 60,
      width: 1000,
      height: 700,
      isMaximized: true,
      isFullScreen: false,
    });
  });

  it("preserves bounds on a secondary display", () => {
    expect(
      resolveWindowOptions(
        { x: 2000, y: 100, width: 1200, height: 800, isFullScreen: true },
        [primary, secondary],
        primary,
      ),
    ).toEqual({
      x: 2000,
      y: 100,
      width: 1200,
      height: 800,
      isMaximized: false,
      isFullScreen: true,
    });
  });

  it("clamps partially off-screen bounds inside the intersecting work area", () => {
    const resolved = resolveWindowOptions(
      { x: 1500, y: 900, width: 800, height: 600 },
      [primary],
      primary,
    );
    expect(resolved).toEqual({
      x: primary.width - 800,
      y: primary.height - 600,
      width: 800,
      height: 600,
      isMaximized: false,
      isFullScreen: false,
    });
  });

  it("clamps negative offsets back into the work area", () => {
    const resolved = resolveWindowOptions(
      { x: -300, y: -200, width: 900, height: 700 },
      [primary],
      primary,
    );
    expect(resolved.x).toBe(0);
    expect(resolved.y).toBe(0);
    expect(resolved.width).toBe(900);
    expect(resolved.height).toBe(700);
  });

  it("drops the position of a window on a disconnected monitor", () => {
    const resolved = resolveWindowOptions(
      { x: 6000, y: 4000, width: 3000, height: 2000, isMaximized: true },
      [primary],
      primary,
    );
    expect(resolved).toEqual({
      width: primary.width,
      height: primary.height,
      isMaximized: true,
      isFullScreen: false,
    });
    expect(resolved.x).toBeUndefined();
    expect(resolved.y).toBeUndefined();
  });

  it("raises undersized dimensions to the minimum size", () => {
    const resolved = resolveWindowOptions(
      { x: 10, y: 10, width: 300, height: 120 },
      [primary],
      primary,
    );
    expect(resolved.width).toBe(MIN_WINDOW_WIDTH);
    expect(resolved.height).toBe(MIN_WINDOW_HEIGHT);
  });

  it("still clamps the minimum size to a smaller display", () => {
    const small = { x: 0, y: 0, width: 600, height: 400 };
    const resolved = resolveWindowOptions(
      { x: 0, y: 0, width: 300, height: 300 },
      [small],
      small,
    );
    expect(resolved.width).toBe(600);
    expect(resolved.height).toBe(400);
  });

  it("picks the display with the larger intersection area", () => {
    // 68% of the width sits on the secondary display, so clamping is relative
    // to the secondary work area (x >= 1920), not the primary one.
    const resolved = resolveWindowOptions(
      { x: 1600, y: 100, width: 1000, height: 700 },
      [primary, secondary],
      primary,
    );
    expect(resolved).toEqual({
      x: secondary.x,
      y: 100,
      width: 1000,
      height: 700,
      isMaximized: false,
      isFullScreen: false,
    });
  });

  it("falls back to the first usable display without a primary work area", () => {
    const resolved = resolveWindowOptions(
      { x: 9000, y: 9000, width: 1000, height: 700 },
      [{ x: 0, y: 0, width: 0, height: 0 }, secondary],
    );
    expect(resolved.width).toBe(1000);
    expect(resolved.height).toBe(700);
    expect(resolved.x).toBeUndefined();
  });
});

describe("loadWindowState and saveWindowStateSync", () => {
  it("round-trips through a real file with restrictive permissions", () => {
    const dir = path.join(makeTempDir(), "nested");
    const file = windowStateFilePath(dir);
    const state = {
      x: 12,
      y: 34,
      width: 1200,
      height: 800,
      isMaximized: true,
      isFullScreen: false,
    };

    saveWindowStateSync(file, state);

    expect(loadWindowState(file)).toEqual(state);
    expect(fs.readFileSync(file, "utf8").endsWith("\n")).toBe(true);

    if (process.platform !== "win32") {
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    }
  });

  it("replaces an existing file atomically", () => {
    const file = windowStateFilePath(makeTempDir());
    saveWindowStateSync(file, { width: 1000, height: 700 });
    saveWindowStateSync(file, { width: 1100, height: 750 });
    expect(loadWindowState(file)).toEqual({ width: 1100, height: 750 });
    expect(fs.readdirSync(path.dirname(file))).toEqual([WINDOW_STATE_FILENAME]);
  });

  it("returns an empty state for a missing or corrupt file", () => {
    const dir = makeTempDir();
    expect(loadWindowState(windowStateFilePath(dir))).toEqual({});

    const corrupt = path.join(dir, "corrupt.json");
    fs.writeFileSync(corrupt, "{ broken");
    expect(loadWindowState(corrupt)).toEqual({});
  });

  it("never throws when the target is not writable", () => {
    const dir = makeTempDir();
    const blocker = path.join(dir, "blocker");
    fs.writeFileSync(blocker, "not a directory");
    expect(() =>
      saveWindowStateSync(path.join(blocker, "state.json"), { width: 1000 }),
    ).not.toThrow();
  });
});

describe("snapshotWindowState", () => {
  it("returns null for a destroyed window", () => {
    expect(
      snapshotWindowState({
        isDestroyed: () => true,
        getNormalBounds: () => primary,
        isMaximized: () => false,
        isFullScreen: () => false,
      }),
    ).toBeNull();
  });

  it("returns null when reading bounds throws", () => {
    expect(
      snapshotWindowState({
        isDestroyed: () => false,
        getNormalBounds: () => {
          throw new Error("window is gone");
        },
        isMaximized: () => false,
        isFullScreen: () => false,
      }),
    ).toBeNull();
  });

  it("captures normal bounds plus window mode flags", () => {
    expect(
      snapshotWindowState({
        isDestroyed: () => false,
        getNormalBounds: () => ({ x: 40, y: 50, width: 1300, height: 900 }),
        isMaximized: () => true,
        isFullScreen: () => true,
      }),
    ).toEqual({
      x: 40,
      y: 50,
      width: 1300,
      height: 900,
      isMaximized: true,
      isFullScreen: true,
    });
  });
});
