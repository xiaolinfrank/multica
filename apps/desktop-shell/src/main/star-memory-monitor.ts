import { execFile, spawn, type ExecFileException } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { createInterface } from "node:readline";
import type { StarMemoryAgentId, StarMemorySnapshot } from "../shared/types";
import { resolveCliInstallPath } from "./agent-seeder";
import {
  inspectStarMemoryAgents,
  inspectStarMemoryInOpenClawConfig,
  installStarMemoryForAgents,
  resolveStarMemoryRoot,
  uninstallStarMemoryForAgents,
  type StarMemorySeederOptions,
} from "./star-memory-seeder";

type CliResolutionOptions = Partial<StarMemorySeederOptions> & { bundledCliPath?: string | null };

export type StarMemoryExecFile = (
  file: string,
  args: string[],
  options: { timeout: number; windowsHide: boolean; encoding: "utf8" },
  callback: (error: ExecFileException | null, stdout: string) => void,
) => void;

const spawnMcp = (
  file: string,
  args: string[],
  options: { windowsHide: boolean; stdio: ["pipe", "pipe", "ignore"] },
) => spawn(file, args, options);

export interface StarMemoryMonitorOptions extends StarMemorySeederOptions {
  bundledCliPath?: string | null;
  execFileImpl?: StarMemoryExecFile;
  spawnImpl?: typeof spawnMcp;
  now?: () => Date;
  setInterval?: typeof globalThis.setInterval;
  clearInterval?: typeof globalThis.clearInterval;
  getPromptAnswered?: () => boolean;
  onChanged?: (snapshot: StarMemorySnapshot) => void;
  onHealthAlert?: (snapshot: StarMemorySnapshot) => void;
}

export function resolveStarMemoryCliBinary(options: CliResolutionOptions = {}): string | null {
  const platform = options.platform ?? process.platform;
  const installedPath = resolveCliInstallPath({
    platform,
    homeDir: options.homeDir,
    localAppDataDir: (options.env ?? process.env).LOCALAPPDATA,
  });
  for (const candidate of [installedPath, options.cliBinary, options.bundledCliPath]) {
    if (!candidate) continue;
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, platform === "win32" ? constants.F_OK : constants.X_OK);
      return candidate;
    } catch {
      // Continue to the next candidate if this binary is missing or cannot run.
    }
  }
  return null;
}

function runMemoryCommand<T>(
  binary: string,
  args: string[],
  timeout: number,
  execute: StarMemoryExecFile,
  readReport: (stdout: string, error: ExecFileException | null) => T,
): Promise<T> {
  return new Promise((resolve, reject) => {
    execute(binary, ["memory", ...args], { timeout, windowsHide: true, encoding: "utf8" }, (error, stdout) => {
      try {
        resolve(readReport(stdout, error));
      } catch (failure) {
        reject(failure);
      }
    });
  });
}

function requireCommandSuccess(_stdout: string, error: ExecFileException | null): void {
  if (error) throw error;
}

export function initializeStarMemory(
  cliBinary: string,
  rootDir: string,
  execFileImpl: StarMemoryExecFile = execFile,
): Promise<void> {
  return runMemoryCommand(cliBinary, ["init", "--root", rootDir], 10_000, execFileImpl, requireCommandSuccess);
}

type HealthReport = {
  ok: boolean;
  status: "healthy" | "repaired" | "degraded" | "error";
  profileCount: number;
  conceptCount: number;
  repaired: boolean;
  issues: string[];
};

function readHealthReport(stdout: string, error: ExecFileException | null): HealthReport {
  if (error && typeof error.code !== "number") throw error;
  const invalidReport = () => error ?? new Error("Invalid Star Memory health report.");
  let report: Partial<HealthReport> | null;
  try {
    report = JSON.parse(stdout);
  } catch {
    throw invalidReport();
  }
  if (
    typeof report?.ok !== "boolean" ||
    (report.status !== "healthy" && report.status !== "repaired" &&
      report.status !== "degraded" && report.status !== "error") ||
    typeof report.profileCount !== "number" || !Number.isSafeInteger(report.profileCount) || report.profileCount < 0 ||
    typeof report.conceptCount !== "number" || !Number.isSafeInteger(report.conceptCount) || report.conceptCount < 0 ||
    (error && report.ok)
  ) {
    throw invalidReport();
  }
  return {
    ok: report.ok,
    status: report.status,
    profileCount: report.profileCount,
    conceptCount: report.conceptCount,
    repaired: report.repaired === true,
    issues: Array.isArray(report.issues) ? report.issues.filter((issue) => typeof issue === "string") : [],
  };
}

