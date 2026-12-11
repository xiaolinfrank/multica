// @vitest-environment node
import { EventEmitter } from "node:events";
import { mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NetworkTransportSnapshot, ShellConfig } from "../shared/types";
import {
  createElectronNetTransport,
  type ElectronNetApi,
  type ElectronNetProxyConfig,
} from "./electron-net";
import { LocalAiProxy } from "./local-ai-proxy";
import {
  EXTERNAL_TUNNEL_NAS_UNAVAILABLE_MESSAGE,
  openNasPathSafely,
  type NasPathDeps,
} from "./nas-path";
import {
  NetdSupervisor,
  buildCanonicalHostPacScript,
  buildCanonicalHostPacSource,
  createConnectTunnelSocketFactory,
  loadOrCreateTunnelDeviceKey,
  parseNetdReadyLine,
  resolveNetdBinaryPath,
  resolveNetdProxyEndpointPath,
  shouldAllowOfflineStarAccess,
  shouldSkipBackgroundLargeDownload,
  shouldUseBootstrapAuth,
  tunnelDeviceKeyPath,
  type NetdChildProcess,
  type NetdControlRequestOptions,
} from "./netd-supervisor";
import { renderSetupPageHtml } from "./setup-page";
import { shouldAutoUpdateStarRuntime } from "./star-runtime-installer";
import {
  UnifiedAuthManager,
  writeUnifiedAuthState,
  writeUnifiedCliCredentials,
} from "./unified-auth";

class FakeNetdChild extends EventEmitter implements NetdChildProcess {
  readonly pid: number;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly killedSignals: Array<NodeJS.Signals | number | undefined> = [];

  constructor(pid = 4242) {
    super();
    this.pid = pid;
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killedSignals.push(signal);
    if (signal === "SIGKILL") {
      this.emit("exit", null, "SIGKILL");
    }
    return true;
  }

  emitReady(proxyPort: number, controlPort: number, stateDir = "/tmp/state"): void {
    this.stdout.write(
      `NETD_READY ${JSON.stringify({ proxyPort, controlPort, stateDir })}\n`,
    );
  }

  exitWith(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.emit("exit", code, signal);
  }
}

let tempDir: string;
const cleanups: Array<() => Promise<void> | void> = [];

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "bayclaw-netd-test-"));
});

afterEach(async () => {
  vi.useRealTimers();
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
  await rm(tempDir, { recursive: true, force: true });
});

