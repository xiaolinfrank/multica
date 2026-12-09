// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_MAX_RECONNECT_ATTEMPTS,
  HerdrBridge,
  HerdrRpcClient,
  HerdrRpcDisconnectedError,
  HerdrRpcError,
  TRUNCATED_OUTPUT_PREFIX,
  boundHerdrTerminals,
  computeReconnectDelay,
  createStdioTransport,
  isHerdrHolderStaleError,
  mapHerdrTerminal,
  normalizeHerdrAgentStatus,
  parseHerdrServerStatusJson,
  resolveHcBinary,
  resolveHerdrAppBinary,
  type HerdrConnectProcess,
  type HerdrRpcNotification,
  type HerdrRpcTransport,
} from "./herdr-bridge";

class MemoryTransport implements HerdrRpcTransport {
  readonly writes: string[] = [];
  closed = false;
  private dataListener: ((chunk: string) => void) | null = null;
  private closeListener: ((error?: Error) => void) | null = null;

  write(data: string): void {
    this.writes.push(data);
  }
  onData(listener: (chunk: string) => void): void {
    this.dataListener = listener;
  }
  onClose(listener: (error?: Error) => void): void {
    this.closeListener = listener;
  }
  close(): void {
    this.closed = true;
  }
  emitRaw(chunk: string): void {
    this.dataListener?.(chunk);
  }
  emit(message: unknown): void {
    this.emitRaw(`${JSON.stringify(message)}\n`);
  }
  drop(error?: Error): void {
    this.closeListener?.(error);
  }
}

interface FakeConnect extends HerdrConnectProcess {
  writes: string[];
  emitData(chunk: string): void;
  emitClose(): void;
  emitError(error: Error): void;
  killed: boolean;
}

function fakeConnect(
  onWrite: (message: Record<string, unknown>, child: FakeConnect) => void,
): FakeConnect {
  const dataListeners: Array<(chunk: string | Buffer) => void> = [];
  const closeListeners: Array<(...args: any[]) => void> = [];
  const errorListeners: Array<(error: Error) => void> = [];
  const child: FakeConnect = {
    writes: [],
    killed: false,
    stdin: {
      write(data: string) {
        child.writes.push(data);
        try {
          const message = JSON.parse(data) as Record<string, unknown>;
          onWrite(message, child);
        } catch {
          // Ignore malformed test output.
        }
        return true;
      },
      end() {
        return undefined;
      },
    },
    stdout: {
      setEncoding() {
        return undefined;
      },
      on(_event, listener) {
        dataListeners.push(listener);
        return undefined;
      },
    },
    on(event, listener) {
      if (event === "close") closeListeners.push(listener);
      if (event === "error") errorListeners.push(listener);
      return undefined;
    },
    kill() {
      child.killed = true;
      return true;
    },
    emitData(chunk: string) {
      for (const listener of dataListeners) listener(chunk);
    },
    emitClose() {
      for (const listener of closeListeners) listener();
    },
    emitError(error: Error) {
      for (const listener of errorListeners) listener(error);
    },
  };
  return child;
}

function autoRespondingChild(
  terminals: unknown[] = [],
  subscribeTerminals: unknown[] = terminals,
): FakeConnect {
  return fakeConnect((message, child) => {
    if (typeof message.id !== "number") return;
    let result: unknown = null;
    if (message.method === "terminal.list") result = { terminals };
    else if (message.method === "terminal.read") result = { text: "screen text" };
    else if (message.method === "terminal.run") result = { address: "t-new" };
    else if (message.method === "hello") result = { ok: true };
    else if (message.method === "events.subscribe") {
      result = { seq: 1, terminals: subscribeTerminals };
    }
    child.emitData(
      `${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n`,
    );
  });
}

function twinChildren(
  terminals: unknown[] = [],
  subscribeTerminals: unknown[] = terminals,
): {
  children: FakeConnect[];
  spawnConnect: () => FakeConnect;
} {
  const children: FakeConnect[] = [];
  return {
    children,
    spawnConnect: vi.fn(() => {
      const child = autoRespondingChild(terminals, subscribeTerminals);
      children.push(child);
      return child;
    }),
  };
}

