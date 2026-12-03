// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_PERIODIC_UPDATE_INTERVAL_MS,
  MIN_PERIODIC_UPDATE_INTERVAL_MS,
  RESUME_UPDATE_DEBOUNCE_MS,
  STARTUP_UPDATE_DELAY_MS,
  UpdateCheckScheduler,
  resolveUpdateCheckIntervalMs,
} from "./update-scheduler";

describe("resolveUpdateCheckIntervalMs", () => {
  it("falls back to the four-hour default for missing or malformed values", () => {
    for (const raw of [undefined, "", "   ", "0", "-5000", "abc", "12.5", "100ms"]) {
      expect(resolveUpdateCheckIntervalMs(raw)).toBe(DEFAULT_PERIODIC_UPDATE_INTERVAL_MS);
    }
  });

  it("clamps small overrides to the minimum safety floor", () => {
    expect(resolveUpdateCheckIntervalMs("1000")).toBe(MIN_PERIODIC_UPDATE_INTERVAL_MS);
    expect(resolveUpdateCheckIntervalMs("59999")).toBe(MIN_PERIODIC_UPDATE_INTERVAL_MS);
  });

  it("accepts valid millisecond intervals above the floor", () => {
    expect(resolveUpdateCheckIntervalMs("60000")).toBe(60_000);
    expect(resolveUpdateCheckIntervalMs(" 3600000 ")).toBe(3_600_000);
  });
});