async function startConnectProxy(options: {
  allowAuthority: string;
  upstreamPort: number;
}): Promise<{
  port: number;
  connectRequests: string[];
  close: () => Promise<void>;
}> {
  const connectRequests: string[] = [];
  const server = net.createServer((clientSocket) => {
    let buffer = Buffer.alloc(0);
    const onData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk]);
      const headerEnd = buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) return;
      clientSocket.off("data", onData);

      const headerText = buffer.subarray(0, headerEnd).toString("latin1");
      const firstLine = headerText.split("\r\n", 1)[0] ?? "";
      const match = /^CONNECT\s+(\S+)\s+HTTP\/1\.[01]$/.exec(firstLine);
      const authority = match?.[1] ?? "";
      connectRequests.push(authority);

      if (authority.toLowerCase() !== options.allowAuthority.toLowerCase()) {
        clientSocket.write("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
        clientSocket.end();
        return;
      }

      const upstream = net.connect(
        { host: "127.0.0.1", port: options.upstreamPort },
        () => {
          clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          const remainder = buffer.subarray(headerEnd + 4);
          if (remainder.length > 0) upstream.write(remainder);
          clientSocket.pipe(upstream);
          upstream.pipe(clientSocket);
        },
      );
      upstream.on("error", () => clientSocket.destroy());
      clientSocket.on("error", () => upstream.destroy());
    };
    clientSocket.on("data", onData);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Failed to bind test CONNECT proxy");
  }
  return {
    port: address.port,
    connectRequests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

describe("targeted PAC script generation", () => {
  it("generates a data: PAC URI that proxies only canonicalHost and returns DIRECT for everything else", () => {
    const pacUri = buildCanonicalHostPacScript("BayClaw.Example.COM", 54131);
    expect(pacUri.startsWith("data:application/x-ns-proxy-autoconfig;base64,")).toBe(
      true,
    );

    const decoded = Buffer.from(
      pacUri.slice("data:application/x-ns-proxy-autoconfig;base64,".length),
      "base64",
    ).toString("utf8");
    expect(decoded).toBe(buildCanonicalHostPacSource("bayclaw.example.com", 54131));

    const sandbox: Record<string, unknown> = {};
    vm.runInNewContext(decoded, sandbox);
    const findProxy = sandbox.FindProxyForURL as (url: string, host: string) => string;

    expect(findProxy("https://bayclaw.example.com/api/me", "bayclaw.example.com")).toBe(
      "PROXY 127.0.0.1:54131",
    );
    expect(findProxy("https://BAYCLAW.EXAMPLE.COM/", "BAYCLAW.EXAMPLE.COM")).toBe(
      "PROXY 127.0.0.1:54131",
    );
    expect(findProxy("https://sub.bayclaw.example.com/", "sub.bayclaw.example.com")).toBe(
      "DIRECT",
    );
    expect(findProxy("https://evilbayclaw.example.com/", "evilbayclaw.example.com")).toBe(
      "DIRECT",
    );
    expect(findProxy("https://example.org/", "example.org")).toBe("DIRECT");
    expect(findProxy("http://127.0.0.1:18080/", "127.0.0.1")).toBe("DIRECT");
  });

  it("rejects malformed canonicalHost or out-of-range proxyPort", () => {
    expect(() => buildCanonicalHostPacScript("bayclaw.example.com:443", 54131)).toThrow();
    expect(() => buildCanonicalHostPacScript('bad"host', 54131)).toThrow();
    expect(() => buildCanonicalHostPacScript("bayclaw.example.com", 0)).toThrow();
    expect(() => buildCanonicalHostPacScript("bayclaw.example.com", 70000)).toThrow();
  });
});

describe("parseNetdReadyLine and binary discovery", () => {
  it("parses valid NETD_READY handshake lines and rejects invalid ones", () => {
    expect(
      parseNetdReadyLine(
        'NETD_READY {"proxyPort":54131,"controlPort":54132,"stateDir":"/var/tmp/netd"}\r\n',
      ),
    ).toEqual({
      proxyPort: 54131,
      controlPort: 54132,
      stateDir: "/var/tmp/netd",
    });

    expect(parseNetdReadyLine("INFO starting up")).toBeNull();
    expect(parseNetdReadyLine("NETD_READY {not json}")).toBeNull();
    expect(parseNetdReadyLine('NETD_READY {"proxyPort":0,"controlPort":54132}')).toBeNull();
    expect(parseNetdReadyLine('NETD_READY {"proxyPort":54131,"controlPort":99999}')).toBeNull();
  });

  it("discovers bayclaw-netd in priority order: env -> Resources/bin -> Resources/cli", () => {
    const existing = new Set<string>([
      "/custom/bayclaw-netd",
      "/app/Resources/bin/bayclaw-netd",
      "/app/Resources/cli/bayclaw-netd",
    ]);
    const existsSync = (p: string): boolean => existing.has(p);

    expect(
      resolveNetdBinaryPath({
        env: { BAYCLAW_NETD_BINARY_PATH: "/custom/bayclaw-netd" },
        resourcesDir: "/app/Resources",
        platform: "darwin",
        existsSync,
      }),
    ).toBe("/custom/bayclaw-netd");

    expect(
      resolveNetdBinaryPath({
        env: {},
        resourcesDir: "/app/Resources",
        platform: "darwin",
        existsSync,
      }),
    ).toBe("/app/Resources/bin/bayclaw-netd");

    existing.delete("/app/Resources/bin/bayclaw-netd");
    expect(
      resolveNetdBinaryPath({
        env: {},
        resourcesDir: "/app/Resources",
        platform: "darwin",
        existsSync,
      }),
    ).toBe("/app/Resources/cli/bayclaw-netd");

    expect(
      resolveNetdBinaryPath({
        env: {},
        resourcesDir: "/app/Resources",
        platform: "win32",
        existsSync: (p) => p === join("/app/Resources", "bin", "bayclaw-netd.exe"),
      }),
    ).toBe(join("/app/Resources", "bin", "bayclaw-netd.exe"));
  });
});

describe("createConnectTunnelSocketFactory", () => {
  it("tunnels HTTP requests through a real local HTTP CONNECT proxy and integrates with LocalAiProxy", async () => {
    const upstream = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          path: req.url,
          auth: req.headers.authorization,
        }),
      );
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
    const upstreamPort = (upstream.address() as net.AddressInfo).port;

    const connectProxy = await startConnectProxy({
      allowAuthority: `bayclaw.example.com:${upstreamPort}`,
      upstreamPort,
    });
    cleanups.push(() => connectProxy.close());

    const createConnection = createConnectTunnelSocketFactory(
      connectProxy.port,
      "bayclaw.example.com",
      upstreamPort,
    );

    const localAiProxy = new LocalAiProxy({ caCertPath: null });
    cleanups.push(() => localAiProxy.stop());
    await localAiProxy.start();
    localAiProxy.setUpstreamConfig({
      serverUrl: `http://127.0.0.1:${upstreamPort}`,
      createConnection,
    });
    localAiProxy.setAuthToken("mul_tunnel_pat");

    const response = await new Promise<{ status: number; body: string }>(
      (resolve, reject) => {
        const req = http.request(
          `${localAiProxy.getBaseUrl()}/v1/models`,
          {
            method: "GET",
            headers: {
              Authorization: `Bearer ${localAiProxy.getLocalToken()}`,
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () =>
              resolve({
                status: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString("utf8"),
              }),
            );
          },
        );
        req.on("error", reject);
        req.end();
      },
    );

    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toEqual({
      ok: true,
      path: "/api/ai/v1/models",
      auth: "Bearer mul_tunnel_pat",
    });
    expect(connectProxy.connectRequests).toEqual([
      `bayclaw.example.com:${upstreamPort}`,
    ]);
  });

  it("initiates end-to-end TLS with SNI pinned to canonicalHost when used with https.Agent", async () => {
    let capturedClientHello = Buffer.alloc(0);
    const tlsProbeServer = net.createServer((socket) => {
      socket.once("data", (chunk) => {
        capturedClientHello = Buffer.from(chunk);
        socket.destroy();
      });
    });
    await new Promise<void>((resolve) =>
      tlsProbeServer.listen(0, "127.0.0.1", resolve),
    );
    cleanups.push(
      () => new Promise<void>((resolve) => tlsProbeServer.close(() => resolve())),
    );
    const probePort = (tlsProbeServer.address() as net.AddressInfo).port;

    const connectProxy = await startConnectProxy({
      allowAuthority: "bayclaw.example.com:443",
      upstreamPort: probePort,
    });
    cleanups.push(() => connectProxy.close());

    const agent = new https.Agent({ keepAlive: false, rejectUnauthorized: false });
    agent.createConnection = createConnectTunnelSocketFactory(
      connectProxy.port,
      "bayclaw.example.com",
      443,
    ) as typeof agent.createConnection;

    await new Promise<void>((resolve) => {
      const req = https.request(
        {
          protocol: "https:",
          hostname: "bayclaw.example.com",
          port: 443,
          path: "/api/health",
          method: "GET",
          agent,
        },
        () => resolve(),
      );
      req.on("error", () => resolve());
      req.end();
    });

    expect(connectProxy.connectRequests).toEqual(["bayclaw.example.com:443"]);
    // TLS record header starts with 0x16 (Handshake) 0x03 (TLS major), and carries SNI hostname.
    expect(capturedClientHello[0]).toBe(0x16);
    expect(capturedClientHello.includes(Buffer.from("bayclaw.example.com", "ascii"))).toBe(
      true,
    );
  });

  it("surfaces an error when the CONNECT proxy rejects the target with 403", async () => {
    const connectProxy = await startConnectProxy({
      allowAuthority: "bayclaw.example.com:443",
      upstreamPort: 1,
    });
    cleanups.push(() => connectProxy.close());

    const agent = new http.Agent({ keepAlive: false });
    agent.createConnection = createConnectTunnelSocketFactory(
      connectProxy.port,
      "other.example.com",
      80,
    ) as typeof agent.createConnection;

    await expect(
      new Promise<void>((resolve, reject) => {
        const req = http.request(
          {
            hostname: "other.example.com",
            port: 80,
            path: "/",
            agent,
          },
          () => resolve(),
        );
        req.on("error", reject);
        req.end();
      }),
    ).rejects.toThrow(/HTTP 403/);
  });
});