export function runStdioMcpHandshake(
  cliBinary: string,
  rootDir: string,
  spawnImpl: typeof spawnMcp = spawnMcp,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawnImpl(cliBinary, ["memory", "mcp", "--root", rootDir, "--source", "health-probe"], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
    });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    let expectedId = 1;
    let finished = false;
    const timer = setTimeout(() => finish(new Error("Star Memory MCP handshake timed out.")), 6_000);
    timer.unref();

    function finish(error?: Error) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      lines.close();
      if (error) {
        child.kill("SIGKILL");
        reject(error);
        return;
      }
      resolve();
    }

    function send(method: string, params?: object, id?: number) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    }

    child.on("error", finish);
    child.stdin.on("error", finish);
    lines.on("error", finish);
    child.on("close", (code) => {
      finish(code === 0 && expectedId === 4 ? undefined : new Error("Star Memory MCP handshake did not complete."));
    });
    lines.on("line", (line) => {
      if (finished || !line.trim()) return;
      try {
        const response = JSON.parse(line);
        if (response?.jsonrpc !== "2.0") throw new Error("Invalid Star Memory MCP response.");
        if (response.id === undefined && typeof response.method === "string") return;
        if (response.id !== expectedId || response.error || !response.result || typeof response.result !== "object") {
          throw new Error(`Star Memory MCP request ${expectedId} failed.`);
        }
        const result = response.result;
        switch (expectedId++) {
          case 1:
            if (result.serverInfo?.name !== "star-memory") throw new Error("Unexpected Star Memory MCP server name.");
            send("notifications/initialized");
            send("tools/list", {}, 2);
            break;
          case 2: {
            const tools: Array<{ name?: unknown } | null> = Array.isArray(result.tools) ? result.tools : [];
            const memoryToolNames = tools.map((tool) => tool?.name)
              .filter((name) => typeof name === "string" && name.startsWith("memory_"));
            if (memoryToolNames.length !== 8 || new Set(memoryToolNames).size !== 8 || !memoryToolNames.includes("memory_list_profiles")) {
              throw new Error("Unexpected Star Memory MCP tool list.");
            }
            send("tools/call", { name: "memory_list_profiles", arguments: {} }, 3);
            child.stdin.end();
            break;
          }
          case 3:
            if (result.isError === true) throw new Error("Star Memory MCP profile listing failed.");
            break;
        }
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    });
    send("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "bayclaw-health-probe", version: "1.0.0" },
    }, 1);
  });
}

export class StarMemoryMonitor {
  private snapshot: StarMemorySnapshot;
  private readonly execute: StarMemoryExecFile;
  private readonly now: () => Date;
  private timer: ReturnType<typeof setInterval> | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private pending = 0;

  constructor(private readonly options: StarMemoryMonitorOptions) {
    this.execute = options.execFileImpl ?? execFile;
    this.now = options.now ?? (() => new Date());
    const cliBinary = resolveStarMemoryCliBinary(options);
    this.snapshot = {
      rootDir: resolveStarMemoryRoot(options.starDataDir),
      cliBinary,
      healthStatus: cliBinary ? "checking" : "unavailable",
      healthMessage: cliBinary ? "" : "找不到可运行的 multica CLI。",
      profileCount: 0,
      conceptCount: 0,
      lastCheckedAt: null,
      lastRepairedAt: null,
      consecutiveFailures: 0,
      promptAnswered: false,
      ...this.inspect({ ...options, cliBinary }),
    };
  }

  getSnapshot(): StarMemorySnapshot {
    return { ...this.snapshot, promptAnswered: this.options.getPromptAnswered?.() ?? false };
  }

  start(intervalMs = 5 * 60 * 1000): void {
    if (this.timer !== null) return;
    const tick = () => {
      if (this.pending === 0) void this.probeNow().catch(() => undefined);
    };
    this.timer = (this.options.setInterval ?? setInterval)(tick, intervalMs);
    this.timer.unref?.();
    tick();
  }

  stop(): void {
    if (this.timer === null) return;
    (this.options.clearInterval ?? clearInterval)(this.timer);
    this.timer = null;
  }

  dispose(): void {
    this.stop();
  }

  probeNow({ autoRepair = true }: { autoRepair?: boolean } = {}): Promise<StarMemorySnapshot> {
    return this.enqueue(() => this.probe(autoRepair));
  }

  rebuildIndex(): Promise<StarMemorySnapshot> {
    return this.enqueue(async () => {
      const binary = this.requireCli();
      await runMemoryCommand(binary, ["rebuild-index", "--root", this.snapshot.rootDir, "--json"], 10_000, this.execute, requireCommandSuccess);
      return this.probe(true);
    });
  }

