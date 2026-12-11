import type { ShellConfig } from "../shared/types";
import type { StarFetch } from "./star-supervisor";

export function isManagedStarRestartConfigCompatible(
  current: ShellConfig | null | undefined,
  pending: ShellConfig,
): boolean {
  if (!current || current.star?.enabled !== true) return false;
  if ((current.star.mode ?? "local") !== "local") return false;
  return (
    current.serverUrl === pending.serverUrl &&
    (current.star.instanceDir ?? "") === (pending.star?.instanceDir ?? "") &&
    (current.star.runtimeManifestPath ?? "") === (pending.star?.runtimeManifestPath ?? "")
  );
}

export type StarActivityProbeResult =
  | { state: "idle" }
  | { state: "busy"; reason: "ai-proxy" | "voice" | "active-session"; detail?: string }
  | { state: "unknown"; reason: string };

type DeferredProbe = Exclude<StarActivityProbeResult, { state: "idle" }>;

export interface ProbeStarActivityOptions {
  workbenchPort: number | null;
  aiProxyInFlightCount?: number;
  voiceSessionActive?: boolean;
  fetchImpl?: StarFetch;
  timeoutMs?: number;
  pageLimit?: number;
  maxPages?: number;
  signal?: AbortSignal;
}

async function probeSessions({
  origin,
  fetchImpl,
  pageLimit,
  maxPages,
  signal,
}: {
  origin: string;
  fetchImpl: StarFetch;
  pageLimit: number;
  maxPages: number;
  signal: AbortSignal;
}): Promise<StarActivityProbeResult> {
  let offset = 0;
  let path = "/api/native/sessions";
  const init = { headers: { Accept: "application/json" }, redirect: "error", signal } as const;
  for (let page = 0; page < maxPages; page += 1) {
    signal.throwIfAborted();
    const query = `?offset=${offset}&limit=${pageLimit}`;
    let response = await fetchImpl(`${origin}${path}${query}`, init);
    signal.throwIfAborted();
    if (page === 0 && response.status === 404) {
      path = "/api/star/sessions";
      response = await fetchImpl(`${origin}${path}${query}`, init);
      signal.throwIfAborted();
      if (response.status === 404) return { state: "idle" };
    }
    if (response.status < 200 || response.status >= 300) {
      return { state: "unknown", reason: `session-http-${response.status}` };
    }

    const body = await response.json?.();
    signal.throwIfAborted();
    if (!body || typeof body !== "object" || !("sessions" in body) || !Array.isArray(body.sessions)) {
      return { state: "unknown", reason: "invalid-session-response" };
    }
    const sessions: unknown[] = body.sessions;
    for (const row of sessions) {
      if (!row || typeof row !== "object") continue;
      const status = "status" in row && typeof row.status === "string" ? row.status.trim().toLowerCase() : "";
      if (("hasActiveRun" in row && row.hasActiveRun === true) || status === "running" || status === "queued") {
        const key = "key" in row && typeof row.key === "string" ? row.key : "";
        return { state: "busy", reason: "active-session", ...(key ? { detail: key } : {}) };
      }
    }

    if (!("hasMore" in body) || body.hasMore !== true) return { state: "idle" };
    const nextOffset = "nextOffset" in body ? body.nextOffset : undefined;
    if (typeof nextOffset === "number" && Number.isSafeInteger(nextOffset) && nextOffset > offset) {
      offset = nextOffset;
    } else if (sessions.length > 0 && Number.isSafeInteger(offset + sessions.length)) {
      offset += sessions.length;
    } else {
      return { state: "unknown", reason: "invalid-session-pagination" };
    }
  }
  return { state: "unknown", reason: "session-pagination-truncated" };
}