describe("NetdSupervisor lifecycle, auto-enrollment, revocation, and zero preAuthKey leak", () => {
  it("passes controlToken via env only, enrolls without leaking preAuthKey, revokes/resets on logout, and probes", async () => {
    const spawnedArgs: string[][] = [];
    const spawnedEnvs: Array<Record<string, string | undefined>> = [];
    const controlCalls: NetdControlRequestOptions[] = [];
    const statusHistory: NetworkTransportSnapshot[] = [];
    const proxyReadyEvents: Array<{ proxyPort: number; canonicalHost: string; pacScript: string }> = [];

    let netdEnrolled = false;
    const spawnedChildren: FakeNetdChild[] = [];

    const supervisor = new NetdSupervisor({
      userDataDir: tempDir,
      resourcesDir: tempDir,
      env: { BAYCLAW_NETD_BINARY_PATH: "/fake/bayclaw-netd" },
      fs: {
        existsSync: (p) => p === "/fake/bayclaw-netd",
      },
      generateControlToken: () => "tok_control_secret_256bit",
      generateDeviceKey: () => "dev-uuid-1111-2222",
      pollIntervalMs: 0,
      spawnImpl: (_cmd, args, opts) => {
        spawnedArgs.push(args);
        spawnedEnvs.push((opts.env ?? {}) as Record<string, string | undefined>);
        const child = new FakeNetdChild(7777);
        spawnedChildren.push(child);
        queueMicrotask(() => {
          child.stdout.write('NETD_READY {"proxyPort":54131,');
          child.stdout.write('"controlPort":54132,"stateDir":"/tmp/netd"}\n');
        });
        return child;
      },
      controlRequest: async (req) => {
        controlCalls.push(req);
        if (req.path === "/_local/enroll") {
          netdEnrolled = true;
          return {
            status: 200,
            body: JSON.stringify({
              state: "lan",
              enrolled: true,
              tunnelReady: true,
              relay: "",
              lanBlockedByOSPermission: false,
              canonicalHost: "bayclaw.example.com",
              proxyPort: 54131,
              rttMs: 4,
              lastCheckedAt: "2026-12-06T14:40:00Z",
            }),
          };
        }
        if (req.path === "/_local/reset-tunnel") {
          netdEnrolled = false;
          return {
            status: 200,
            body: JSON.stringify({
              state: "lan",
              enrolled: false,
              tunnelReady: false,
              relay: "",
              lanBlockedByOSPermission: false,
              canonicalHost: "bayclaw.example.com",
              proxyPort: 54131,
              rttMs: 5,
              lastCheckedAt: "2026-12-06T14:41:00Z",
            }),
          };
        }
        if (req.path === "/_local/probe-now") {
          return {
            status: 200,
            body: JSON.stringify({
              state: "tsnet_p2p",
              enrolled: netdEnrolled,
              tunnelReady: true,
              relay: "",
              lanBlockedByOSPermission: true,
              canonicalHost: "bayclaw.example.com",
              proxyPort: 54131,
              rttMs: 28,
              lastCheckedAt: "2026-12-06T14:42:00Z",
            }),
          };
        }
        return {
          status: 200,
          body: JSON.stringify({
            state: "lan",
            enrolled: netdEnrolled,
            tunnelReady: netdEnrolled,
            relay: "",
            lanBlockedByOSPermission: false,
            canonicalHost: "bayclaw.example.com",
            proxyPort: 54131,
            rttMs: 3,
            lastCheckedAt: "2026-12-06T14:39:00Z",
          }),
        };
      },
      onStatusChange: (snap) => statusHistory.push(snap),
      onProxyReady: (evt) => proxyReadyEvents.push(evt),
    });
    cleanups.push(() => supervisor.stop());

    const started = await supervisor.start({
      enabled: true,
      canonicalHost: "bayclaw.example.com",
      lanAddr: "10.0.0.10:13000",
    });

    // Token must be passed strictly in env, never in CLI arguments.
    expect(spawnedArgs[0].join(" ")).not.toContain("tok_control_secret_256bit");
    expect(spawnedEnvs[0].BAYCLAW_NETD_CONTROL_TOKEN).toBe("tok_control_secret_256bit");
    expect(proxyReadyEvents).toHaveLength(1);
    expect(proxyReadyEvents[0].proxyPort).toBe(54131);
    expect(started.state).toBe("lan");
    expect(started.enrolled).toBe(false);

    const createConnection = supervisor.getCreateConnectionForServerUrl("https://bayclaw.example.com");
    expect(createConnection).toBeTypeOf("function");
    expect(supervisor.getCreateConnectionForServerUrl("https://bayclaw.example.com:443/path")).toBe(createConnection);
    expect(supervisor.getCreateConnectionForServerUrl("https://bayclaw.example.com:8443")).not.toBe(createConnection);

    // Loopback proxy endpoint helper file is written with 0600 permissions for Star CLI consumers.
    const proxyEndpointPath = resolveNetdProxyEndpointPath(tempDir);
    const proxyEndpointRaw = JSON.parse(await readFile(proxyEndpointPath, "utf8")) as {
      canonicalHost: string;
      proxyPort: number;
    };
    expect(proxyEndpointRaw.canonicalHost).toBe("bayclaw.example.com");
    expect(proxyEndpointRaw.proxyPort).toBe(54131);
    if (process.platform !== "win32") {
      const endpointStat = await stat(proxyEndpointPath);
      expect(endpointStat.mode & 0o077).toBe(0);
    }

    // Auto-enrollment
    const secretPreAuthKey = "tskey-auth-SUPER-SECRET-ONE-TIME";
    const serverCalls: Array<{ url: string; body?: string; auth?: string }> = [];
    const requestJson = vi.fn(async (url: string, opts: { body?: string; headers?: Record<string, string> }) => {
      serverCalls.push({ url, body: opts.body, auth: opts.headers?.Authorization });
      if (url.endsWith("/api/desktop/tunnel-enroll")) {
        return {
          status: 200,
          body: JSON.stringify({
            enabled: true,
            controlUrl: "https://hs.example.com:9443",
            preAuthKey: secretPreAuthKey,
            hostname: "bc-11112222-33334444",
            canonicalHost: "bayclaw.example.com",
            lanAddr: "10.0.0.10:13000",
            tailnetAddr: "100.64.0.2:13000",
          }),
        };
      }
      return { status: 200, body: JSON.stringify({ revoked_count: 1 }) };
    });

    const enrollResult = await supervisor.enrollIfNeeded({
      serverUrl: "https://bayclaw.example.com",
      pat: "mul_pat_123",
      deviceName: "workstation",
      requestJson,
    });
    expect(enrollResult.ok).toBe(true);
    expect(enrollResult.enrolled).toBe(true);
    expect(serverCalls[0].url).toBe("https://bayclaw.example.com/api/desktop/tunnel-enroll");
    expect(serverCalls[0].auth).toBe("Bearer mul_pat_123");
    expect(JSON.parse(serverCalls[0].body ?? "{}")).toMatchObject({
      device_key: "dev-uuid-1111-2222",
      device_name: "workstation",
    });

    const localEnrollCall = controlCalls.find((c) => c.path === "/_local/enroll");
    expect(localEnrollCall?.token).toBe("tok_control_secret_256bit");
    expect(JSON.parse(localEnrollCall?.body ?? "{}")).toMatchObject({
      controlUrl: "https://hs.example.com:9443",
      preAuthKey: secretPreAuthKey,
      hostname: "bc-11112222-33334444",
      tailnetAddr: "100.64.0.2:13000",
    });

    // Zero preAuthKey leak in snapshots or any file under userDataDir.
    expect(JSON.stringify(supervisor.getSnapshot())).not.toContain(secretPreAuthKey);
    expect(JSON.stringify(statusHistory)).not.toContain(secretPreAuthKey);
    const files = await readdir(tempDir);
    for (const file of files) {
      const full = join(tempDir, file);
      const info = await stat(full);
      if (info.isFile()) {
        expect(await readFile(full, "utf8")).not.toContain(secretPreAuthKey);
      }
    }

    // Device key persisted with 0600 and stable across reads.
    const keyFileStat = await stat(tunnelDeviceKeyPath(tempDir));
    expect(keyFileStat.mode & 0o777).toBe(0o600);
    expect(await loadOrCreateTunnelDeviceKey(tempDir)).toBe("dev-uuid-1111-2222");

    // Second enrollIfNeeded is a no-op once enrolled.
    const secondEnroll = await supervisor.enrollIfNeeded({
      serverUrl: "https://bayclaw.example.com",
      pat: "mul_pat_123",
      deviceName: "workstation",
      requestJson,
    });
    expect(secondEnroll.skipped).toBe(true);
    expect(serverCalls).toHaveLength(1);

    // probeNow refreshes state including macOS LNP permission flag.
    const probed = await supervisor.probeNow();
    expect(probed.state).toBe("tsnet_p2p");
    expect(probed.lanBlockedByOSPermission).toBe(true);

    // Logout revocation + local reset.
    const resetSnap = await supervisor.revokeAndReset({
      serverUrl: "https://bayclaw.example.com",
      pat: "mul_pat_123",
      requestJson,
    });
    expect(serverCalls[1].url).toBe("https://bayclaw.example.com/api/desktop/tunnel-revoke");
    expect(controlCalls.some((c) => c.path === "/_local/reset-tunnel")).toBe(true);
    expect(resetSnap.enrolled).toBe(false);
    expect(resetSnap.tunnelReady).toBe(false);

    // Graceful shutdown sends SIGTERM.
    const activeChild = spawnedChildren[0];
    expect(activeChild).toBeDefined();
    const stopPromise = supervisor.stop();
    queueMicrotask(() => activeChild?.exitWith(0));
    await stopPromise;
    expect(activeChild?.killedSignals).toContain("SIGTERM");

    // Restarting netd on the same proxy port invalidates the cached socket factory
    // so LocalAiProxy retires stale keep-alive sockets bound to the prior child.
    await supervisor.start({
      enabled: true,
      canonicalHost: "bayclaw.example.com",
      lanAddr: "10.0.0.10:13000",
    });
    const restartedCreateConnection = supervisor.getCreateConnectionForServerUrl("https://bayclaw.example.com");
    expect(restartedCreateConnection).toBeTypeOf("function");
    expect(restartedCreateConnection).not.toBe(createConnection);

    const restartedChild = spawnedChildren[1];
    const secondStopPromise = supervisor.stop();
    queueMicrotask(() => restartedChild?.exitWith(0));
    await secondStopPromise;
  });

  it("caps consecutive crash restarts at 5 and enters error state without an infinite loop", async () => {
    vi.useFakeTimers();
    let spawnCount = 0;

    const supervisor = new NetdSupervisor({
      userDataDir: tempDir,
      resourcesDir: tempDir,
      env: { BAYCLAW_NETD_BINARY_PATH: "/fake/bayclaw-netd" },
      fs: {
        existsSync: (p) => p === "/fake/bayclaw-netd",
        mkdir: async () => undefined,
      },
      maxConsecutiveRestarts: 5,
      baseRestartDelayMs: 100,
      maxRestartDelayMs: 1000,
      pollIntervalMs: 0,
      spawnImpl: () => {
        spawnCount += 1;
        const child = new FakeNetdChild(8000 + spawnCount);
        queueMicrotask(() => child.exitWith(1));
        return child;
      },
    });
    cleanups.push(() => supervisor.stop());

    await supervisor.start({
      enabled: true,
      canonicalHost: "bayclaw.example.com",
    });

    // Advance timers well beyond 5 exponential backoff attempts.
    for (let i = 0; i < 10; i += 1) {
      await vi.advanceTimersByTimeAsync(2000);
    }

    // 1 initial launch + 5 retries = 6 spawns total, then stops in error state.
    expect(spawnCount).toBe(6);
    expect(supervisor.getSnapshot().state).toBe("error");
    expect(supervisor.getSnapshot().error).toContain("5");
  });

  it("refuses reading or writing tunnel-device-key.json through a symlink", async () => {
    const outsideFile = join(tempDir, "outside.json");
    await writeFile(outsideFile, '{"deviceKey":"evil"}', "utf8");
    await symlink(outsideFile, tunnelDeviceKeyPath(tempDir));

    await expect(loadOrCreateTunnelDeviceKey(tempDir)).rejects.toThrow(/symlink/i);
  });
});

