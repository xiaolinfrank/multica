/**
 * Coordinates silent background update checks for long-lived tray sessions:
 * a one-shot startup check, a wall-clock periodic cadence, and a debounced
 * catch-up after system sleep/resume so laptops left hidden in the tray pick
 * up new releases without requiring a restart.
 */

export const STARTUP_UPDATE_DELAY_MS = 8_000;
export const DEFAULT_PERIODIC_UPDATE_INTERVAL_MS = 4 * 60 * 60 * 1000;
export const MIN_PERIODIC_UPDATE_INTERVAL_MS = 60_000;
export const RESUME_UPDATE_DEBOUNCE_MS = 15_000;

/**
 * Parses an optional millisecond override from `BAYCLAW_UPDATE_CHECK_INTERVAL_MS`,
 * clamping to a one-minute floor so a misconfigured value cannot hammer the server.
 */
export function resolveUpdateCheckIntervalMs(rawValue: string | undefined): number {
  if (!rawValue) return DEFAULT_PERIODIC_UPDATE_INTERVAL_MS;
  const trimmed = rawValue.trim();
  if (!/^\d+$/.test(trimmed)) return DEFAULT_PERIODIC_UPDATE_INTERVAL_MS;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    return DEFAULT_PERIODIC_UPDATE_INTERVAL_MS;
  }
  return Math.max(MIN_PERIODIC_UPDATE_INTERVAL_MS, parsed);
}

export interface UpdateCheckSchedulerOptions {
  onCheck: () => void;
  startupDelayMs?: number;
  intervalMs?: number;
  resumeDebounceMs?: number;
  now?: () => number;
}

export class UpdateCheckScheduler {
  private readonly onCheck: () => void;
  private readonly startupDelayMs: number;
  private readonly intervalMs: number;
  private readonly resumeDebounceMs: number;
  private readonly now: () => number;

  private active = false;
  private lastCheckAt: number | null = null;
  private startupTimer: ReturnType<typeof setTimeout> | null = null;
  private periodicTimer: ReturnType<typeof setTimeout> | null = null;
  private resumeTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: UpdateCheckSchedulerOptions) {
    this.onCheck = options.onCheck;
    this.startupDelayMs = options.startupDelayMs ?? STARTUP_UPDATE_DELAY_MS;
    this.intervalMs = options.intervalMs ?? DEFAULT_PERIODIC_UPDATE_INTERVAL_MS;
    this.resumeDebounceMs = options.resumeDebounceMs ?? RESUME_UPDATE_DEBOUNCE_MS;
    this.now = options.now ?? (() => Date.now());
  }

  /** Arms the startup check; subsequent periodic checks follow automatically. */
  start(): void {
    this.clearTimers();
    this.active = true;
    this.startupTimer = setTimeout(() => {
      this.startupTimer = null;
      this.triggerCheck();
    }, this.startupDelayMs);
  }

  /**
   * Records that an update check (automatic or manual) just ran and pushes the
   * next periodic check a full interval ahead.
   */
  markChecked(): void {
    this.lastCheckAt = this.now();
    if (this.resumeTimer) {
      clearTimeout(this.resumeTimer);
      this.resumeTimer = null;
    }
    if (this.active && !this.startupTimer) {
      this.scheduleNext(this.intervalMs);
    }
  }

  /**
   * Reconciles wall-clock elapsed time after the OS wakes from sleep, since
   * Node timers pause while suspended.
   */
  onSystemResume(): void {
    if (!this.active || this.startupTimer) return;
    const elapsed =
      this.lastCheckAt === null ? this.intervalMs : Math.max(0, this.now() - this.lastCheckAt);
    const remaining = this.intervalMs - elapsed;

    if (remaining <= 0) {
      this.clearPeriodicTimer();
      if (this.resumeTimer) return;
      this.resumeTimer = setTimeout(() => {
        this.resumeTimer = null;
        this.triggerCheck();
      }, this.resumeDebounceMs);
      return;
    }

    if (!this.resumeTimer) {
      this.scheduleNext(remaining);
    }
  }

  /** Cancels every pending timer and disables resume catch-up. */
  stop(): void {
    this.active = false;
    this.clearTimers();
  }

  private triggerCheck(): void {
    if (!this.active) return;
    this.lastCheckAt = this.now();
    this.scheduleNext(this.intervalMs);
    this.onCheck();
  }

  private scheduleNext(delayMs: number): void {
    this.clearPeriodicTimer();
    this.periodicTimer = setTimeout(() => {
      this.periodicTimer = null;
      this.triggerCheck();
    }, Math.max(0, delayMs));
  }

  private clearPeriodicTimer(): void {
    if (!this.periodicTimer) return;
    clearTimeout(this.periodicTimer);
    this.periodicTimer = null;
  }

  private clearTimers(): void {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    this.clearPeriodicTimer();
    if (this.resumeTimer) {
      clearTimeout(this.resumeTimer);
      this.resumeTimer = null;
    }
  }
}