export async function probeStarActivity({
  workbenchPort,
  aiProxyInFlightCount = 0,
  voiceSessionActive = false,
  fetchImpl = fetch,
  timeoutMs = 3_000,
  pageLimit = 100,
  maxPages = 10,
  signal: lifecycleSignal,
}: ProbeStarActivityOptions): Promise<StarActivityProbeResult> {
  if (aiProxyInFlightCount > 0) return { state: "busy", reason: "ai-proxy" };
  if (voiceSessionActive) return { state: "busy", reason: "voice" };
  if (workbenchPort === null || !Number.isInteger(workbenchPort) || workbenchPort < 1 || workbenchPort > 65_535) {
    return { state: "idle" };
  }

  const controller = new AbortController();
  const signal = lifecycleSignal ? AbortSignal.any([controller.signal, lifecycleSignal]) : controller.signal;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  let onAbort: (() => void) | undefined;
  try {
    signal.throwIfAborted();
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    return await Promise.race([
      aborted,
      probeSessions({
        origin: `http://127.0.0.1:${workbenchPort}`,
        fetchImpl,
        pageLimit: Math.max(1, Math.min(100, Math.trunc(pageLimit) || 100)),
        maxPages: Math.max(1, Math.trunc(maxPages) || 10),
        signal,
      }),
    ]);
  } catch {
    if (lifecycleSignal?.aborted) return { state: "unknown", reason: "session-probe-aborted" };
    if (controller.signal.aborted) return { state: "unknown", reason: "session-probe-timeout" };
    return { state: "unknown", reason: "session-probe-failed" };
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

type PollTimer = number | { unref?(): unknown };

interface DeferredStarRestartOptions<T> {
  probeActivity: (signal: AbortSignal) => Promise<StarActivityProbeResult>;
  canApply: (pending: T) => boolean;
  isBlocked?: (pending: T) => boolean;
  applyRestart: (pending: T) => Promise<void>;
  onDeferred?: (pending: T, probe: DeferredProbe) => void;
  onCancelled?: (pending: T) => void;
  pollIntervalMs?: number;
  requiredConsecutiveIdleChecks?: number;
  setTimeoutImpl?: (callback: () => void, delay: number) => PollTimer;
  clearTimeoutImpl?: (timer: PollTimer) => void;
}

type RestartSchedule<T> = {
  pending: T;
  generation: number;
  controller: AbortController;
  consecutiveIdleChecks: number;
  timer?: PollTimer;
};

const BLOCKED: DeferredProbe = { state: "unknown", reason: "blocked" };

export class DeferredStarRestartController<T> {
  private generation = 0;
  private current: RestartSchedule<T> | null = null;

  constructor(private readonly options: DeferredStarRestartOptions<T>) {}

  hasPending(): boolean {
    return this.current !== null;
  }

  getPending(): T | null {
    return this.current ? this.current.pending : null;
  }

  async schedule(pending: T): Promise<"applied" | "deferred" | "cancelled"> {
    this.cancel();
    if (!this.options.canApply(pending)) return "cancelled";
    const schedule: RestartSchedule<T> = {
      pending,
      generation: this.generation,
      controller: new AbortController(),
      consecutiveIdleChecks: 0,
    };
    this.current = schedule;

    const probe = this.options.isBlocked?.(pending) ? BLOCKED : await this.probe(schedule);
    if (!this.canContinue(schedule)) return "cancelled";
    if (probe.state === "idle" && !this.options.isBlocked?.(pending)) {
      await this.apply(schedule);
      return "applied";
    }

    this.options.onDeferred?.(pending, probe.state === "idle" ? BLOCKED : probe);
    if (schedule.generation !== this.generation) return "cancelled";
    this.schedulePoll(schedule);
    return "deferred";
  }

  cancel(): void {
    this.generation += 1;
    const schedule = this.current;
    this.current = null;
    if (!schedule) return;
    if (schedule.timer !== undefined) {
      if (this.options.clearTimeoutImpl) this.options.clearTimeoutImpl(schedule.timer);
      else clearTimeout(schedule.timer as ReturnType<typeof setTimeout> | number);
    }
    schedule.controller.abort();
    this.options.onCancelled?.(schedule.pending);
  }

  dispose(): void {
    this.cancel();
  }

  private canContinue(schedule: RestartSchedule<T>): boolean {
    if (schedule.generation !== this.generation) return false;
    if (this.options.canApply(schedule.pending)) return true;
    this.cancel();
    return false;
  }

  private async probe(schedule: RestartSchedule<T>): Promise<StarActivityProbeResult> {
    try {
      return await this.options.probeActivity(schedule.controller.signal);
    } catch {
      return { state: "unknown", reason: "activity-probe-failed" };
    }
  }

  private schedulePoll(schedule: RestartSchedule<T>): void {
    if (schedule.generation !== this.generation) return;
    const setTimer = this.options.setTimeoutImpl ?? setTimeout;
    const timer = setTimer(() => {
      if (schedule.timer !== timer) return;
      schedule.timer = undefined;
      void this.poll(schedule);
    }, this.options.pollIntervalMs ?? 10_000);
    schedule.timer = timer;
    if (typeof timer !== "number") timer.unref?.();
  }

  private async poll(schedule: RestartSchedule<T>): Promise<void> {
    if (!this.canContinue(schedule)) return;
    const { pending } = schedule;
    const probe = this.options.isBlocked?.(pending) ? BLOCKED : await this.probe(schedule);
    if (!this.canContinue(schedule)) return;

    // The next timer is armed only after this probe finishes.
    if (probe.state === "idle" && !this.options.isBlocked?.(pending)) {
      schedule.consecutiveIdleChecks += 1;
      if (schedule.consecutiveIdleChecks >= (this.options.requiredConsecutiveIdleChecks ?? 2)) {
        try {
          await this.apply(schedule);
        } catch (error) {
          console.warn("[desktop-shell] Deferred Star runtime restart failed:", error);
        }
        return;
      }
    } else {
      schedule.consecutiveIdleChecks = 0;
    }
    this.schedulePoll(schedule);
  }

  private async apply(schedule: RestartSchedule<T>): Promise<void> {
    this.current = null;
    await this.options.applyRestart(schedule.pending);
  }
}
