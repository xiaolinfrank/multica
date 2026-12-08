import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  initializeStarMemory,
  resolveStarMemoryCliBinary,
  runStdioMcpHandshake,
  StarMemoryMonitor,
  type StarMemoryExecFile,
  type StarMemoryMonitorOptions,
} from "./star-memory-monitor";
import * as seeder from "./star-memory-seeder";

type SpawnMcp = NonNullable<StarMemoryMonitorOptions["spawnImpl"]>;
const checkedAt = new Date("2026-01-01T00:00:00Z");
const healthyReport = { ok: true, status: "healthy", profileCount: 2, conceptCount: 3, repaired: false, issues: null };
const degradedReport = { ...healthyReport, ok: false, status: "degraded", issues: ["Index is stale."] };
const toolNames = ["list_profiles", "create_profile", "delete_profile", "open_profile", "search", "read", "write", "append_log"];

function fakeExecutable(file: string) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "fake CLI", { mode: 0o700 });
}

function mockCli(...reports: Array<typeof healthyReport | typeof degradedReport>) {
  return vi.fn<StarMemoryExecFile>((_file, args, _options, callback) => {
    const output = args[1] === "health" ? reports.shift() ?? healthyReport : { ok: true };
    callback(null, JSON.stringify(output));
  });
}

function mockMcp(results: Record<number, object> = {}, { stall = false } = {}) {
  const requests: { id?: number; method: string; params?: object }[] = [];
  const kill = vi.fn();
  const spawnImpl = vi.fn<SpawnMcp>(() => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const child = Object.assign(new EventEmitter(), { stdin, stdout, kill });
    const defaultResults: Record<number, object> = {
      1: { serverInfo: { name: "star-memory" } },
      2: { tools: toolNames.map((name) => ({ name: `memory_${name}` })) },
      3: { content: [{ type: "text", text: "[]" }] },
    };
    if (!stall) {
      const lines = createInterface({ input: stdin });
      lines.on("line", (line) => {
        const request = JSON.parse(line);
        requests.push(request);
        if (request.id === undefined) return;
        queueMicrotask(() => {
          const result = results[request.id] ?? defaultResults[request.id];
          const response = JSON.stringify({ jsonrpc: "2.0", id: request.id, result });
          stdout.write(response.slice(0, 12));
          stdout.write(`${response.slice(12)}\r\n`);
        });
      });
      lines.on("close", () => queueMicrotask(() => {
        stdout.end();
        child.emit("close", 0);
      }));
    }
    return child as unknown as ReturnType<SpawnMcp>;
  });
  return { requests, spawnImpl, kill };
}

let workspace: string;
let starDataDir: string;
let homeDir: string;
let rootDir: string;
let binary: string;

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "star-memory-monitor-"));
  homeDir = join(workspace, "home");
  starDataDir = join(workspace, "star");
  rootDir = join(starDataDir, "shared-memory");
  binary = join(workspace, "bundled", "multica");
  fakeExecutable(binary);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  rmSync(workspace, { recursive: true, force: true });
});

function createMonitor(overrides: Partial<StarMemoryMonitorOptions> = {}) {
  return new StarMemoryMonitor({
    starDataDir,
    homeDir,
    env: {},
    starEnabled: true,
    bundledCliPath: binary,
    execFileImpl: mockCli(),
    spawnImpl: mockMcp().spawnImpl,
    now: () => checkedAt,
    ...overrides,
  });
}