describe("DERP relay background download throttling", () => {
  it("skips silent background Star runtime auto-updates on tsnet_derp while allowing lan and tsnet_p2p", () => {
    expect(shouldSkipBackgroundLargeDownload("tsnet_derp")).toBe(true);
    expect(shouldSkipBackgroundLargeDownload("lan")).toBe(false);
    expect(shouldSkipBackgroundLargeDownload("tsnet_p2p")).toBe(false);
    expect(shouldSkipBackgroundLargeDownload("disabled")).toBe(false);

    const base = {
      starEnabled: true,
      mode: "local" as const,
      autoUpdate: true,
      currentlyInstalled: true,
      checkStatus: "update-available" as const,
      installInProgress: false,
    };
    expect(shouldAutoUpdateStarRuntime({ ...base, networkState: "tsnet_derp" })).toBe(
      false,
    );
    expect(shouldAutoUpdateStarRuntime({ ...base, networkState: "lan" })).toBe(true);
    expect(shouldAutoUpdateStarRuntime({ ...base, networkState: "tsnet_p2p" })).toBe(
      true,
    );
  });
});

describe("external-tunnel NAS graceful degradation", () => {
  it("returns friendly Chinese guidance without attempting SMB mount on macOS when unmounted over tsnet", async () => {
    const mountSmbRoot = vi.fn(async () => undefined);
    const deps: Partial<NasPathDeps> = {
      platform: "darwin",
      listMounts: async () => "/dev/disk1 on / (apfs, local)\n",
      mountSmbRoot,
      realpath: async () => {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
    };

    for (const networkState of ["tsnet_p2p", "tsnet_derp"] as const) {
      const result = await openNasPathSafely(
        "/Volumes/TeamSpace/Docs/spec.pdf",
        {
          source: "protocol",
          trustedHost: "nas.example.internal",
          networkState,
        },
        deps,
      );
      expect(result).toEqual({
        ok: false,
        reason: "not_found",
        error: EXTERNAL_TUNNEL_NAS_UNAVAILABLE_MESSAGE,
      });
    }
    expect(mountSmbRoot).not.toHaveBeenCalled();
  });

  it("returns the same Chinese degradation guidance on Windows for unreachable UNC shares over tsnet", async () => {
    const result = await openNasPathSafely(
      "\\\\nas.example.internal\\TeamSpace\\Docs",
      {
        source: "ipc",
        trustedHost: "nas.example.internal",
        networkState: "tsnet_derp",
      },
      {
        platform: "win32",
        realpath: async () => {
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
      },
    );
    expect(result).toEqual({
      ok: false,
      reason: "not_found",
      error: EXTERNAL_TUNNEL_NAS_UNAVAILABLE_MESSAGE,
    });
  });

  it("still opens plain local POSIX paths over tsnet", async () => {
    const openPath = vi.fn(async () => "");
    const result = await openNasPathSafely(
      "/Users/tester/Documents/project",
      {
        source: "ipc",
        trustedHost: "",
        networkState: "tsnet_derp",
      },
      {
        platform: "darwin",
        realpath: async (p) => p,
        stat: async () => ({ isDirectory: () => true }),
        openPath,
      },
    );
    expect(result).toEqual({ ok: true, action: "opened" });
    expect(openPath).toHaveBeenCalledWith("/Users/tester/Documents/project");
  });
});

describe("offline cache tolerance and off-site bootstrap auth", () => {
  const baseConfig: ShellConfig = {
    serverUrl: "https://bayclaw.example.com",
    allowSelfSignedCert: false,
    star: { enabled: true, mode: "local", defaultLanding: "star" },
  };

  it("unlocks local Star access offline when a valid non-expired unified-auth cache exists", () => {
    const now = new Date("2026-12-06T12:00:00Z");

    expect(
      shouldAllowOfflineStarAccess({
        config: baseConfig,
        hasAuthCookie: false,
        networkState: "offline",
        cachedAuth: {
          serverUrl: "https://bayclaw.example.com",
          hasUser: true,
          tokenExpiresAt: "2027-01-01T00:00:00Z",
        },
        now,
      }),
    ).toBe(true);

    // Must not bypass login gate when online, expired, explicitly signed out, or different server.
    expect(
      shouldAllowOfflineStarAccess({
        config: baseConfig,
        hasAuthCookie: false,
        networkState: "lan",
        cachedAuth: {
          serverUrl: "https://bayclaw.example.com",
          hasUser: true,
          tokenExpiresAt: "2027-01-01T00:00:00Z",
        },
        now,
      }),
    ).toBe(false);

    expect(
      shouldAllowOfflineStarAccess({
        config: baseConfig,
        hasAuthCookie: false,
        networkState: "offline",
        cachedAuth: {
          serverUrl: "https://bayclaw.example.com",
          hasUser: true,
          tokenExpiresAt: "2026-12-01T00:00:00Z",
        },
        now,
      }),
    ).toBe(false);

    expect(
      shouldAllowOfflineStarAccess({
        config: baseConfig,
        hasAuthCookie: false,
        networkState: "offline",
        cachedAuth: {
          serverUrl: "https://bayclaw.example.com",
          hasUser: true,
          tokenExpiresAt: "2027-01-01T00:00:00Z",
          explicitlySignedOut: true,
        },
        now,
      }),
    ).toBe(false);
  });

  it("preserves cached UnifiedAuthManager state when offline instead of clearing it", async () => {
    const homeDir = join(tempDir, "home");
    const userDataDir = join(tempDir, "userData");
    await writeUnifiedCliCredentials({
      profileName: "star-local",
      serverUrl: "https://bayclaw.example.com",
      token: "mul_offline_cached_pat",
      workspaceId: "ws-1",
      deviceName: "laptop",
      homeDir,
    });
    await writeUnifiedAuthState(userDataDir, {
      user: { id: "u-1", name: "Alice", email: "alice@example.com" },
      workspaces: [{ id: "ws-1", name: "Team", slug: "team" }],
      activeWorkspaceId: "ws-1",
      profileName: "star-local",
      patId: "pat-1",
      patSha256: "abc",
      globalManagedTokenSha256: null,
      tokenExpiresAt: "2027-01-01T00:00:00Z",
      lastSyncedAt: "2026-12-06T00:00:00Z",
      serverUrl: "https://bayclaw.example.com",
    });

    const manager = new UnifiedAuthManager({
      serverUrl: "https://bayclaw.example.com",
      profileName: "star-local",
      deviceName: "laptop",
      userDataDir,
      homeDir,
      allowSelfSignedCert: false,
      requestJson: vi.fn(async () => ({ status: 503, body: "" })),
      getCookies: async () => [],
      isOffline: () => true,
    });

    const snapshot = await manager.syncFromSession();
    expect(snapshot.status).toBe("signed_in");
    expect(snapshot.user?.email).toBe("alice@example.com");
    expect(await manager.getActivePat()).toBe("mul_offline_cached_pat");
  });

  it("selects bootstrapAuthUrl only when tunnel enabled, unenrolled, offline, and signed out", () => {
    const tunnel = {
      enabled: true,
      canonicalHost: "bayclaw.example.com",
      bootstrapAuthUrl: "https://auth.example.com:9443/",
    };
    expect(
      shouldUseBootstrapAuth({
        tunnel,
        networkSnapshot: { state: "offline", enrolled: false },
        isSignedIn: false,
      }),
    ).toBe("https://auth.example.com:9443");

    expect(
      shouldUseBootstrapAuth({
        tunnel,
        networkSnapshot: { state: "offline", enrolled: true },
        isSignedIn: false,
      }),
    ).toBeNull();
    expect(
      shouldUseBootstrapAuth({
        tunnel,
        networkSnapshot: { state: "lan", enrolled: false },
        isSignedIn: false,
      }),
    ).toBeNull();
    expect(
      shouldUseBootstrapAuth({
        tunnel,
        networkSnapshot: { state: "offline", enrolled: false },
        isSignedIn: true,
      }),
    ).toBeNull();
  });
});

describe("electron-net multi-partition PAC synchronization", () => {
  it("applies and updates PAC across strict and all insecure memory partitions", async () => {
    const sessions = new Map<
      string,
      {
        setCertificateVerifyProc: ReturnType<typeof vi.fn>;
        setProxy: ReturnType<typeof vi.fn>;
      }
    >();

    const fromPartition = vi.fn((partition: string) => {
      let ses = sessions.get(partition);
      if (!ses) {
        ses = {
          setCertificateVerifyProc: vi.fn(),
          setProxy: vi.fn(async () => undefined),
        };
        sessions.set(partition, ses);
      }
      return ses;
    });

    const api = {
      net: {
        request: () => {
          const emitter = new EventEmitter() as EventEmitter & {
            end: () => void;
            abort: () => void;
          };
          emitter.end = () => {
            queueMicrotask(() => {
              const res = new EventEmitter() as EventEmitter & {
                statusCode: number;
                headers: Record<string, string>;
              };
              res.statusCode = 200;
              res.headers = {};
              emitter.emit("response", res);
              res.emit("data", Buffer.from('{"ok":true}'));
              res.emit("end");
            });
          };
          emitter.abort = vi.fn();
          return emitter;
        },
      },
      session: { fromPartition },
    } as unknown as ElectronNetApi;

    let activeProxy: ElectronNetProxyConfig = {
      mode: "pac_script",
      pacScript: buildCanonicalHostPacScript("bayclaw.example.com", 54131),
    };

    const transport = createElectronNetTransport(api, {
      getProxyConfig: () => activeProxy,
    });

    // Touch strict partition and two distinct insecure host partitions.
    await transport.fetchText("https://bayclaw.example.com/api/health", {
      maxBytes: 1024,
      timeoutMs: 2000,
      allowSelfSignedCert: false,
      expectedHost: "bayclaw.example.com",
    });
    await transport.fetchText("https://bayclaw.example.com/api/config", {
      maxBytes: 1024,
      timeoutMs: 2000,
      allowSelfSignedCert: true,
      expectedHost: "bayclaw.example.com",
    });
    await transport.fetchText("https://alt.example.com/api/config", {
      maxBytes: 1024,
      timeoutMs: 2000,
      allowSelfSignedCert: true,
      expectedHost: "alt.example.com",
    });

    expect(sessions.has("bayclaw-net-strict")).toBe(true);
    expect(sessions.has("bayclaw-net-insecure:bayclaw.example.com")).toBe(true);
    expect(sessions.has("bayclaw-net-insecure:alt.example.com")).toBe(true);

    for (const ses of sessions.values()) {
      expect(ses.setProxy).toHaveBeenCalledWith(activeProxy);
    }

    // Rotate PAC port and verify reapplyProxy updates every partition.
    activeProxy = {
      mode: "pac_script",
      pacScript: buildCanonicalHostPacScript("bayclaw.example.com", 55555),
    };
    await transport.reapplyProxy();

    for (const ses of sessions.values()) {
      expect(ses.setProxy).toHaveBeenLastCalledWith(activeProxy);
    }

    // Switch back to direct mode when tunnel is disabled.
    activeProxy = { mode: "direct" };
    await transport.reapplyProxy();
    for (const ses of sessions.values()) {
      expect(ses.setProxy).toHaveBeenLastCalledWith({ mode: "direct" });
    }
  });
});

describe("setup-page tunnel section", () => {
  it("renders tunnel status and config controls with formal Chinese copy", () => {
    const html = renderSetupPageHtml();
    expect(html).toContain("启用 App 内无感内外网切换");
    expect(html).toContain('id="tunnel-enabled"');
    expect(html).toContain('id="tunnel-canonical-host"');
    expect(html).toContain('id="tunnel-lan-addr"');
    expect(html).toContain('id="tunnel-bootstrap-url"');
    expect(html).toContain('id="tunnel-probe"');
    expect(html).toContain("getNetworkStatus");
    expect(html).toContain("probeNetwork");
    expect(html).toContain("onNetworkStatusChanged");
    expect(html).toContain(
      "本地网络权限未开启，请在系统设置 → 隐私与安全性 → 本地网络中允许 BayClaw。",
    );
  });
});