describe("UpdateCheckScheduler", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("runs the startup check once and then repeats on the configured interval", () => {
    let clock = 1_000_000;
    const onCheck = vi.fn();
    const scheduler = new UpdateCheckScheduler({
      onCheck,
      startupDelayMs: STARTUP_UPDATE_DELAY_MS,
      intervalMs: 4 * 60 * 60 * 1000,
      now: () => clock,
    });

    scheduler.start();
    vi.advanceTimersByTime(STARTUP_UPDATE_DELAY_MS - 1);
    expect(onCheck).not.toHaveBeenCalled();

    clock += STARTUP_UPDATE_DELAY_MS;
    vi.advanceTimersByTime(1);
    expect(onCheck).toHaveBeenCalledTimes(1);

    clock += 4 * 60 * 60 * 1000;
    vi.advanceTimersByTime(4 * 60 * 60 * 1000);
    expect(onCheck).toHaveBeenCalledTimes(2);

    clock += 4 * 60 * 60 * 1000;
    vi.advanceTimersByTime(4 * 60 * 60 * 1000);
    expect(onCheck).toHaveBeenCalledTimes(3);

    scheduler.stop();
    vi.advanceTimersByTime(12 * 60 * 60 * 1000);
    expect(onCheck).toHaveBeenCalledTimes(3);
  });

  it("pushes the next periodic check out after a manual check", () => {
    let clock = 10_000;
    const onCheck = vi.fn();
    const scheduler = new UpdateCheckScheduler({
      onCheck,
      startupDelayMs: 1_000,
      intervalMs: 60_000,
      now: () => clock,
    });

    scheduler.start();
    clock += 1_000;
    vi.advanceTimersByTime(1_000);
    expect(onCheck).toHaveBeenCalledTimes(1);

    // Halfway through the interval, user clicks "Check for Updates…".
    clock += 30_000;
    vi.advanceTimersByTime(30_000);
    scheduler.markChecked();

    // Original deadline at +30s should no longer fire.
    clock += 30_000;
    vi.advanceTimersByTime(30_000);
    expect(onCheck).toHaveBeenCalledTimes(1);

    // Full 60s after the manual check fires cleanly.
    clock += 30_000;
    vi.advanceTimersByTime(30_000);
    expect(onCheck).toHaveBeenCalledTimes(2);
  });

  it("runs a debounced check after system sleep when the wall-clock interval has elapsed", () => {
    let clock = 100_000;
    const onCheck = vi.fn();
    const scheduler = new UpdateCheckScheduler({
      onCheck,
      startupDelayMs: 1_000,
      intervalMs: 4 * 60 * 60 * 1000,
      resumeDebounceMs: RESUME_UPDATE_DEBOUNCE_MS,
      now: () => clock,
    });

    scheduler.start();
    clock += 1_000;
    vi.advanceTimersByTime(1_000);
    expect(onCheck).toHaveBeenCalledTimes(1);

    // Laptop sleeps overnight: wall clock jumps 8h while JS timers stayed paused.
    clock += 8 * 60 * 60 * 1000;
    scheduler.onSystemResume();
    // Repeated resume notifications collapse into a single debounced check.
    scheduler.onSystemResume();

    vi.advanceTimersByTime(RESUME_UPDATE_DEBOUNCE_MS - 1);
    expect(onCheck).toHaveBeenCalledTimes(1);

    clock += RESUME_UPDATE_DEBOUNCE_MS;
    vi.advanceTimersByTime(1);
    expect(onCheck).toHaveBeenCalledTimes(2);

    // Normal periodic cadence continues after the wake check.
    clock += 4 * 60 * 60 * 1000;
    vi.advanceTimersByTime(4 * 60 * 60 * 1000);
    expect(onCheck).toHaveBeenCalledTimes(3);
  });

  it("shortens the remaining periodic delay after a partial sleep", () => {
    let clock = 500_000;
    const onCheck = vi.fn();
    const scheduler = new UpdateCheckScheduler({
      onCheck,
      startupDelayMs: 1_000,
      intervalMs: 4 * 60 * 60 * 1000,
      now: () => clock,
    });

    scheduler.start();
    clock += 1_000;
    vi.advanceTimersByTime(1_000);
    expect(onCheck).toHaveBeenCalledTimes(1);

    // Laptop sleeps 3.5 hours: wall clock advances without advancing timers.
    clock += 3.5 * 60 * 60 * 1000;
    scheduler.onSystemResume();

    // Only 30 minutes remain until the 4h wall-clock interval completes.
    clock += 29 * 60 * 1000;
    vi.advanceTimersByTime(29 * 60 * 1000);
    expect(onCheck).toHaveBeenCalledTimes(1);

    clock += 60 * 1000;
    vi.advanceTimersByTime(60 * 1000);
    expect(onCheck).toHaveBeenCalledTimes(2);
  });

  it("ignores resume events while stopped or before startup check runs", () => {
    let clock = 10_000;
    const onCheck = vi.fn();
    const scheduler = new UpdateCheckScheduler({
      onCheck,
      startupDelayMs: 8_000,
      intervalMs: 60_000,
      resumeDebounceMs: 1_000,
      now: () => clock,
    });

    scheduler.onSystemResume();
    vi.advanceTimersByTime(5_000);
    expect(onCheck).not.toHaveBeenCalled();

    scheduler.start();
    clock += 120_000;
    scheduler.onSystemResume();
    vi.advanceTimersByTime(2_000);
    expect(onCheck).not.toHaveBeenCalled();

    vi.advanceTimersByTime(6_000);
    expect(onCheck).toHaveBeenCalledTimes(1);

    scheduler.stop();
    clock += 120_000;
    scheduler.onSystemResume();
    vi.advanceTimersByTime(10_000);
    expect(onCheck).toHaveBeenCalledTimes(1);
  });

  it("restarts cleanly when start() is called again after a config switch", () => {
    const onCheck = vi.fn();
    const scheduler = new UpdateCheckScheduler({
      onCheck,
      startupDelayMs: 5_000,
      intervalMs: 60_000,
    });

    scheduler.start();
    vi.advanceTimersByTime(4_000);
    scheduler.start();
    vi.advanceTimersByTime(4_000);
    expect(onCheck).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1_000);
    expect(onCheck).toHaveBeenCalledTimes(1);
  });
});