describe("Star Memory CLI and MCP", () => {
  it("prefers the installed CLI, falls back to the bundled binary and honors LOCALAPPDATA", () => {
    const options = { homeDir, bundledCliPath: binary };
    const installed = join(homeDir, ".local", "bin", "multica");
    expect(resolveStarMemoryCliBinary({ ...options, platform: "darwin" })).toBe(binary);
    fakeExecutable(installed);
    expect(resolveStarMemoryCliBinary({ ...options, platform: "darwin" })).toBe(installed);
    if (process.platform !== "win32") {
      chmodSync(installed, 0o600);
      expect(resolveStarMemoryCliBinary({ ...options, platform: "darwin" })).toBe(binary);
    }

    const localAppData = join(workspace, "LocalAppData");
    const installedWindows = join(localAppData, "BayClaw", "bin", "multica.exe");
    fakeExecutable(installedWindows);
    expect(resolveStarMemoryCliBinary({
      ...options,
      platform: "win32",
      env: { LOCALAPPDATA: localAppData },
    })).toBe(installedWindows);
  });

  it("runs the idempotent init command and propagates a CLI failure", async () => {
    const execFileImpl = mockCli();
    await initializeStarMemory(binary, rootDir, execFileImpl);
    expect(execFileImpl.mock.calls[0]?.slice(0, 3)).toEqual([
      binary, ["memory", "init", "--root", rootDir], { windowsHide: true, timeout: 10_000, encoding: "utf8" },
    ]);
    execFileImpl.mockImplementationOnce((_file, _args, _options, callback) => callback(new Error("Init failed."), ""));
    await expect(initializeStarMemory(binary, rootDir, execFileImpl)).rejects.toThrow("Init failed.");
  });

  it.each([
    [1, { serverInfo: { name: "other" } }, "server name"],
    [2, { tools: [{ name: "memory_list_profiles" }] }, "tool list"],
    [3, { isError: true }, "profile listing failed"],
  ] as const)("rejects an invalid MCP response for request %i", async (id, result, message) => {
    const { spawnImpl, kill } = mockMcp({ [id]: result });
    await expect(runStdioMcpHandshake(binary, rootDir, spawnImpl)).rejects.toThrow(message);
    expect(kill).toHaveBeenCalledOnce();
  });

  it("kills an unresponsive MCP child after six seconds", async () => {
    vi.useFakeTimers();
    const { spawnImpl, kill } = mockMcp({}, { stall: true });
    const result = expect(runStdioMcpHandshake(binary, rootDir, spawnImpl)).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(6_000);
    await result;
    expect(kill).toHaveBeenCalledWith("SIGKILL");
  });
});