  installAgents(agentIds: StarMemoryAgentId[]): Promise<StarMemorySnapshot> {
    return this.enqueue(async () => {
      const cliBinary = this.requireCli();
      await initializeStarMemory(cliBinary, this.snapshot.rootDir, this.execute);
      const options = { ...this.options, cliBinary };
      const agents = installStarMemoryForAgents(agentIds, options);
      return this.publish({ cliBinary, ...this.inspect(options, agents) });
    });
  }

  uninstallAgents(agentIds: StarMemoryAgentId[]): Promise<StarMemorySnapshot> {
    return this.enqueue(() => {
      const cliBinary = resolveStarMemoryCliBinary(this.options);
      const options = { ...this.options, cliBinary };
      const agents = uninstallStarMemoryForAgents(agentIds, options);
      return this.publish({ cliBinary, ...this.inspect(options, agents) });
    });
  }

  private enqueue(action: () => StarMemorySnapshot | Promise<StarMemorySnapshot>): Promise<StarMemorySnapshot> {
    this.pending++;
    const result = this.queue.catch(() => undefined).then(action).finally(() => { this.pending--; });
    this.queue = result;
    return result;
  }

  private requireCli(): string {
    const cliBinary = resolveStarMemoryCliBinary(this.options);
    if (!cliBinary) throw new Error("找不到可运行的 multica CLI。");
    return cliBinary;
  }

  private inspect(options: StarMemorySeederOptions, agents = inspectStarMemoryAgents(options)) {
    return {
      star: inspectStarMemoryInOpenClawConfig(options),
      agents,
      eligibleAgentIds: agents.filter((agent) => agent.detected && agent.state === "not_installed").map((agent) => agent.id),
    };
  }

  private publish(update: Partial<StarMemorySnapshot>): StarMemorySnapshot {
    this.snapshot = { ...this.snapshot, ...update };
    const snapshot = this.getSnapshot();
    this.options.onChanged?.(snapshot);
    return snapshot;
  }

  private async probe(autoRepair: boolean): Promise<StarMemorySnapshot> {
    const cliBinary = resolveStarMemoryCliBinary(this.options);
    const { rootDir } = this.snapshot;
    let healthStatus: StarMemorySnapshot["healthStatus"] = "unavailable";
    let healthMessage = "找不到可运行的 multica CLI。";
    let lastRepairedAt = this.snapshot.lastRepairedAt;
    let report: HealthReport | undefined;
    if (cliBinary) {
      const args = ["health", "--root", rootDir];
      let failure: unknown;
      try {
        report = await runMemoryCommand(cliBinary, [...args, "--json"], 8_000, this.execute, readHealthReport);
        if (autoRepair && (!report.ok || report.status === "degraded")) {
          report = await runMemoryCommand(cliBinary, [...args, "--repair", "--json"], 10_000, this.execute, readHealthReport);
        }
        if (report.repaired || report.status === "repaired") lastRepairedAt = this.now().toISOString();
      } catch (error) {
        failure = error;
      }
      try {
        await runStdioMcpHandshake(cliBinary, rootDir, this.options.spawnImpl);
      } catch (error) {
        failure ??= error;
      }
      if (failure || !report) {
        healthStatus = "error";
        healthMessage = failure instanceof Error ? `共享记忆自检失败。${failure.message}` : "共享记忆自检失败。";
      } else if (report.ok && (report.status === "healthy" || report.status === "repaired")) {
        healthStatus = report.repaired || report.status === "repaired" ? "repaired" : "healthy";
        healthMessage = "";
      } else {
        healthStatus = report.status === "error" ? "error" : "degraded";
        healthMessage = report.issues.join("\n") || "共享记忆自检发现异常。";
      }
    }
    const consecutiveFailures = healthStatus === "healthy" || healthStatus === "repaired"
      ? 0
      : this.snapshot.consecutiveFailures + 1;
    const snapshot = this.publish({
      ...this.inspect({ ...this.options, cliBinary }),
      cliBinary,
      healthStatus,
      healthMessage,
      profileCount: report?.profileCount ?? this.snapshot.profileCount,
      conceptCount: report?.conceptCount ?? this.snapshot.conceptCount,
      lastCheckedAt: this.now().toISOString(),
      lastRepairedAt,
      consecutiveFailures,
    });
    if (consecutiveFailures === 2) this.options.onHealthAlert?.(snapshot);
    return snapshot;
  }
}
