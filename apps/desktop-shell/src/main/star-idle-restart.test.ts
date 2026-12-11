// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ShellConfig } from "../shared/types";
import {
  DeferredStarRestartController,
  isManagedStarRestartConfigCompatible,
  probeStarActivity,
  type StarActivityProbeResult,
} from "./star-idle-restart";
import type { StarFetch } from "./star-supervisor";

const origin = "http://127.0.0.1:4317";
const idle = { state: "idle" } as const;
const busy = { state: "busy", reason: "active-session", detail: "agent:main" } as const;
const unknown = { state: "unknown", reason: "unavailable" } as const;
const blocked = { state: "unknown", reason: "blocked" } as const;

function json(body: unknown) {
  return { status: 200, json: async () => body };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("probeStarActivity", () => {
  it.each([
    [{ aiProxyInFlightCount: 2, voiceSessionActive: true }, "ai-proxy"],
    [{ aiProxyInFlightCount: 0, voiceSessionActive: true }, "voice"],
  ] as const)("prioritizes in-process activity %j", async (activity, reason) => {
    const fetchImpl = vi.fn<StarFetch>();
    await expect(probeStarActivity({ workbenchPort: 4317, fetchImpl, ...activity }))
      .resolves.toEqual({ state: "busy", reason });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([null, 0, -1, 65536, 1.5, NaN])("skips HTTP checks for port %s", async (workbenchPort) => {
    const fetchImpl = vi.fn<StarFetch>();
    await expect(probeStarActivity({ workbenchPort, fetchImpl })).resolves.toEqual(idle);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("returns idle for inactive sessions and caps the request limit", async () => {
    const fetchImpl = vi.fn<StarFetch>().mockResolvedValue(json({
      sessions: [{ status: "done" }, { status: "failed", hasActiveRun: false }, {}, null],
    }));
    await expect(probeStarActivity({ workbenchPort: 4317, pageLimit: 500, fetchImpl })).resolves.toEqual(idle);
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(`${origin}/api/native/sessions?offset=0&limit=100`, {
      headers: { Accept: "application/json" }, redirect: "error", signal: expect.any(AbortSignal),
    });
  });

  it.each([{ status: "running" }, { status: "  QuEuEd " }, { status: "done", hasActiveRun: true }])(
    "detects session activity %j",
    async (row) => {
      const fetchImpl = vi.fn<StarFetch>().mockResolvedValue(json({
        sessions: [{ ...row, key: "agent:main" }], hasMore: true,
      }));
      await expect(probeStarActivity({ workbenchPort: 4317, fetchImpl })).resolves.toEqual(busy);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    },
  );

  it.each([[4, 4], [undefined, 2], [0, 2], [1.5, 2], ["4", 2]])(
    "finds activity on page two using nextOffset %s",
    async (nextOffset, expectedOffset) => {
      const fetchImpl = vi.fn<StarFetch>()
        .mockResolvedValueOnce(json({ sessions: [{}, {}], hasMore: true, nextOffset }))
        .mockResolvedValueOnce(json({ sessions: [{ status: "queued" }] }));
      await expect(probeStarActivity({ workbenchPort: 4317, pageLimit: 2, fetchImpl }))
        .resolves.toEqual({ state: "busy", reason: "active-session" });
      expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
        `${origin}/api/native/sessions?offset=0&limit=2`,
        `${origin}/api/native/sessions?offset=${expectedOffset}&limit=2`,
      ]);
    },
  );

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])("rejects invalid nextOffset %s on an empty page", async (nextOffset) => {
    const fetchImpl = vi.fn<StarFetch>().mockResolvedValue(json({ sessions: [], hasMore: true, nextOffset }));
    await expect(probeStarActivity({ workbenchPort: 4317, fetchImpl })).resolves.toEqual({
      state: "unknown", reason: "invalid-session-pagination",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([[2, 2], [undefined, 10]])("fails closed at the page cap %s", async (maxPages, calls) => {
    const fetchImpl = vi.fn<StarFetch>().mockResolvedValue(json({ sessions: [{}], hasMore: true }));
    await expect(probeStarActivity({ workbenchPort: 4317, fetchImpl, ...(maxPages === undefined ? {} : { maxPages }) }))
      .resolves.toEqual({ state: "unknown", reason: "session-pagination-truncated" });
    expect(fetchImpl).toHaveBeenCalledTimes(calls);
  });

  it("paginates on the fallback endpoint after a first-page native 404", async () => {
    const fetchImpl = vi.fn<StarFetch>()
      .mockResolvedValueOnce({ status: 404 })
      .mockResolvedValueOnce(json({ sessions: [], hasMore: true, nextOffset: 100 }))
      .mockResolvedValueOnce(json({ sessions: [{ hasActiveRun: true, key: "agent:main" }] }));
    await expect(probeStarActivity({ workbenchPort: 4317, fetchImpl })).resolves.toEqual(busy);
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      `${origin}/api/native/sessions?offset=0&limit=100`,
      `${origin}/api/star/sessions?offset=0&limit=100`,
      `${origin}/api/star/sessions?offset=100&limit=100`,
    ]);
  });

  it("returns idle when both endpoints are unsupported", async () => {
    const fetchImpl = vi.fn<StarFetch>().mockResolvedValue({ status: 404 });
    await expect(probeStarActivity({ workbenchPort: 4317, fetchImpl })).resolves.toEqual(idle);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("fails closed on a later native 404 without falling back", async () => {
    const fetchImpl = vi.fn<StarFetch>()
      .mockResolvedValueOnce(json({ sessions: [{}], hasMore: true }))
      .mockResolvedValueOnce({ status: 404 });
    await expect(probeStarActivity({ workbenchPort: 4317, fetchImpl })).resolves.toEqual({
      state: "unknown", reason: "session-http-404",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each([302, 500, 503])("fails closed on HTTP %s", async (status) => {
    const fetchImpl = vi.fn<StarFetch>().mockResolvedValue({ status });
    await expect(probeStarActivity({ workbenchPort: 4317, fetchImpl })).resolves.toEqual({
      state: "unknown", reason: `session-http-${status}`,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([{}, null, { sessions: {} }])("fails closed on an invalid body %j", async (body) => {
    const fetchImpl = vi.fn<StarFetch>().mockResolvedValue(json(body));
    await expect(probeStarActivity({ workbenchPort: 4317, fetchImpl })).resolves.toEqual({
      state: "unknown", reason: "invalid-session-response",
    });
  });

  it.each(["network error", "malformed JSON"])("fails closed on %s", async (failure) => {
    const fetchImpl = vi.fn<StarFetch>();
    if (failure === "network error") fetchImpl.mockRejectedValue(new Error("offline"));
    else fetchImpl.mockResolvedValue(new Response("{"));
    await expect(probeStarActivity({ workbenchPort: 4317, fetchImpl })).resolves.toEqual({
      state: "unknown", reason: "session-probe-failed",
    });
  });

  it.each(["fetch", "response body"])("times out a stalled %s and aborts the request", async (stall) => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn<StarFetch>();
    if (stall === "fetch") fetchImpl.mockImplementation(() => new Promise(() => undefined));
    else fetchImpl.mockResolvedValue({ status: 200, json: () => new Promise(() => undefined) });
    const result = probeStarActivity({ workbenchPort: 4317, timeoutMs: 25, fetchImpl });
    const signal = fetchImpl.mock.calls[0]?.[1]?.signal;
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(25);
    await expect(result).resolves.toEqual({ state: "unknown", reason: "session-probe-timeout" });
    expect(signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("settles on external abort even when fetch does not honor the signal", async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn<StarFetch>().mockImplementation(() => new Promise(() => undefined));
    const result = probeStarActivity({ workbenchPort: 4317, fetchImpl, signal: controller.signal });
    controller.abort();
    await expect(result).resolves.toEqual({ state: "unknown", reason: "session-probe-aborted" });
    expect(fetchImpl.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });
});

function pendingProbe() {
  let resolve!: (result: StarActivityProbeResult) => void;
  const promise = new Promise<StarActivityProbeResult>((resolveProbe) => {
    resolve = resolveProbe;
  });
  return { promise, resolve };
}

function setupController(options: Partial<ConstructorParameters<typeof DeferredStarRestartController<string>>[0]> = {}) {
  const probeActivity = vi.fn<(signal: AbortSignal) => Promise<StarActivityProbeResult>>().mockResolvedValue(idle);
  const canApply = vi.fn(() => true);
  const isBlocked = vi.fn(() => false);
  const applyRestart = vi.fn<(pending: string) => Promise<void>>().mockResolvedValue(undefined);
  const onDeferred = vi.fn();
  const controller = new DeferredStarRestartController({
    probeActivity, canApply, isBlocked, applyRestart, onDeferred, ...options,
  });
  return { controller, probeActivity, canApply, isBlocked, applyRestart, onDeferred };
}

describe("DeferredStarRestartController", () => {
  beforeEach(() => vi.useFakeTimers());

  it("applies immediately on idle and clears pending before calling restart", async () => {
    const { controller, applyRestart, onDeferred } = setupController();
    applyRestart.mockImplementationOnce(async () => {
      expect(controller.hasPending()).toBe(false);
      expect(controller.getPending()).toBeNull();
      controller.cancel();
    });
    await expect(controller.schedule("v2")).resolves.toBe("applied");
    expect(applyRestart).toHaveBeenCalledExactlyOnceWith("v2");
    expect(onDeferred).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("deferred by activity, waits for two consecutive idle polls and reports once", async () => {
    const { controller, probeActivity, applyRestart, onDeferred } = setupController();
    probeActivity.mockResolvedValueOnce(busy).mockResolvedValueOnce(busy);
    await expect(controller.schedule("v2")).resolves.toBe("deferred");
    expect(controller.hasPending()).toBe(true);
    expect(controller.getPending()).toBe("v2");
    await vi.advanceTimersByTimeAsync(29_999);
    expect(applyRestart).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(probeActivity).toHaveBeenCalledTimes(4);
    expect(onDeferred).toHaveBeenCalledExactlyOnceWith("v2", busy);
    expect(applyRestart).toHaveBeenCalledExactlyOnceWith("v2");
    expect(controller.getPending()).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([busy, unknown])("resets the idle streak on $state", async (interruption) => {
    const { controller, probeActivity, applyRestart } = setupController({ pollIntervalMs: 10 });
    probeActivity.mockResolvedValueOnce(busy).mockResolvedValueOnce(idle).mockResolvedValueOnce(interruption);
    await controller.schedule("v2");
    await vi.advanceTimersByTimeAsync(30);
    expect(applyRestart).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10);
    expect(applyRestart).toHaveBeenCalledExactlyOnceWith("v2");
  });

  it("keeps waiting through repeated unknown results and rejected probes", async () => {
    const { controller, probeActivity, applyRestart, onDeferred } = setupController();
    probeActivity.mockResolvedValue(unknown).mockRejectedValueOnce(new Error("probe failed"));
    await expect(controller.schedule("v2")).resolves.toBe("deferred");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(controller.hasPending()).toBe(true);
    expect(probeActivity).toHaveBeenCalledTimes(7);
    expect(applyRestart).not.toHaveBeenCalled();
    expect(onDeferred).toHaveBeenCalledExactlyOnceWith("v2", { state: "unknown", reason: "activity-probe-failed" });
  });

  it("defers while blocked, skips probes, and restarts the idle count when blocked again", async () => {
    const { controller, isBlocked, probeActivity, applyRestart, onDeferred } = setupController();
    isBlocked.mockReturnValue(true);
    await expect(controller.schedule("v2")).resolves.toBe("deferred");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(probeActivity).not.toHaveBeenCalled();
    isBlocked.mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(probeActivity).toHaveBeenCalledTimes(1);
    isBlocked.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(probeActivity).toHaveBeenCalledTimes(1);
    expect(controller.hasPending()).toBe(true);
    isBlocked.mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(applyRestart).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(applyRestart).toHaveBeenCalledExactlyOnceWith("v2");
    expect(onDeferred).toHaveBeenCalledExactlyOnceWith("v2", blocked);
  });

  it.each(["initial probe", "poll probe"])("rechecks blocking after the %s", async (phase) => {
    const { controller, isBlocked, probeActivity, applyRestart, onDeferred } = setupController({ requiredConsecutiveIdleChecks: 1 });
    if (phase === "poll probe") probeActivity.mockResolvedValueOnce(busy);
    probeActivity.mockImplementationOnce(async () => {
      isBlocked.mockReturnValue(true);
      return idle;
    });
    await expect(controller.schedule("v2")).resolves.toBe("deferred");
    if (phase === "poll probe") await vi.advanceTimersByTimeAsync(10_000);
    expect(applyRestart).not.toHaveBeenCalled();
    expect(onDeferred).toHaveBeenCalledExactlyOnceWith("v2", phase === "initial probe" ? blocked : busy);
    isBlocked.mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(applyRestart).toHaveBeenCalledExactlyOnceWith("v2");
  });

  it("rejects an ineligible schedule before probing", async () => {
    const { controller, canApply, probeActivity, onDeferred } = setupController();
    canApply.mockReturnValue(false);
    await expect(controller.schedule("v2")).resolves.toBe("cancelled");
    expect(probeActivity).not.toHaveBeenCalled();
    expect(onDeferred).not.toHaveBeenCalled();
    expect(controller.hasPending()).toBe(false);
  });

  it.each(["initial probe", "poll probe", "between polls"])("cancels if eligibility changes during %s", async (phase) => {
    const { controller, canApply, probeActivity, applyRestart } = setupController();
    if (phase !== "initial probe") probeActivity.mockResolvedValueOnce(busy);
    if (phase !== "between polls") {
      probeActivity.mockImplementationOnce(async () => {
        canApply.mockReturnValue(false);
        return idle;
      });
    }
    const result = await controller.schedule("v2");
    if (phase === "between polls") canApply.mockReturnValue(false);
    expect(result).toBe(phase === "initial probe" ? "cancelled" : "deferred");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(controller.hasPending()).toBe(false);
    expect(applyRestart).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["cancel", "dispose"] as const)("%s aborts an in-flight initial probe and ignores a late result", async (method) => {
    const { controller, probeActivity, applyRestart, onDeferred } = setupController();
    const probe = pendingProbe();
    probeActivity.mockReturnValueOnce(probe.promise);
    const scheduled = controller.schedule("v2");
    expect(controller.getPending()).toBe("v2");
    controller[method]();
    expect(probeActivity.mock.calls[0][0].aborted).toBe(true);
    expect(controller.getPending()).toBeNull();
    probe.resolve(idle);
    await expect(scheduled).resolves.toBe("cancelled");
    expect(applyRestart).not.toHaveBeenCalled();
    expect(onDeferred).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["cancel", "dispose"] as const)("%s also clears a waiting timer", async (method) => {
    const { controller, probeActivity, applyRestart } = setupController();
    probeActivity.mockResolvedValueOnce(busy);
    await controller.schedule("v2");
    controller[method]();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(controller.hasPending()).toBe(false);
    expect(probeActivity).toHaveBeenCalledTimes(1);
    expect(applyRestart).not.toHaveBeenCalled();
  });

  it("supersedes a pending timer and applies only the replacement", async () => {
    const { controller, probeActivity, applyRestart } = setupController();
    probeActivity.mockResolvedValueOnce(busy);
    await controller.schedule("v2");
    await expect(controller.schedule("v3")).resolves.toBe("applied");
    expect(vi.getTimerCount()).toBe(0);
    expect(applyRestart).toHaveBeenCalledExactlyOnceWith("v3");
  });

  it.each(["initial probe", "poll probe"])("supersedes an active %s without letting it apply", async (phase) => {
    const { controller, probeActivity, applyRestart } = setupController({ requiredConsecutiveIdleChecks: 1 });
    const probe = pendingProbe();
    if (phase === "poll probe") probeActivity.mockResolvedValueOnce(busy);
    probeActivity.mockReturnValueOnce(probe.promise);
    const scheduled = controller.schedule("v2");
    if (phase === "poll probe") {
      await expect(scheduled).resolves.toBe("deferred");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(probeActivity).toHaveBeenCalledTimes(2);
    }
    const staleSignal = probeActivity.mock.lastCall?.[0];
    await expect(controller.schedule("v3")).resolves.toBe("applied");
    expect(staleSignal?.aborted).toBe(true);
    probe.resolve(idle);
    if (phase === "initial probe") await expect(scheduled).resolves.toBe("cancelled");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(applyRestart).toHaveBeenCalledExactlyOnceWith("v3");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("uses injectable timers and unreferences a scheduled poll", async () => {
    const timer = { unref: vi.fn() };
    const setTimeoutImpl = vi.fn(() => timer);
    const clearTimeoutImpl = vi.fn();
    const { controller, probeActivity } = setupController({ setTimeoutImpl, clearTimeoutImpl });
    probeActivity.mockResolvedValueOnce(busy);
    await controller.schedule("v2");
    expect(setTimeoutImpl).toHaveBeenCalledExactlyOnceWith(expect.any(Function), 10_000);
    expect(timer.unref).toHaveBeenCalledTimes(1);
    controller.cancel();
    expect(clearTimeoutImpl).toHaveBeenCalledExactlyOnceWith(timer);
  });

  it("returns cancelled without arming a timer when onDeferred cancels synchronously", async () => {
    const { controller, probeActivity, onDeferred } = setupController();
    probeActivity.mockResolvedValueOnce(busy);
    onDeferred.mockImplementationOnce(() => controller.cancel());
    await expect(controller.schedule("v2")).resolves.toBe("cancelled");
    expect(controller.hasPending()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("handles a deferred restart rejection without retrying or leaking it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { controller, probeActivity, applyRestart } = setupController();
    probeActivity.mockResolvedValueOnce(busy);
    const error = new Error("restart failed");
    applyRestart.mockRejectedValueOnce(error);
    await controller.schedule("v2");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(applyRestart).toHaveBeenCalledExactlyOnceWith("v2");
    expect(warn).toHaveBeenCalledWith(expect.any(String), error);
    expect(controller.hasPending()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("notifies onCancelled only when an active pending schedule is cancelled or superseded", async () => {
    const onCancelled = vi.fn();
    const { controller, probeActivity, applyRestart } = setupController({ onCancelled });

    controller.cancel();
    expect(onCancelled).not.toHaveBeenCalled();

    // Immediate apply clears current before applyRestart and must not trigger onCancelled.
    await expect(controller.schedule("v1")).resolves.toBe("applied");
    expect(applyRestart).toHaveBeenCalledExactlyOnceWith("v1");
    expect(onCancelled).not.toHaveBeenCalled();

    // Superseding a deferred schedule cancels the old one, then cancelling clears the replacement.
    probeActivity.mockResolvedValueOnce(busy).mockResolvedValueOnce(busy);
    await expect(controller.schedule("v2")).resolves.toBe("deferred");
    await expect(controller.schedule("v3")).resolves.toBe("deferred");
    expect(onCancelled).toHaveBeenCalledExactlyOnceWith("v2");
    controller.cancel();
    expect(onCancelled).toHaveBeenCalledTimes(2);
    expect(onCancelled).toHaveBeenLastCalledWith("v3");
  });
});

describe("isManagedStarRestartConfigCompatible", () => {
  const base: ShellConfig = {
    serverUrl: "https://bayclaw.example.test",
    allowSelfSignedCert: false,
    star: {
      enabled: true,
      mode: "local",
      defaultLanding: "star",
      floatingEnabled: true,
    },
  };

  it("stays compatible across non-structural config saves", () => {
    expect(isManagedStarRestartConfigCompatible({
      ...base,
      star: {
        ...base.star!,
        floatingEnabled: false,
        defaultLanding: "bayclaw",
        autoUpdate: false,
        capabilities: { llm: "managed", embedding: "managed", webSearch: "managed", imageGen: "managed" },
      },
    }, base)).toBe(true);
  });

  it("treats omitted mode as local", () => {
    const { mode: _mode, ...legacyStar } = base.star!;
    expect(isManagedStarRestartConfigCompatible(
      { ...base, star: legacyStar as ShellConfig["star"] },
      base,
    )).toBe(true);
  });

  it.each<ShellConfig | null | undefined>([
    null,
    undefined,
    { ...base, serverUrl: "https://other.example.test" },
    { ...base, star: undefined },
    { ...base, star: { ...base.star!, enabled: false } },
    { ...base, star: { ...base.star!, mode: "attached" } },
    { ...base, star: { ...base.star!, mode: "remote" } },
    { ...base, star: { ...base.star!, instanceDir: "/tmp/other-star" } },
    { ...base, star: { ...base.star!, runtimeManifestPath: "/custom/manifest.json" } },
  ])("rejects incompatible target config %j", (nextConfig) => {
    expect(isManagedStarRestartConfigCompatible(nextConfig, base)).toBe(false);
  });
});