describe("StarMemoryMonitor", () => {
  it("reports healthy only after the CLI health check and the complete MCP exchange", async () => {
    const onChanged = vi.fn();
    const execFileImpl = mockCli();
    const { spawnImpl, requests } = mockMcp();
    const monitor = createMonitor({ execFileImpl, spawnImpl, onChanged, getPromptAnswered: () => true });

    const snapshot = await monitor.probeNow();
    expect(snapshot).toMatchObject({
      healthStatus: "healthy", cliBinary: binary, rootDir, profileCount: 2, conceptCount: 3,
      lastCheckedAt: checkedAt.toISOString(), lastRepairedAt: null, consecutiveFailures: 0, promptAnswered: true,
    });
    expect(onChanged).toHaveBeenCalledExactlyOnceWith(snapshot);
    expect(monitor.getSnapshot()).toEqual(snapshot);
    expect(execFileImpl.mock.calls[0]?.slice(0, 3)).toEqual([
      binary, ["memory", "health", "--root", rootDir, "--json"],
      { windowsHide: true, timeout: 8_000, encoding: "utf8" },
    ]);
    expect(spawnImpl).toHaveBeenCalledExactlyOnceWith(
      binary, ["memory", "mcp", "--root", rootDir, "--source", "health-probe"],
      { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] },
    );
    expect(requests).toEqual([
      {
        jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "bayclaw-health-probe", version: "1.0.0" } },
      },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "memory_list_profiles", arguments: {} } },
    ]);
  });

  it("runs repair for a degraded index and preserves the repair timestamp across later healthy checks", async () => {
    const execFileImpl = mockCli(degradedReport, { ...healthyReport, status: "repaired", repaired: true });
    const monitor = createMonitor({ execFileImpl });

    await expect(monitor.probeNow()).resolves.toMatchObject({ healthStatus: "repaired", lastRepairedAt: checkedAt.toISOString() });
    expect(execFileImpl.mock.calls[1]?.slice(1, 3)).toEqual([
      ["memory", "health", "--root", rootDir, "--repair", "--json"],
      { windowsHide: true, timeout: 10_000, encoding: "utf8" },
    ]);
    await expect(monitor.probeNow()).resolves.toMatchObject({ healthStatus: "healthy", lastRepairedAt: checkedAt.toISOString() });
  });

  it("honors autoRepair false and surfaces a later MCP failure despite healthy CLI output", async () => {
    const execFileImpl = mockCli(degradedReport);
    const { spawnImpl } = mockMcp({ 3: { isError: true } });
    const monitor = createMonitor({ execFileImpl, spawnImpl });

    await expect(monitor.probeNow({ autoRepair: false })).resolves.toMatchObject({
      healthStatus: "error", healthMessage: expect.stringContaining("Star Memory MCP profile listing failed."), consecutiveFailures: 1,
    });
    expect(execFileImpl).toHaveBeenCalledOnce();
    expect(spawnImpl).toHaveBeenCalledOnce();
  });

  it("rejects malformed CLI health output even when the MCP exchange succeeds", async () => {
    const execFileImpl = vi.fn<StarMemoryExecFile>((_file, _args, _options, callback) => {
      callback(null, JSON.stringify({ ...healthyReport, profileCount: "2" }));
    });
    const { spawnImpl } = mockMcp();
    const monitor = createMonitor({ execFileImpl, spawnImpl });

    await expect(monitor.probeNow()).resolves.toMatchObject({
      healthStatus: "error", healthMessage: expect.stringContaining("Invalid Star Memory health report."),
    });
    expect(spawnImpl).toHaveBeenCalledOnce();
  });

  it("alerts once on the second consecutive failure and rearms after a healthy check", async () => {
    const onHealthAlert = vi.fn();
    const monitor = createMonitor({
      execFileImpl: mockCli(degradedReport, degradedReport, degradedReport, healthyReport, degradedReport, degradedReport),
      onHealthAlert,
    });
    const check = () => monitor.probeNow({ autoRepair: false });

    await expect(check()).resolves.toMatchObject({ healthStatus: "degraded", consecutiveFailures: 1 });
    expect(onHealthAlert).not.toHaveBeenCalled();
    const secondFailure = await check();
    expect(secondFailure.consecutiveFailures).toBe(2);
    await expect(check()).resolves.toMatchObject({ healthStatus: "degraded", consecutiveFailures: 3 });
    expect(onHealthAlert).toHaveBeenCalledExactlyOnceWith(secondFailure);
    await expect(check()).resolves.toMatchObject({ healthStatus: "healthy", consecutiveFailures: 0 });
    await check();
    await check();
    expect(onHealthAlert).toHaveBeenCalledTimes(2);
  });

  it("starts a single periodic check and clears its timer on disposal", async () => {
    vi.useFakeTimers();
    const onChanged = vi.fn();
    const monitor = createMonitor({ bundledCliPath: null, onChanged });
    monitor.start(500);
    monitor.start(500);
    await vi.advanceTimersByTimeAsync(0);
    expect(onChanged).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ healthStatus: "unavailable" }));
    await vi.advanceTimersByTimeAsync(500);
    expect(onChanged).toHaveBeenCalledTimes(2);
    monitor.dispose();
    await vi.advanceTimersByTimeAsync(500);
    expect(onChanged).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("publishes a per-agent install error from the seeder", async () => {
    mkdirSync(join(homeDir, ".cursor"), { recursive: true });
    const onChanged = vi.fn();
    const monitor = createMonitor({ onChanged });
    const agents = monitor.getSnapshot().agents.map((agent) => ({
      ...agent, state: "error" as const, detail: "Install failed.",
    }));
    vi.spyOn(seeder, "installStarMemoryForAgents").mockReturnValueOnce(agents);

    const snapshot = await monitor.installAgents(["cursor"]);
    expect(snapshot.agents).toEqual([expect.objectContaining({ id: "cursor", state: "error", detail: "Install failed." })]);
    expect(snapshot.eligibleAgentIds).toEqual([]);
    expect(onChanged).toHaveBeenCalledExactlyOnceWith(snapshot);
  });

  it("rebuilds, installs, and uninstalls through the monitor and publishes each resulting snapshot", async () => {
    mkdirSync(join(homeDir, ".cursor"), { recursive: true });
    const onChanged = vi.fn();
    const execFileImpl = mockCli();
    const monitor = createMonitor({ execFileImpl, onChanged });
    expect(monitor.getSnapshot().eligibleAgentIds).toEqual(["cursor"]);

    const rebuilt = await monitor.rebuildIndex();
    const installed = await monitor.installAgents(["cursor"]);
    expect(installed.agents).toEqual([expect.objectContaining({ id: "cursor", state: "installed" })]);
    expect(installed.eligibleAgentIds).toEqual([]);
    const uninstalled = await monitor.uninstallAgents(["cursor"]);
    expect(uninstalled.agents).toEqual([expect.objectContaining({ id: "cursor", state: "not_installed" })]);
    expect(uninstalled.eligibleAgentIds).toEqual(["cursor"]);
    expect(execFileImpl.mock.calls.map(([, args]) => args)).toEqual([
      ["memory", "rebuild-index", "--root", rootDir, "--json"],
      ["memory", "health", "--root", rootDir, "--json"],
      ["memory", "init", "--root", rootDir],
    ]);
    expect(onChanged.mock.calls).toEqual([[rebuilt], [installed], [uninstalled]]);
  });
});