function writeMessages(child: FakeConnect): Array<Record<string, unknown>> {
  return child.writes.map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("resolveHcBinary", () => {
  it("prefers the stable seeded bin over bundled app resources, then PATH", () => {
    const isFile = (target: string): boolean =>
      [
        "/app/Resources/cli/hc",
        "/Users/example/.local/bin/hc",
        "/usr/local/bin/hc",
      ].includes(target);

    expect(
      resolveHcBinary({ resourcesPath: "/app/Resources", homeDir: "/Users/example", isFile }),
    ).toBe("/Users/example/.local/bin/hc");
    expect(
      resolveHcBinary({ resourcesPath: "/app/Resources", homeDir: "/Users/nobody", isFile }),
    ).toBe("/app/Resources/cli/hc");
    expect(
      resolveHcBinary({
        resourcesPath: "/missing",
        homeDir: "/Users/nobody",
        isFile,
        env: { PATH: "/usr/local/bin:/usr/bin" },
      }),
    ).toBe("/usr/local/bin/hc");
  });

  it("refuses non-files and returns null when missing", () => {
    expect(
      resolveHcBinary({ homeDir: "/Users/example", isFile: () => false, env: {} }),
    ).toBeNull();
  });

  it("uses the Windows seeded path and .exe suffix", () => {
    const isFile = (target: string): boolean =>
      target === "C:/AppData/BayClaw/bin/hc.exe";
    expect(
      resolveHcBinary({
        platform: "win32",
        homeDir: "C:/Users/example",
        localAppDataDir: "C:/AppData",
        isFile,
        env: {},
      }),
    ).toBe("C:/AppData/BayClaw/bin/hc.exe");
  });

  it("discovers hc.exe installed by the official Windows herdr-core installer", () => {
    const isFile = (target: string): boolean =>
      target === "C:/AppData/Programs/herdr-core/hc.exe";
    expect(
      resolveHcBinary({
        platform: "win32",
        homeDir: "C:/Users/example",
        localAppDataDir: "C:/AppData",
        isFile,
        env: {},
      }),
    ).toBe("C:/AppData/Programs/herdr-core/hc.exe");
  });
});

describe("resolveHerdrAppBinary", () => {
  it("checks macOS app locations", () => {
    const isFile = (target: string): boolean =>
      target === "/Applications/Herdr.app/Contents/MacOS/Herdr";
    expect(resolveHerdrAppBinary({ platform: "darwin", homeDir: "/Users/example", isFile })).toBe(
      "/Applications/Herdr.app/Contents/MacOS/Herdr",
    );
  });

  it("checks the Windows local app data path", () => {
    const isFile = (target: string): boolean => target === "C:/AppData/Herdr/herdr-app.exe";
    expect(
      resolveHerdrAppBinary({
        platform: "win32",
        homeDir: "C:/Users/example",
        localAppDataDir: "C:/AppData",
        isFile,
        env: {},
      }),
    ).toBe("C:/AppData/Herdr/herdr-app.exe");
  });
});

describe("mapHerdrTerminal", () => {
  it("maps labels, status, and managed flags", () => {
    const summary = mapHerdrTerminal(
      {
        address: "t1",
        name: "Fix tests",
        status: "working",
        cwd: "/work",
        command: "opencode run",
        labels: {
          "bayclaw.managed": "true",
          "bayclaw.agent": "opencode",
          "bayclaw.parent": "run-1",
        },
        alive: true,
        updatedAt: "2026-12-05T00:00:00.000Z",
      },
      () => new Date("2026-12-05T01:00:00.000Z"),
    );
    expect(summary).toEqual({
      address: "t1",
      name: "Fix tests",
      status: "working",
      cwd: "/work",
      command: "opencode run",
      managedByBayclaw: true,
      agentId: "opencode",
      parent: "run-1",
      runId: "Fix tests",
      labels: {
        "bayclaw.managed": "true",
        "bayclaw.agent": "opencode",
        "bayclaw.parent": "run-1",
      },
      alive: true,
      updatedAt: "2026-12-05T00:00:00.000Z",
    });
  });

  it("extracts enriched hc 0.1.23 metadata, title, exit_code, turn, and bounded labels", () => {
    const manyLabels: Record<string, unknown> = {
      "bayclaw.managed": "true",
      "bayclaw.title": "生成市场研究报告",
      "bayclaw.run_id": "run-42",
      "bayclaw.source": "star",
      long: "x".repeat(300),
      nonString: 123,
    };
    for (let i = 0; i < 30; i += 1) {
      manyLabels[`extra.${i}`] = `val-${i}`;
    }
    const summary = mapHerdrTerminal({
      address: "t20",
      name: "worker-20",
      agent: "claude-code",
      state: "finished",
      status: { state: "done" },
      turn: 4,
      exit_code: 0,
      reason: "completed",
      where: "local",
      created_ms: Date.parse("2026-12-05T01:00:00.000Z"),
      finished_ms: Date.parse("2026-12-05T01:05:00.000Z"),
      labels: manyLabels,
    });
    expect(summary).toMatchObject({
      address: "t20",
      name: "worker-20",
      agentId: "claude-code",
      title: "生成市场研究报告",
      runId: "run-42",
      source: "star",
      turn: 4,
      exitCode: 0,
      reason: "completed",
      where: "local",
      createdAt: "2026-12-05T01:00:00.000Z",
      finishedAt: "2026-12-05T01:05:00.000Z",
      alive: false,
      status: "done",
    });
    expect(Object.keys(summary.labels ?? {})).toHaveLength(24);
    expect(summary.labels?.long?.length).toBe(200);
    expect(summary.labels?.nonString).toBeUndefined();
  });

  it("bounds finished terminals to 30 while keeping all live terminals and prioritizing managed", () => {
    const live = Array.from({ length: 3 }, (_, idx) =>
      mapHerdrTerminal({
        address: `live-${idx}`,
        alive: true,
        status: "working",
      }),
    );
    const unmanagedFinished = Array.from({ length: 35 }, (_, idx) =>
      mapHerdrTerminal({
        address: `unmanaged-${idx}`,
        alive: false,
        status: "exited",
        finished_ms: Date.parse("2026-12-05T01:00:00.000Z") + idx * 1000,
      }),
    );
    const managedFinished = Array.from({ length: 5 }, (_, idx) =>
      mapHerdrTerminal({
        address: `managed-${idx}`,
        alive: false,
        status: "done",
        labels: { "bayclaw.managed": "true" },
        finished_ms: Date.parse("2026-12-05T00:00:00.000Z") + idx * 1000,
      }),
    );
    const bounded = boundHerdrTerminals([
      ...live,
      ...unmanagedFinished,
      ...managedFinished,
    ]);
    expect(bounded.filter((t) => t.alive)).toHaveLength(3);
    const finished = bounded.filter((t) => !t.alive);
    expect(finished).toHaveLength(30);
    expect(finished.filter((t) => t.managedByBayclaw)).toHaveLength(5);
    expect(finished[0]?.address).toBe("managed-4");
  });

  it("normalizes aliases and tolerates unknown records", () => {
    expect(normalizeHerdrAgentStatus("running")).toBe("working");
    expect(normalizeHerdrAgentStatus("waiting")).toBe("blocked");
    expect(normalizeHerdrAgentStatus("complete")).toBe("done");
    expect(normalizeHerdrAgentStatus("weird")).toBe("unknown");
    expect(normalizeHerdrAgentStatus(undefined)).toBe("unknown");
    expect(mapHerdrTerminal(null)).toMatchObject({
      address: "",
      status: "unknown",
      alive: true,
    });
  });

  it("treats an exited terminal as not alive", () => {
    expect(mapHerdrTerminal({ address: "t2", status: "exited" }).alive).toBe(false);
  });

  it("maps the real hc 0.1.23 object status and lifecycle state", () => {
    const summary = mapHerdrTerminal(
      {
        address: "t7",
        name: "opencode",
        state: "live",
        status: { state: "working", app: "opencode" },
        status_ms: Date.parse("2026-12-05T02:03:04.000Z"),
      },
      () => new Date("2026-12-05T09:00:00.000Z"),
    );
    expect(summary).toMatchObject({
      address: "t7",
      status: "working",
      alive: true,
      updatedAt: "2026-12-05T02:03:04.000Z",
    });

    const finished = mapHerdrTerminal({
      address: "t8",
      state: "finished",
      status: null,
      finished_ms: Date.parse("2026-12-05T02:05:00.000Z"),
    });
    expect(finished).toMatchObject({
      status: "exited",
      alive: false,
      updatedAt: "2026-12-05T02:05:00.000Z",
    });

    expect(mapHerdrTerminal({ address: "t9", status: { state: "error" } }).status)
      .toBe("blocked");
    expect(
      mapHerdrTerminal({ address: "t10", state: "finished", status: "done" }).status,
    ).toBe("done");
  });
});

describe("HerdrRpcClient", () => {
  it("sends newline-delimited JSON-RPC requests and resolves responses", async () => {
    const transport = new MemoryTransport();
    const client = new HerdrRpcClient({ transport });
    client.connect();

    const pending = client.request<{ ok: boolean }>("terminal.list");
    const sent = JSON.parse(transport.writes[0] as string) as Record<string, unknown>;
    expect(sent).toMatchObject({
      jsonrpc: "2.0",
      method: "terminal.list",
    });
    transport.emit({ jsonrpc: "2.0", id: sent.id, result: { ok: true } });
    await expect(pending).resolves.toEqual({ ok: true });
    client.close();
  });

  it("rejects with the server error object", async () => {
    const transport = new MemoryTransport();
    const client = new HerdrRpcClient({ transport });
    client.connect();
    const pending = client.request("terminal.kill", { address: "x" });
    const sent = JSON.parse(transport.writes[0] as string) as Record<string, unknown>;
    transport.emit({
      jsonrpc: "2.0",
      id: sent.id,
      error: { code: -32000, message: "no such terminal" },
    });
    await expect(pending).rejects.toBeInstanceOf(HerdrRpcError);
    client.close();
  });

  it("forwards notifications and rejects pending calls on disconnect", async () => {
    const transport = new MemoryTransport();
    const notifications: HerdrRpcNotification[] = [];
    const client = new HerdrRpcClient({
      transport,
      onNotification: (notification) => notifications.push(notification),
    });
    client.connect();

    transport.emit({
      jsonrpc: "2.0",
      method: "terminal.status",
      params: { address: "t1", status: "blocked" },
    });
    expect(notifications).toHaveLength(1);

    const pending = client.request("terminal.read", { address: "t1" });
    transport.drop();
    await expect(pending).rejects.toBeInstanceOf(HerdrRpcDisconnectedError);
    await expect(client.request("terminal.list")).rejects.toBeInstanceOf(
      HerdrRpcDisconnectedError,
    );
  });

  it("parses batched messages and partial line boundaries", async () => {
    const transport = new MemoryTransport();
    const client = new HerdrRpcClient({ transport });
    client.connect();
    const pending = client.request("terminal.list");
    const sent = JSON.parse(transport.writes[0] as string) as Record<string, unknown>;
    const payload = JSON.stringify([
      { jsonrpc: "2.0", method: "other.event", params: { x: 1 } },
      { jsonrpc: "2.0", id: sent.id, result: { terminals: [] } },
    ]);
    transport.emitRaw(payload.slice(0, 10));
    transport.emitRaw(`${payload.slice(10)}\n`);
    await expect(pending).resolves.toEqual({ terminals: [] });
    client.close();
  });
});

describe("createStdioTransport", () => {
  it("adapts child stdio and closes on the child event", () => {
    const child = fakeConnect(() => undefined);
    const transport = createStdioTransport(child);
    const chunks: string[] = [];
    let closed = false;
    transport.onData((chunk) => chunks.push(chunk));
    transport.onClose(() => {
      closed = true;
    });
    transport.write("hello\n");
    expect(child.writes).toEqual(["hello\n"]);
    child.emitData("response\n");
    expect(chunks).toEqual(["response\n"]);
    child.emitClose();
    expect(closed).toBe(true);

    const liveChild = fakeConnect(() => undefined);
    const liveTransport = createStdioTransport(liveChild);
    liveTransport.close();
    expect(liveChild.killed).toBe(true);
  });
});

describe("computeReconnectDelay", () => {
  it("grows exponentially and caps", () => {
    expect(computeReconnectDelay(0)).toBe(250);
    expect(computeReconnectDelay(1)).toBe(500);
    expect(computeReconnectDelay(2)).toBe(1000);
    expect(computeReconnectDelay(10)).toBe(8000);
    expect(computeReconnectDelay(-1)).toBe(250);
  });
});

describe("HerdrBridge", () => {
  const baseOptions = {
    homeDir: "/Users/example",
    platform: "darwin" as const,
    isFile: (target: string): boolean => target === "/Users/example/.local/bin/hc",
    env: { PATH: "" },
    runCommand: vi.fn(async () => ({ stdout: "running" })),
  };

  it("reports unavailable when hc is missing without throwing", async () => {
    const bridge = new HerdrBridge({
      homeDir: "/Users/example",
      platform: "darwin",
      isFile: () => false,
      env: {},
    });
    await expect(bridge.start()).resolves.toBeUndefined();
    expect(bridge.isAvailable()).toBe(false);
    expect(bridge.getTerminals()).toEqual([]);
  });

  it("handshakes over separate RPC and event streams and caches terminals", async () => {
    const { children, spawnConnect } = twinChildren([
      {
        address: "t1",
        name: "Build",
        status: "working",
        cwd: "/work",
        labels: { "bayclaw.managed": "true" },
      },
    ]);
    const changed: unknown[] = [];
    const bridge = new HerdrBridge({
      ...baseOptions,
      spawnConnect,
      onTerminalsChanged: (terminals) => changed.push(terminals),
    });

    await bridge.start();
    expect(bridge.isAvailable()).toBe(true);
    expect(children).toHaveLength(2);
    expect(spawnConnect).toHaveBeenCalledTimes(2);

    const [rpcChild, eventChild] = children as [FakeConnect, FakeConnect];
    const rpcMessages = writeMessages(rpcChild);
    const eventMessages = writeMessages(eventChild);
    expect(rpcMessages.map((message) => message.method)).toEqual([
      "hello",
      "terminal.list",
    ]);
    expect(eventMessages.map((message) => message.method)).toEqual([
      "hello",
      "events.subscribe",
    ]);
    expect(rpcMessages[0]?.params).toEqual({ generation: 1 });
    expect(eventMessages[0]?.params).toEqual({ generation: 1 });
    expect(eventMessages[1]?.params).toEqual({});

    const terminals = bridge.getTerminals();
    expect(terminals).toHaveLength(1);
    expect(terminals[0]).toMatchObject({
      address: "t1",
      status: "working",
      managedByBayclaw: true,
    });
    expect(changed.length).toBeGreaterThanOrEqual(1);
    await bridge.stop();
  });

  it("captures the initial terminal list from events.subscribe", async () => {
    const { spawnConnect } = twinChildren([], [
      { address: "t9", name: "Warm", state: "live", status: { state: "working" } },
    ]);
    const bridge = new HerdrBridge({ ...baseOptions, spawnConnect });
    await bridge.start();
    expect(bridge.getTerminals()).toMatchObject([
      { address: "t9", status: "working", alive: true },
    ]);
    await bridge.stop();
  });

  it("reads, runs, interrupts, and kills terminals with real hc params", async () => {
    const { children, spawnConnect } = twinChildren();
    const bridge = new HerdrBridge({ ...baseOptions, spawnConnect });
    await bridge.start();
    const rpcChild = children[0] as FakeConnect;

    await expect(bridge.readTerminal("t1")).resolves.toBe("screen text");
    await expect(
      bridge.runTerminal({
        name: "run-1",
        cwd: "/work",
        argv: ["/usr/local/bin/opencode", "run", "--auto", "prompt"],
        labels: { "bayclaw.managed": "true" },
        bg: true,
      }),
    ).resolves.toEqual({ address: "t-new" });

    const messages = writeMessages(rpcChild);
    const runMessage = messages.find((message) => message.method === "terminal.run");
    expect(runMessage?.params).toMatchObject({
      name: "run-1",
      cwd: "/work",
      argv: ["/usr/local/bin/opencode", "run", "--auto", "prompt"],
      wait: false,
    });
    expect(runMessage?.params).not.toHaveProperty("bg");

    const readMessage = messages.find((message) => message.method === "terminal.read");
    expect(readMessage?.params).toEqual({ terminal: "t1", lines: 300 });

    const listMessage = messages.find((message) => message.method === "terminal.list");
    expect(listMessage?.params).toEqual({ all: true });

    await expect(bridge.interruptTerminal("t1")).resolves.toBeUndefined();
    await expect(bridge.killTerminal("t1")).resolves.toBeUndefined();
    const finalMessages = writeMessages(rpcChild);
    expect(
      finalMessages.find((message) => message.method === "terminal.interrupt")?.params,
    ).toEqual({ terminal: "t1" });
    expect(
      finalMessages.find((message) => message.method === "terminal.kill")?.params,
    ).toEqual({ terminal: "t1" });
    await bridge.stop();
  });

  it("supports custom lines, output tail-truncation, send input, keys, remove, and hc version", async () => {
    const longOutput = "A".repeat(200) + "TAIL_END";
    const children: FakeConnect[] = [];
    const spawnConnect = vi.fn(() => {
      const child = fakeConnect((message, current) => {
        if (typeof message.id !== "number") return;
        let result: unknown = { ok: true };
        if (message.method === "terminal.list") result = { terminals: [] };
        else if (message.method === "terminal.read") result = { text: longOutput };
        else if (message.method === "events.subscribe") result = { seq: 1, terminals: [] };
        current.emitData(
          `${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n`,
        );
      });
      children.push(child);
      return child;
    });
    const runCommand = vi.fn(async (_file: string, args: string[]) => {
      if (args[0] === "-V") return { stdout: "hc 0.1.23\n" };
      return { stdout: "running" };
    });
    const bridge = new HerdrBridge({
      ...baseOptions,
      runCommand,
      spawnConnect,
    });
    await bridge.start();
    expect(bridge.getHcVersion()).toBe("hc 0.1.23");

    const truncated = await bridge.readTerminal("t1", { lines: 500, maxChars: 20 });
    expect(truncated.startsWith(TRUNCATED_OUTPUT_PREFIX)).toBe(true);
    expect(truncated.endsWith("TAIL_END")).toBe(true);
    expect(truncated.length).toBe(TRUNCATED_OUTPUT_PREFIX.length + 20);

    await bridge.sendTerminalInput("t1", "y", { force: true });
    await bridge.sendTerminalKeys("t1", ["enter"]);
    await bridge.removeTerminal("t1");

    const rpcMessages = writeMessages(children[0] as FakeConnect);
    expect(
      rpcMessages.find((message) => message.method === "terminal.read")?.params,
    ).toEqual({ terminal: "t1", lines: 500 });
    expect(
      rpcMessages.find((message) => message.method === "terminal.send")?.params,
    ).toEqual({ terminal: "t1", text: "y", force: true, wait: false });
    expect(
      rpcMessages.find((message) => message.method === "terminal.keys")?.params,
    ).toEqual({ terminal: "t1", keys: ["enter"] });
    expect(
      rpcMessages.find((message) => message.method === "terminal.rm")?.params,
    ).toEqual({ terminal: "t1" });
    await bridge.stop();
  });

  it("waits for a foreground run", async () => {
    const { children, spawnConnect } = twinChildren();
    const bridge = new HerdrBridge({ ...baseOptions, spawnConnect });
    await bridge.start();
    await bridge.runTerminal({ name: "run-1", cwd: "/work", argv: ["opencode"], bg: false });
    const runMessage = writeMessages(children[0] as FakeConnect).find(
      (message) => message.method === "terminal.run",
    );
    expect(runMessage?.params).toMatchObject({ wait: true });
    await bridge.stop();
  });

  it("refuses a shell-string terminal run", async () => {
    const { spawnConnect } = twinChildren();
    const bridge = new HerdrBridge({ ...baseOptions, spawnConnect });
    await bridge.start();
    await expect(
      bridge.runTerminal({
        name: "bad",
        cwd: "/work",
        argv: "opencode run" as unknown as string[],
      }),
    ).rejects.toThrow(/explicit argv/);
    await bridge.stop();
  });

  it("updates the terminal cache from real hc event notifications", async () => {
    const { children, spawnConnect } = twinChildren([
      { address: "t1", name: "Build", status: "working", cwd: "/work" },
    ]);
    const bridge = new HerdrBridge({ ...baseOptions, spawnConnect });
    await bridge.start();
    const eventChild = children[1] as FakeConnect;

    eventChild.emitData(
      `${JSON.stringify({ jsonrpc: "2.0", method: "terminal.updated", params: { terminal: "t1", status: "blocked" } })}\n`,
    );
    expect(bridge.getTerminals()[0]?.status).toBe("blocked");

    eventChild.emitData(
      `${JSON.stringify({
        jsonrpc: "2.0",
        method: "terminal.updated",
        params: { terminal: { address: "t7", state: "live", status: { state: "working" } } },
      })}\n`,
    );
    expect(bridge.getTerminals().find((terminal) => terminal.address === "t7")?.status)
      .toBe("working");

    eventChild.emitData(
      `${JSON.stringify({
        jsonrpc: "2.0",
        method: "events.event",
        params: { method: "terminal.status", params: { address: "t1", status: "done" } },
      })}\n`,
    );
    expect(bridge.getTerminals()[0]?.status).toBe("done");
    await bridge.stop();
  });

  it("refreshes the list after a missed notification", async () => {
    const { children, spawnConnect } = twinChildren();
    const bridge = new HerdrBridge({
      ...baseOptions,
      spawnConnect,
      missedRefreshDelayMs: 0,
    });
    await bridge.start();
    const rpcChild = children[0] as FakeConnect;
    const before = writeMessages(rpcChild).filter(
      (message) => message.method === "terminal.list",
    ).length;

    (children[1] as FakeConnect).emitData(
      `${JSON.stringify({ jsonrpc: "2.0", method: "events.missed", params: {} })}\n`,
    );
    await Promise.resolve();
    await Promise.resolve();

    const after = writeMessages(rpcChild).filter(
      (message) => message.method === "terminal.list",
    ).length;
    expect(after).toBe(before + 1);
    await bridge.stop();
  });

  it("reconnects with bounded backoff after the child closes", async () => {
    const children: FakeConnect[] = [];
    const spawnConnect = vi.fn(() => {
      const child = autoRespondingChild();
      children.push(child);
      return child;
    });
    const scheduled: Array<() => void> = [];
    const bridge = new HerdrBridge({
      ...baseOptions,
      spawnConnect,
      scheduleReconnect: (callback) => {
        scheduled.push(callback);
        return 0 as unknown as ReturnType<typeof setTimeout>;
      },
    });

    await bridge.start();
    expect(spawnConnect).toHaveBeenCalledTimes(2);

    children[0]?.emitClose();
    expect(scheduled).toHaveLength(1);
    scheduled[0]?.();
    await bridge.start();
    expect(spawnConnect).toHaveBeenCalledTimes(4);
    await bridge.stop();
  });

  it("does not reconnect after an explicit stop", async () => {
    const children: FakeConnect[] = [];
    const spawnConnect = vi.fn(() => {
      const child = autoRespondingChild();
      children.push(child);
      return child;
    });
    const scheduled: Array<() => void> = [];
    const bridge = new HerdrBridge({
      ...baseOptions,
      spawnConnect,
      scheduleReconnect: (callback) => {
        scheduled.push(callback);
        return 0 as unknown as ReturnType<typeof setTimeout>;
      },
    });
    await bridge.start();
    await bridge.stop();
    children[0]?.emitClose();
    expect(scheduled).toHaveLength(0);
  });

  it("opens a terminal in Herdr.app when installed", async () => {
    const runCommand = vi.fn(async () => ({ stdout: "" }));
    const bridge = new HerdrBridge({
      homeDir: "/Users/example",
      platform: "darwin",
      isFile: (target: string): boolean =>
        target === "/Applications/Herdr.app/Contents/MacOS/Herdr",
      runCommand,
      env: {},
    });
    await expect(bridge.openInHerdrApp("t1")).resolves.toEqual({ ok: true });
    expect(runCommand).toHaveBeenCalledWith("/Applications/Herdr.app/Contents/MacOS/Herdr", [
      "do",
      "terminal.keep",
      "--terminal",
      "t1",
      "--place",
      "tab",
    ]);
  });

  it("handles real hc 0.1.23 event packets (created, foreground, labels, finished, removed) and promotes live managed runs to working", async () => {
    const { children, spawnConnect } = twinChildren([]);
    const bridge = new HerdrBridge({ ...baseOptions, spawnConnect });
    await bridge.start();
    const eventChild = children[1] as FakeConnect;

    eventChild.emitData(
      `${JSON.stringify({
        jsonrpc: "2.0",
        method: "event",
        params: {
          type: "created",
          terminal: "t8p",
          seq: 1,
          data: {
            address: "t8p",
            name: "hc-demo-1",
            state: "live",
            status: null,
            cwd: "/work",
            argv: ["/bin/sh", "-c", "sleep 2"],
            labels: {
              "bayclaw.managed": "true",
              "bayclaw.agent": "self-check",
              "bayclaw.title": "实时联调任务",
              "bayclaw.run_id": "hc-demo-1",
            },
          },
        },
      })}\n`,
    );

    let t = bridge.getTerminals().find((x) => x.address === "t8p");
    expect(t).toMatchObject({
      address: "t8p",
      name: "hc-demo-1",
      title: "实时联调任务",
      agentId: "self-check",
      managedByBayclaw: true,
      alive: true,
      status: "working",
    });

    // foreground event must NOT overwrite terminal name or status
    eventChild.emitData(
      `${JSON.stringify({
        jsonrpc: "2.0",
        method: "event",
        params: {
          type: "foreground",
          terminal: "t8p",
          seq: 2,
          data: { name: "bash", cwd: "/work/sub", argv: ["/bin/sh", "-c", "sleep 2"] },
        },
      })}\n`,
    );
    t = bridge.getTerminals().find((x) => x.address === "t8p");
    expect(t?.name).toBe("hc-demo-1");
    expect(t?.cwd).toBe("/work/sub");
    expect(t?.status).toBe("working");

    // finished event marks exited with exitCode and alive=false without clobbering name/title
    eventChild.emitData(
      `${JSON.stringify({
        jsonrpc: "2.0",
        method: "event",
        params: {
          type: "finished",
          terminal: "t8p",
          seq: 3,
          data: { exit_code: 0, finished_ms: 1796568144384, reason: "exited" },
        },
      })}\n`,
    );
    t = bridge.getTerminals().find((x) => x.address === "t8p");
    expect(t).toMatchObject({
      name: "hc-demo-1",
      title: "实时联调任务",
      alive: false,
      status: "exited",
      exitCode: 0,
      managedByBayclaw: true,
    });

    // removed event deletes terminal from cache
    eventChild.emitData(
      `${JSON.stringify({
        jsonrpc: "2.0",
        method: "event",
        params: { type: "removed", terminal: "t8p", seq: 4, data: {} },
      })}\n`,
    );
    expect(bridge.getTerminals().find((x) => x.address === "t8p")).toBeUndefined();
    await bridge.stop();
  });

  it("reports a helpful error when Herdr.app is missing", async () => {
    const bridge = new HerdrBridge({
      homeDir: "/Users/example",
      platform: "darwin",
      isFile: () => false,
      env: {},
    });
    await expect(bridge.openInHerdrApp("t1")).resolves.toEqual({
      ok: false,
      error: "Herdr app is not installed.",
    });
  });

  it("extracts machine, keep, and bayclaw.managed=1 in mapHerdrTerminal", () => {
    const remote = mapHerdrTerminal({
      address: "gpu-box/t42",
      name: "remote-agent",
      keep: true,
      state: "live",
      labels: {
        "bayclaw.managed": "1",
        "bayclaw.agent": "opencode",
      },
    });
    expect(remote.machine).toBe("gpu-box");
    expect(remote.keep).toBe(true);
    expect(remote.managedByBayclaw).toBe(true);
    expect(remote.status).toBe("working");

    const explicitMachine = mapHerdrTerminal({
      address: "t9",
      machine: "mac-mini",
      keep: false,
    });
    expect(explicitMachine.machine).toBe("mac-mini");
    expect(explicitMachine.keep).toBe(false);
  });

  it("invokes onWorkspaceDocChange when hc emits a herdr-app doc event", async () => {
    const { children, spawnConnect } = twinChildren([]);
    const onWorkspaceDocChange = vi.fn();
    const bridge = new HerdrBridge({
      ...baseOptions,
      spawnConnect,
      onWorkspaceDocChange,
    });
    await bridge.start();
    const eventChild = children[1] as FakeConnect;

    eventChild.emitData(
      `${JSON.stringify({
        jsonrpc: "2.0",
        method: "event",
        params: { type: "doc", name: "herdr-app", version: 2 },
      })}\n`,
    );
    eventChild.emitData(
      `${JSON.stringify({
        jsonrpc: "2.0",
        method: "event",
        params: { type: "doc", data: { name: "herdr-app", version: 3 } },
      })}\n`,
    );
    eventChild.emitData(
      `${JSON.stringify({
        jsonrpc: "2.0",
        method: "event",
        params: { type: "doc", name: "other-doc", version: 1 },
      })}\n`,
    );

    expect(onWorkspaceDocChange).toHaveBeenCalledTimes(2);
    await bridge.stop();
  });

  it("detects stale or missing holder from hc server status --json and runs hc server restart", async () => {
    expect(
      isHerdrHolderStaleError(
        "no holder: holder build 16777232:68972198:1796729334:6844432 / login Some(LoginSession { id: 100023, user: 501, gui: Some(true) }) is not current for core build 16777232:68673018:1796723304:6844432 (draining=false)",
      ),
    ).toBe(true);
    expect(isHerdrHolderStaleError("permission denied")).toBe(false);

    expect(
      parseHerdrServerStatusJson(
        JSON.stringify({ pid: 23941, core: { id: "abc" }, holder: { current: false } }),
      ),
    ).toEqual({ running: true, holderCurrent: false });
    expect(
      parseHerdrServerStatusJson(
        JSON.stringify({ pid: 23941, core: { id: "abc" }, holder: null }),
      ),
    ).toEqual({ running: true, holderCurrent: false });
    expect(
      parseHerdrServerStatusJson(
        JSON.stringify({ pid: 23941, core: { id: "abc" }, holder: { current: true } }),
      ),
    ).toEqual({ running: true, holderCurrent: true });
    expect(parseHerdrServerStatusJson("core running, pid 123")).toBeNull();

    const commands: string[][] = [];
    const runCommand = vi.fn(async (_file: string, args: string[]) => {
      commands.push(args);
      if (args[0] === "server" && args[1] === "status") {
        return {
          stdout: JSON.stringify({
            pid: 23941,
            core: { id: "cc8e20b0" },
            holder: { current: false },
          }),
        };
      }
      return { stdout: "ok" };
    });
    const { spawnConnect } = twinChildren([]);
    const bridge = new HerdrBridge({
      ...baseOptions,
      runCommand,
      spawnConnect,
    });
    await bridge.start();
    expect(commands).toContainEqual(["server", "status", "--json"]);
    expect(commands).toContainEqual(["server", "restart"]);
    await bridge.stop();
  });

  it("auto-restarts herdr-core and retries terminal.run once on stale holder error", async () => {
    const commands: string[][] = [];
    const runCommand = vi.fn(async (_file: string, args: string[]) => {
      commands.push(args);
      if (args[0] === "server" && args[1] === "status") {
        return {
          stdout: JSON.stringify({
            pid: 23941,
            core: { id: "cc8e20b0" },
            holder: { current: true },
          }),
        };
      }
      return { stdout: "ok" };
    });

    let runAttempts = 0;
    const spawnConnect = vi.fn(() =>
      fakeConnect((message, child) => {
        if (message.method === "hello") {
          child.emitData(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { ok: true } })}\n`);
        } else if (message.method === "events.subscribe" || message.method === "terminal.list") {
          child.emitData(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { terminals: [] } })}\n`);
        } else if (message.method === "terminal.run") {
          runAttempts += 1;
          if (runAttempts === 1) {
            child.emitData(
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: message.id,
                error: {
                  code: -32000,
                  message:
                    "no holder: holder build 16777232:68972198 is not current for core build 16777232:68673018 (draining=false)",
                },
              })}\n`,
            );
          } else {
            child.emitData(
              `${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { address: "t-recovered" } })}\n`,
            );
          }
        }
      }),
    );

    const bridge = new HerdrBridge({
      ...baseOptions,
      runCommand,
      spawnConnect,
    });
    await bridge.start();

    const launched = await bridge.runTerminal({
      name: "recover-1",
      cwd: "/work",
      argv: ["/bin/zsh"],
      bg: true,
    });
    expect(launched).toEqual({ address: "t-recovered" });
    expect(runAttempts).toBe(2);
    expect(commands).toContainEqual(["server", "restart"]);
    await bridge.stop();
  });
});

describe("constants", () => {
  it("caps reconnect attempts at a bounded default", () => {
    expect(DEFAULT_MAX_RECONNECT_ATTEMPTS).toBe(5);
  });
});
