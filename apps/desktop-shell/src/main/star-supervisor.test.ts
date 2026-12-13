// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { spawn as nodeSpawn } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import type { StarConfig } from "../shared/types";
import {
  DEFAULT_GATEWAY_PORT,
  DEFAULT_HANDSHAKE_TIMEOUT_MS,
  DEFAULT_HEALTH_TIMEOUT_MS,
  DEFAULT_WIN32_GATEWAY_TIMEOUT_MS,
  DEFAULT_WIN32_HANDSHAKE_TIMEOUT_MS,
  DEFAULT_WIN32_HEALTH_TIMEOUT_MS,
  DEFAULT_WORKBENCH_PORT,
  STAR_MANAGED_PIDS_FILE,
  StarSupervisor,
  buildNativeConsoleUrl,
  buildStarChildEnv,
  buildStarSpawnPlans,
  bayclawAliasOrigins,
  bayclawNavigationPath,
  decideStarNavigation,
  detectExistingHelixHelm,
  ensureManagedOpenClawBootstrapConfig,
  forceKillProcessTree,
  generateHostAuthToken,
  isTrustedStarOrigin,
  readStarPorts,
  requestHostHandshake,
  resolveManagedStarDir,
  resolveManagedStarRuntime,
  validateNativeConsoleRoute,
  waitForStarHealth,
  writeHostAuthToken,
  type StarChildProcess,
  type StarFetch,
  type StarStatLike,
  type StarSupervisorFs,
} from "./star-supervisor";

function stat(kind: "file" | "dir" | "symlink"): StarStatLike {
  return {
    isFile: () => kind === "file",
    isDirectory: () => kind === "dir",
    isSymbolicLink: () => kind === "symlink",
  };
}

function fakeFs(options: {
  files?: Record<string, string>;
  paths?: Record<string, "file" | "dir" | "symlink">;
  writeError?: Error;
} = {}): StarSupervisorFs & { writes: Array<{ path: string; mode?: number }> } {
  const paths = options.paths ?? {};
  const files = { ...options.files };
  const writes: Array<{ path: string; mode?: number }> = [];
  return {
    writes,
    async readFile(path) {
      if (path in files) return files[path] as string;
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    },
    async writeFile(path, data, writeOptions) {
      if (options.writeError) throw options.writeError;
      files[path] = data;
      writes.push({ path, ...(writeOptions.mode ? { mode: writeOptions.mode } : {}) });
    },
    async mkdir() {
      return undefined;
    },
    async rename(oldPath, newPath) {
      files[newPath] = files[oldPath] as string;
      delete files[oldPath];
    },
    async unlink(path) {
      delete files[path];
    },
    async lstat(path) {
      const kind = paths[path] ?? (path in files ? "file" : undefined);
      if (!kind) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return stat(kind);
    },
  };
}

function jsonFetch(status = 200, body: unknown = {}): StarFetch {
  return vi.fn(async () => ({
    status,
    headers: { get: () => null, getSetCookie: () => [] },
    json: async () => body,
    text: async () => JSON.stringify(body),
  }));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function fakeChild(pid: number, onKill?: (signal?: string) => void): StarChildProcess {
  return {
    pid,
    exitCode: null,
    kill(signal) {
      onKill?.(typeof signal === "string" ? signal : undefined);
      return true;
    },
    once() {
      return undefined;
    },
  };
}

function runtimePaths(dir: string): Record<string, "file"> {
  return {
    [`${dir}/current/node`]: "file",
    [`${dir}/current/openclaw`]: "file",
    [`${dir}/current/workbench`]: "file",
  };
}

describe("isTrustedStarOrigin", () => {
  const origins = ["http://127.0.0.1:4317", "http://127.0.0.1:19889"];

  it("accepts exact loopback origins with paths", () => {
    expect(isTrustedStarOrigin("http://127.0.0.1:4317/login", origins)).toBe(true);
    expect(isTrustedStarOrigin("http://127.0.0.1:19889/api/native/navigation", origins)).toBe(true);
  });

  it("rejects localhost, foreign hosts, and dangerous schemes", () => {
    expect(isTrustedStarOrigin("http://localhost:4317/login", origins)).toBe(false);
    expect(isTrustedStarOrigin("http://127.0.0.1:5000/login", origins)).toBe(false);
    expect(isTrustedStarOrigin("https://127.0.0.1:4317/login", origins)).toBe(false);
    expect(isTrustedStarOrigin("file:///etc/passwd", origins)).toBe(false);
    expect(isTrustedStarOrigin("javascript:alert(1)", origins)).toBe(false);
    expect(isTrustedStarOrigin("not a url", origins)).toBe(false);
  });

  it("accepts the exact remote Star origin", () => {
    expect(isTrustedStarOrigin("https://star.example.com/x", ["https://star.example.com"])).toBe(
      true,
    );
    expect(isTrustedStarOrigin("https://evil.example.com/x", ["https://star.example.com"])).toBe(
      false,
    );
  });
});

describe("decideStarNavigation", () => {
  const options = {
    starOrigins: ["http://127.0.0.1:4317"],
    bayclawServerUrl: "https://bayclaw.example.com",
  };

  it("keeps Star loopback pages in the Star view", () => {
    expect(decideStarNavigation("http://127.0.0.1:4317/chat", options)).toBe("allow");
  });

  it("switches to BayClaw for the configured server origin", () => {
    expect(
      decideStarNavigation("https://bayclaw.example.com/team/cockpit", options),
    ).toBe("switch-to-bayclaw");
  });

  it("sends other web URLs to the OS and blocks everything else", () => {
    expect(decideStarNavigation("https://docs.example.com/x", options)).toBe("external");
    expect(decideStarNavigation("file:///etc/passwd", options)).toBe("block");
    expect(decideStarNavigation("javascript:alert(1)", options)).toBe("block");
  });

  it("switches to BayClaw for the LAN address and canonical host of the same server", () => {
    const withAliases = {
      ...options,
      bayclawServerUrl: "https://team.example.com",
      bayclawAliasOrigins: bayclawAliasOrigins({
        canonicalHost: "bayclaw.example.com",
        lanAddr: "10.0.0.10:13000",
      }),
    };
    for (const url of [
      "https://team.example.com/acme/issues/MUL-1",
      "https://10.0.0.10:13000/acme/issues/MUL-1",
      "http://10.0.0.10:13000/acme",
      "https://bayclaw.example.com/acme/inbox",
    ]) {
      expect(decideStarNavigation(url, withAliases)).toBe("switch-to-bayclaw");
    }
    for (const url of [
      "https://10.0.0.10:13001/acme",
      "https://10.0.0.11:13000/acme",
      "https://10.0.0.10:13000@evil.example.com/acme",
      "https://bayclaw.example.com.evil.example.com/acme",
    ]) {
      expect(decideStarNavigation(url, withAliases)).toBe("external");
    }
  });
});

describe("bayclawAliasOrigins", () => {
  it("builds both schemes for a bare host and host:port", () => {
    expect(
      bayclawAliasOrigins({ canonicalHost: "BayClaw.Example.com", lanAddr: " 10.0.0.10:13000 " }),
    ).toEqual([
      "https://bayclaw.example.com",
      "http://bayclaw.example.com",
      "https://10.0.0.10:13000",
      "http://10.0.0.10:13000",
    ]);
  });

  it("ignores missing hosts and anything that is not a bare host", () => {
    expect(bayclawAliasOrigins(undefined)).toEqual([]);
    expect(
      bayclawAliasOrigins({ canonicalHost: "evil.example.com/path", lanAddr: "user@10.0.0.10:13000" }),
    ).toEqual([]);
    expect(bayclawAliasOrigins({ canonicalHost: "  ", lanAddr: "a b" })).toEqual([]);
  });
});

describe("bayclawNavigationPath", () => {
  it("keeps the path, query and hash and drops the origin", () => {
    expect(bayclawNavigationPath("https://10.0.0.10:13000/acme/issues/MUL-1?tab=activity#c9")).toBe(
      "/acme/issues/MUL-1?tab=activity#c9",
    );
    expect(bayclawNavigationPath("not a url")).toBeNull();
  });
});

describe("host auth token", () => {
  it("generates 32-byte base64url tokens", () => {
    const token = generateHostAuthToken(() => Buffer.alloc(32, 0xfb));
    expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(token).not.toContain("=");
    expect(generateHostAuthToken()).toHaveLength(43);
  });

  it("writes a 0600 file atomically", async () => {
    const io = fakeFs();
    const target = await writeHostAuthToken("/tmp/star/private", "secret-token", io);
    expect(target).toBe("/tmp/star/private/desktop-host-token");
    expect(io.writes).toHaveLength(1);
    expect(io.writes[0]?.mode).toBe(0o600);
  });

  it("refuses a symlinked token destination", async () => {
    const io = fakeFs({
      paths: { "/tmp/star/private/desktop-host-token": "symlink" },
    });
    await expect(
      writeHostAuthToken("/tmp/star/private", "secret-token", io),
    ).rejects.toThrow(/symlink/);
  });

  it("rejects an empty or control-character token", async () => {
    await expect(writeHostAuthToken("/tmp/star", "", fakeFs())).rejects.toThrow();
    await expect(
      writeHostAuthToken("/tmp/star", "bad\u0000token", fakeFs()),
    ).rejects.toThrow();
  });
});

describe("requestHostHandshake", () => {
  const owner = { userId: "user-1", email: "ada@example.com", displayName: "Ada" };

  it.each([
    ["darwin", 30_000], ["win32", 60_000],
  ] as const)("allows a slow dashboard launch on %s", async (platform, launchMs) => {
    vi.useFakeTimers();
    vi.stubGlobal("process", Object.create(process, { platform: { value: platform } }));
    try {
      const origin = "http://127.0.0.1:4317";
      const fetchImpl: StarFetch = async () => {
        await new Promise((resolve) => setTimeout(resolve, launchMs));
        return { status: 200, json: async () => ({ star_ui_url: origin + "/star/" }) };
      };
      const response = requestHostHandshake(origin, "token", fetchImpl, undefined, owner);
      await vi.advanceTimersByTimeAsync(launchMs);
      await expect(response).resolves.toMatchObject({ ok: true, starUiUrl: origin + "/star/" });
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("returns the browser URL and cookies on success", async () => {
    const fetchImpl: StarFetch = vi.fn(async (_url, init) => {
      expect(init?.headers?.Origin).toBe("http://127.0.0.1:4317");
      expect(init?.headers?.["X-HelixHelm-Host-Token"]).toBe("token");
      return {
        status: 200,
        headers: {
          get: () => null,
          getSetCookie: () => ["helixhelm_local_auth=abc"],
        },
        json: async () => ({ browserUrl: "/dashboard" }),
      };
    });
    const result = await requestHostHandshake("http://127.0.0.1:4317", "token", fetchImpl);
    expect(result).toEqual({
      ok: true,
      browserUrl: "http://127.0.0.1:4317/dashboard",
      setCookies: ["helixhelm_local_auth=abc"],
    });
  });

  it("maps HTTP failure statuses to safe fallback reasons", async () => {
    const cases = [
      { status: 400, reason: "invalid_identity" },
      { status: 401, reason: "unauthorized" },
      { status: 403, reason: "unauthorized" },
      { status: 404, reason: "unsupported" },
      { status: 429, reason: "busy" },
      { status: 503, reason: "gateway" },
      { status: 500, reason: "unknown" },
      { status: 502, reason: "unknown" },
    ] as const;
    for (const { status, reason } of cases) {
      const result = await requestHostHandshake(
        "http://127.0.0.1:4317",
        "token",
        jsonFetch(status, { error: "secret raw detail" }),
      );
      expect(result).toEqual({ ok: false, fallbackToLogin: true, reason });
    }
  });

  it("prefers the snake_case browser_url real HelixHelm returns", async () => {
    const fetchImpl: StarFetch = vi.fn(async () => ({
      status: 200,
      headers: { get: () => null, getSetCookie: () => [] },
      json: async () => ({ browser_url: "/workspace/home" }),
    }));
    const result = await requestHostHandshake("http://127.0.0.1:4317", "token", fetchImpl);
    expect(result).toEqual({
      ok: true,
      browserUrl: "http://127.0.0.1:4317/workspace/home",
      setCookies: [],
    });
  });

  it("falls back when the network fails, the origin is invalid, or the token is absent", async () => {
    const failing: StarFetch = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });
    expect(
      await requestHostHandshake("http://127.0.0.1:4317", "token", failing),
    ).toEqual({ ok: false, fallbackToLogin: true, reason: "network" });
    expect(
      await requestHostHandshake("file:///tmp", "token", jsonFetch()),
    ).toEqual({ ok: false, fallbackToLogin: true, reason: "unavailable" });
    expect(
      await requestHostHandshake("http://127.0.0.1:4317", "", jsonFetch()),
    ).toEqual({ ok: false, fallbackToLogin: true, reason: "missing_token" });
    expect(
      await requestHostHandshake("http://127.0.0.1:4317", "   ", jsonFetch()),
    ).toEqual({ ok: false, fallbackToLogin: true, reason: "missing_token" });
  });

  it("sends the unified owner identity when supplied", async () => {
    const fetchImpl = vi.fn(async (_url, init) => {
      expect(JSON.parse(init?.body ?? "{}")).toEqual({
        owner_identity: {
          user_id: "user-1",
          email: "ada@example.com",
          display_name: "Ada Lovelace",
        },
      });
      return {
        status: 200,
        headers: { get: () => null, getSetCookie: () => [] },
        json: async () => ({ browser_url: "/home" }),
      };
    });
    await requestHostHandshake(
      "http://127.0.0.1:4317",
      "token",
      fetchImpl,
      5000,
      { userId: "user-1", email: "ada@example.com", displayName: "Ada Lovelace" },
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("returns starUiUrl when star_ui_url or starUiUrl resolves to loopback HTTP", async () => {
    const relativeFetch: StarFetch = vi.fn(async () => ({
      status: 200,
      headers: { get: () => null, getSetCookie: () => ["helixhelm_local_auth=xyz"] },
      json: async () => ({
        browser_url: "/#token=abc",
        star_ui_url: "/star#token=abc",
      }),
    }));
    expect(
      await requestHostHandshake("http://127.0.0.1:4317", "token", relativeFetch),
    ).toEqual({
      ok: true,
      browserUrl: "http://127.0.0.1:4317/#token=abc",
      starUiUrl: "http://127.0.0.1:4317/star#token=abc",
      setCookies: ["helixhelm_local_auth=xyz"],
    });

    const camelFetch: StarFetch = vi.fn(async () => ({
      status: 200,
      headers: { get: () => null, getSetCookie: () => [] },
      json: async () => ({
        browserUrl: "/chat",
        starUiUrl: "http://localhost:4317/star",
      }),
    }));
    expect(
      await requestHostHandshake("http://127.0.0.1:4317", "token", camelFetch),
    ).toEqual({
      ok: true,
      browserUrl: "http://127.0.0.1:4317/chat",
      starUiUrl: "http://localhost:4317/star",
      setCookies: [],
    });
  });

  it("omits starUiUrl when star_ui_url points to a non-loopback or non-http origin", async () => {
    for (const badUrl of [
      "https://evil.example.com/star",
      "http://192.168.1.10:4317/star",
      "https://127.0.0.1:4317/star",
      "javascript:alert(1)",
      "//evil.example.com/star",
    ]) {
      const fetchImpl: StarFetch = vi.fn(async () => ({
        status: 200,
        headers: { get: () => null, getSetCookie: () => [] },
        json: async () => ({ browser_url: "/chat", star_ui_url: badUrl }),
      }));
      const result = await requestHostHandshake("http://127.0.0.1:4317", "token", fetchImpl);
      expect(result).toEqual({
        ok: true,
        browserUrl: "http://127.0.0.1:4317/chat",
        setCookies: [],
      });
      expect("starUiUrl" in result).toBe(false);
    }
  });

  it.each([
    { owner_identity_synced: false }, { ownerIdentitySynced: false },
  ])("preserves an explicit negative identity acknowledgement in %o", async (ack) => {
    const fetchImpl = jsonFetch(200, { browser_url: "/home", ...ack });
    await expect(requestHostHandshake("http://127.0.0.1:4317", "token", fetchImpl, 5000, owner))
      .resolves.toMatchObject({ ok: true, ownerIdentitySynced: false });
  });

  it("accepts a legacy URL or session cookie and rejects malformed successes", async () => {
    const request = (body: unknown) => requestHostHandshake(
      "http://127.0.0.1:4317", "token", jsonFetch(200, body), 5000, owner,
    );
    await expect(request({ browser_url: "/home", account_initialized: false }))
      .resolves.toEqual({ ok: true, browserUrl: "http://127.0.0.1:4317/home", setCookies: [] });
    await expect(request({ setCookies: ["helixhelm_local_auth=legacy"] }))
      .resolves.toMatchObject({ ok: true, setCookies: ["helixhelm_local_auth=legacy"] });
    await expect(request({ browser_url: "/home", account_initialized: true }))
      .resolves.toMatchObject({ ok: false, reason: "cookies" });
    for (const body of [
      null, [], {}, { ok: true }, { ok: false, browser_url: "/home" },
      { browser_url: "/home", owner_identity_synced: "yes" },
      { browser_url: "/home", owner_identity_synced: null },
    ]) {
      await expect(request(body)).resolves.toMatchObject({ ok: false, reason: "invalid_response" });
    }
  });

  it("distinguishes a stalled fetch or body from shutdown", async () => {
    vi.useFakeTimers();
    try {
      const stalled = () => new Promise<never>(() => undefined);
      const controller = new AbortController();
      const request = (fetchImpl: StarFetch, signal?: AbortSignal) =>
        requestHostHandshake("http://127.0.0.1:4317", "token", fetchImpl, 100, owner, signal);
      const fetchTimeout = request(stalled);
      const bodyTimeout = request(async () => ({ status: 200, json: stalled }));
      const stopped = request(stalled, controller.signal);
      controller.abort();
      await vi.advanceTimersByTimeAsync(100);
      await expect(stopped).resolves.toMatchObject({ ok: false, reason: "unavailable" });
      await expect(fetchTimeout).resolves.toMatchObject({ ok: false, reason: "timeout" });
      await expect(bodyTimeout).resolves.toMatchObject({ ok: false, reason: "timeout" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("validateNativeConsoleRoute & buildNativeConsoleUrl", () => {
  it("accepts clean relative OpenClaw native console paths and preserves hash tokens", () => {
    for (const route of ["/settings", "/channels", "/plugins", "/skills", "/cron", "/systems", "/usage", "/"]) {
      expect(validateNativeConsoleRoute(route)).toEqual({ ok: true, route });
    }
    expect(validateNativeConsoleRoute(undefined)).toEqual({ ok: true, route: null });
    expect(
      buildNativeConsoleUrl("http://127.0.0.1:4317/#token=secret123", "/settings"),
    ).toBe("http://127.0.0.1:4317/settings#token=secret123");
    expect(
      buildNativeConsoleUrl("http://localhost:4317/chat?tab=1#token=abc", "/plugins"),
    ).toBe("http://localhost:4317/plugins?tab=1#token=abc");
    expect(
      buildNativeConsoleUrl("http://127.0.0.1:4317/#token=secret123"),
    ).toBe("http://127.0.0.1:4317/#token=secret123");
  });

  it("rejects protocols, hosts, backslashes, traversal, query/hash overrides, and non-loopback bases", () => {
    for (const badRoute of [
      "https://evil.example.com/settings",
      "//evil.example.com/settings",
      "/settings/../etc",
      "/settings\\foo",
      "settings",
      "/settings#hijack",
      "/settings?override=1",
      "/settings//double",
    ]) {
      expect(validateNativeConsoleRoute(badRoute).ok).toBe(false);
      expect(buildNativeConsoleUrl("http://127.0.0.1:4317/#token=abc", badRoute)).toBeNull();
    }
    expect(buildNativeConsoleUrl("https://evil.example.com/#token=abc", "/settings")).toBeNull();
  });
});

describe("detectExistingHelixHelm", () => {
  const dir = "/Users/example/Library/Application Support/HelixHelm";

  it("reads current.json and ports.json and probes health", async () => {
    const io = fakeFs({
      files: {
        [`${dir}/current.json`]: JSON.stringify({
          instanceId: "inst-1",
          version: "0.1.9",
          workbenchPort: 4400,
        }),
        [`${dir}/config/ports.json`]: JSON.stringify({ workbench: 4401, gateway: 19999 }),
      },
      paths: { [dir]: "dir" },
    });
    const fetchImpl = jsonFetch(200);
    const info = await detectExistingHelixHelm({ instanceDir: dir, fs: io, fetchImpl });
    expect(info).toMatchObject({
      found: true,
      instanceId: "inst-1",
      version: "0.1.9",
      workbenchPort: 4401,
      gatewayPort: 19999,
      running: true,
      entryUrl: "http://127.0.0.1:4401",
    });
    expect(fetchImpl).toHaveBeenCalledWith(
      "http://127.0.0.1:4401/api/native/navigation",
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("tolerates missing and corrupt files", async () => {
    const io = fakeFs({
      files: { [`${dir}/current.json`]: "{not json" },
      paths: { [dir]: "dir" },
    });
    const info = await detectExistingHelixHelm({ instanceDir: dir, fs: io, fetchImpl: jsonFetch() });
    expect(info).toMatchObject({
      found: true,
      instanceId: null,
      workbenchPort: null,
      running: false,
      entryUrl: null,
    });
  });

  it("reads the real HelixHelm 0.1.9 layout (current.json + install.json + config/instance.json)", async () => {
    const io = fakeFs({
      files: {
        [`${dir}/current.json`]: JSON.stringify({ version: "0.1.9" }),
        [`${dir}/install.json`]: JSON.stringify({ instanceId: "inst-real" }),
        [`${dir}/config/instance.json`]: JSON.stringify({
          id: "instance-doc",
          ports: { workbench: 4317, gateway: 19889 },
          bayclaw: { mode: "attached" },
        }),
      },
      paths: { [dir]: "dir" },
    });
    const info = await detectExistingHelixHelm({
      instanceDir: dir,
      fs: io,
      fetchImpl: jsonFetch(200),
    });
    expect(info).toMatchObject({
      found: true,
      instanceId: "inst-real",
      version: "0.1.9",
      workbenchPort: 4317,
      gatewayPort: 19889,
      running: true,
      entryUrl: "http://127.0.0.1:4317",
    });
  });
});

describe("managed runtime helpers", () => {
  it("resolves the managed runtime entry points", async () => {
    const dir = "/tmp/star-runtime";
    const runtime = await resolveManagedStarRuntime(
      dir,
      fakeFs({ paths: runtimePaths(dir) }),
      "darwin",
    );
    expect(runtime).toMatchObject({
      currentDir: `${dir}/current`,
      nodePath: `${dir}/current/node`,
      openclawPath: `${dir}/current/openclaw`,
      workbenchPath: `${dir}/current/workbench`,
      binDir: `${dir}/current`,
    });
  });

  it("returns null when any entry point is missing", async () => {
    expect(
      await resolveManagedStarRuntime(
        "/tmp/star-runtime",
        fakeFs({ paths: { "/tmp/star-runtime/current/node": "file" } }),
        "darwin",
      ),
    ).toBeNull();
  });

  it("reads persisted ports and defaults", async () => {
    const dir = "/tmp/star-runtime";
    const custom = await readStarPorts(
      dir,
      fakeFs({
        files: {
          [`${dir}/config/ports.json`]: JSON.stringify({ workbench: 5000, gateway: 5001 }),
        },
      }),
    );
    expect(custom).toEqual({ workbenchPort: 5000, gatewayPort: 5001 });

    const defaults = await readStarPorts(dir, fakeFs());
    expect(defaults).toEqual({
      workbenchPort: DEFAULT_WORKBENCH_PORT,
      gatewayPort: DEFAULT_GATEWAY_PORT,
    });
  });

  it("reads ports from the real config/instance.json", async () => {
    const dir = "/tmp/star-runtime";
    const ports = await readStarPorts(
      dir,
      fakeFs({
        files: {
          [`${dir}/config/instance.json`]: JSON.stringify({
            ports: { workbench: 4317, gateway: 19889 },
          }),
        },
      }),
    );
    expect(ports).toEqual({ workbenchPort: 4317, gatewayPort: 19889 });
  });

  it("builds an isolated child environment", () => {
    const env = buildStarChildEnv({
      runtime: { currentDir: "/tmp/star/current", binDir: "/tmp/star/current/bin" },
      instanceDir: "/tmp/star",
      dataDir: "/tmp/star-data",
      tokenFile: "/tmp/star/private/desktop-host-token",
      gatewayPort: 5001,
      workbenchPort: 5000,
      platform: "darwin",
      baseEnv: { PATH: "/usr/bin", HOME: "/Users/example", HC_TERMINAL_ID: "t121" },
      caCertPath: "/Users/example/.multica/certs/bayclaw-ca.pem",
      multicaIntegrationPath: "/tmp/star-data/private/multica-integration.json",
      bayclawProxyFile: "/tmp/user-data/netd-state/proxy-endpoint.json",
    });

    expect(env.HC_TERMINAL_ID).toBeUndefined();
    expect(env.OPENCLAW_PATH_BOOTSTRAPPED).toBe("1");
    expect(env.NO_PROXY).toBe("127.0.0.1,localhost,::1");
    expect(env.no_proxy).toBe("127.0.0.1,localhost,::1");
    expect(env.SSL_CERT_FILE).toBe("/Users/example/.multica/certs/bayclaw-ca.pem");
    expect(env.NODE_EXTRA_CA_CERTS).toBe("/Users/example/.multica/certs/bayclaw-ca.pem");
    expect(env.HELIXHELM_HOST_TOKEN_FILE).toBe("/tmp/star/private/desktop-host-token");
    expect(env.PATH).toBe("/tmp/star/current/bin:/usr/bin");
    expect(env.HELIXHELM_WORKBENCH_PORT).toBe("5000");
    expect(env.HELIXHELM_MULTICA_CONFIG).toBe(
      "/tmp/star-data/private/multica-integration.json",
    );
    expect(env.HELIXHELM_BAYCLAW_PROXY_FILE).toBe(
      "/tmp/user-data/netd-state/proxy-endpoint.json",
    );
  });

  it("omits the integration env until the file exists", () => {
    const env = buildStarChildEnv({
      runtime: { currentDir: "/tmp/star/current", binDir: "/tmp/star/current/bin" },
      instanceDir: "/tmp/star",
      dataDir: "/tmp/star-data",
      tokenFile: "/tmp/star/private/desktop-host-token",
      gatewayPort: 5001,
      workbenchPort: 5000,
      platform: "darwin",
      baseEnv: { PATH: "/usr/bin" },
    });
    expect(env.HELIXHELM_MULTICA_CONFIG).toBeUndefined();
  });

  it("builds explicit spawn plans without shell strings", () => {
    const runtime = {
      instanceDir: "/tmp/star",
      currentDir: "/tmp/star/current",
      nodePath: "/tmp/star/current/node",
      openclawPath: "/tmp/star/current/openclaw",
      workbenchPath: "/tmp/star/current/workbench",
      binDir: "/tmp/star/current",
    };
    const plans = buildStarSpawnPlans(runtime, { PATH: "/usr/bin" });
    expect(plans.gateway).toMatchObject({
      command: "/tmp/star/current/openclaw",
      args: ["gateway"],
      cwd: "/tmp/star/current",
    });
    expect(plans.workbench).toMatchObject({
      command: "/tmp/star/current/workbench",
      args: [],
    });
  });

  it("resolves platform default directories", () => {
    expect(
      resolveManagedStarDir({ platform: "win32", homeDir: "/Users/example", localAppDataDir: "C:/AppData" }),
    ).toBe("C:/AppData/BayClaw/star-runtime");
    expect(resolveManagedStarDir({ platform: "darwin", homeDir: "/Users/example" })).toBe(
      "/Users/example/Library/Application Support/BayClaw/star-runtime",
    );
  });
});

describe("waitForStarHealth", () => {
  it("provides extended startup budgets on POSIX and Windows", () => {
    expect(DEFAULT_HEALTH_TIMEOUT_MS).toBe(90_000);
    expect(DEFAULT_HANDSHAKE_TIMEOUT_MS).toBe(35_000);
    expect(DEFAULT_WIN32_HEALTH_TIMEOUT_MS).toBe(300_000);
    expect(DEFAULT_WIN32_GATEWAY_TIMEOUT_MS).toBe(420_000);
    expect(DEFAULT_WIN32_HANDSHAKE_TIMEOUT_MS).toBe(65_000);
  });

  it.each([
    { readyz: 429, healthz: 200, healthy: false, probes: ["/readyz"] },
    { readyz: 500, healthz: 200, healthy: false, probes: ["/readyz"] },
    { readyz: 404, healthz: 500, healthy: false, probes: ["/readyz", "/healthz"] },
    { readyz: 404, healthz: 200, healthy: true, probes: ["/readyz", "/healthz"] },
  ])("handles readiness $readyz and legacy health $healthz", async ({ readyz, healthz, healthy, probes }) => {
    const origin = "http://127.0.0.1:19889";
    const fetchImpl = vi.fn(async (url: string) => ({ status: url.endsWith("/readyz") ? readyz : healthz }));
    expect(await waitForStarHealth({
      fetchImpl,
      urls: [`${origin}/readyz`, `${origin}/healthz`],
      timeoutMs: 0,
      pollIntervalMs: 1,
      sleep: async () => undefined,
    })).toBe(healthy);
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual(probes.map((path) => `${origin}${path}`));
  });

  it("retries an unresponsive readiness probe without accepting liveness", async () => {
    const origin = "http://127.0.0.1:19889";
    let attempts = 0;
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith("/readyz") && ++attempts === 1) throw new Error("ETIMEDOUT");
      return { status: 200 };
    });
    expect(await waitForStarHealth({
      fetchImpl,
      urls: [origin + "/readyz", origin + "/healthz"],
      timeoutMs: 1000,
      pollIntervalMs: 1,
      sleep: async () => undefined,
    })).toBe(true);
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([origin + "/readyz", origin + "/readyz"]);
  });

  it("succeeds as soon as a URL answers", async () => {
    const fetchImpl = jsonFetch(200);
    const ok = await waitForStarHealth({
      fetchImpl,
      urls: ["http://127.0.0.1:4317/login"],
      timeoutMs: 100,
      pollIntervalMs: 1,
      sleep: async () => undefined,
    });
    expect(ok).toBe(true);
  });

  it("returns false after the deadline", async () => {
    const failing: StarFetch = vi.fn(async () => {
      throw new Error("nope");
    });
    const ok = await waitForStarHealth({
      fetchImpl: failing,
      urls: ["http://127.0.0.1:4317/login"],
      timeoutMs: 0,
      pollIntervalMs: 1,
      sleep: async () => undefined,
    });
    expect(ok).toBe(false);
  });
});

describe("forceKillProcessTree", () => {
  it("uses taskkill /T /F on Windows", async () => {
    const execFileImpl = vi.fn((_file: string, _args: string[], callback: (error: Error | null) => void) => {
      callback(null);
    });
    await forceKillProcessTree(1234, { platform: "win32", execFileImpl });
    expect(execFileImpl).toHaveBeenCalledWith("taskkill", ["/PID", "1234", "/T", "/F"], expect.any(Function));
  });

  it("swallows ESRCH on POSIX", async () => {
    await expect(
      forceKillProcessTree(9_999_999, { platform: "darwin" }),
    ).resolves.toBeUndefined();
  });

  it("kills the process group on POSIX and falls back to the process", async () => {
    const esrch = Object.assign(new Error("no such process"), { code: "ESRCH" });
    const groupKill = vi.fn();
    await forceKillProcessTree(1234, { platform: "darwin", killImpl: groupKill });
    expect(groupKill.mock.calls).toEqual([[-1234, "SIGKILL"]]);

    const fallbackKill = vi.fn((target: number) => {
      if (target < 0) throw esrch;
    });
    await forceKillProcessTree(1234, { platform: "darwin", killImpl: fallbackKill });
    expect(fallbackKill.mock.calls).toEqual([[-1234, "SIGKILL"], [1234, "SIGKILL"]]);
  });

  it.skipIf(process.platform === "win32")(
    "reaches the grandchild a launcher started, like the gateway behind its launcher",
    async () => {
      const launcherSource = [
        "const { spawn } = require('node:child_process');",
        "const gateway = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
        "process.stdout.write(String(gateway.pid) + '\\n');",
        "process.on('SIGTERM', () => {});",
        "setInterval(() => {}, 1000);",
      ].join("\n");
      const launcher = nodeSpawn(process.execPath, ["-e", launcherSource], {
        stdio: ["ignore", "pipe", "ignore"],
        detached: true,
      });
      const gatewayPid = await new Promise<number>((resolve, reject) => {
        launcher.stdout?.once("data", (chunk: Buffer) => resolve(Number.parseInt(chunk.toString(), 10)));
        launcher.once("error", reject);
      });
      const alive = (pid: number) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      try {
        expect(alive(gatewayPid)).toBe(true);
        await forceKillProcessTree(launcher.pid ?? -1, { platform: process.platform });
        const deadline = Date.now() + 5_000;
        while (alive(gatewayPid) && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        expect(alive(gatewayPid)).toBe(false);
      } finally {
        if (alive(gatewayPid)) process.kill(gatewayPid, "SIGKILL");
        if (launcher.exitCode === null) launcher.kill("SIGKILL");
      }
    },
  );
});

describe("StarSupervisor", () => {
  const baseStar = (patch: Partial<StarConfig> = {}): StarConfig => ({
    enabled: true,
    mode: "local",
    defaultLanding: "star",
    ...patch,
  });

  const notRunning = {
    found: false,
    instanceDir: "/tmp/star",
    instanceId: null,
    version: null,
    workbenchPort: null,
    gatewayPort: null,
    running: false,
    entryUrl: null,
  };

  it.each([
    { platform: "win32", timeout: undefined, readyAt: 410, expectStart: true, limit: 420 },
    { platform: "win32", timeout: undefined, readyAt: Infinity, expectStart: false, limit: 420 },
    { platform: "win32", timeout: 300_000, readyAt: 340, expectStart: false, limit: 300 },
    { platform: "darwin", timeout: undefined, readyAt: 100, expectStart: false, limit: 90 },
  ] as const)("limits late readiness to the default Windows gateway budget on $platform ($readyAt, $timeout)", async ({
    platform, timeout, readyAt, expectStart, limit,
  }) => {
    const instanceDir = "/tmp/star";
    let clock = 0;
    const launches: number[] = [];
    const supervisor = new StarSupervisor({
      platform,
      homeDir: "/tmp/tester",
      fs: fakeFs({ paths: runtimePaths(instanceDir) }),
      spawn: () => {
        launches.push(clock);
        return fakeChild(12_000 + launches.length);
      },
      skipPortReleaseWait: true,
      detectInstance: async () => notRunning,
      killTree: async () => undefined,
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
      ...(timeout === undefined ? {} : { healthTimeoutMs: timeout }),
      healthPollIntervalMs: 10_000,
      fetchImpl: async (url) => {
        if (url.endsWith("/readyz") && clock < readyAt * 1_000) return { status: 503 };
        return { status: 200 };
      },
    });
    const status = await supervisor.start(baseStar({ instanceDir }), { serverUrl: "https://example.com" });
    expect(status.state).toBe(expectStart ? "running" : "error");
    expect(launches).toEqual(expectStart ? [0, readyAt * 1_000] : [0]);
    if (!expectStart) expect(status.error).toContain(`within ${limit}s`);
    await supervisor.stop();
  });

  it("starts in remote mode without spawning anything", async () => {
    const spawn = vi.fn();
    const supervisor = new StarSupervisor({ spawn, platform: "darwin", homeDir: "/Users/example" });
    const status = await supervisor.start(
      baseStar({ mode: "remote", remoteUrl: "https://star.example.com/" }),
      { serverUrl: "https://bayclaw.example.com" },
    );
    expect(status).toMatchObject({
      state: "running",
      mode: "remote",
      entryUrl: "https://star.example.com",
      workbenchPort: null,
      gatewayPort: null,
    });
    expect(spawn).not.toHaveBeenCalled();
  });

  it("reports an error for an invalid remote URL", async () => {
    const supervisor = new StarSupervisor({ platform: "darwin", homeDir: "/Users/example" });
    const status = await supervisor.start(
      baseStar({ mode: "remote", remoteUrl: "http://remote.example.com" }),
      { serverUrl: "https://bayclaw.example.com" },
    );
    expect(status.state).toBe("error");
    expect(status.error).toMatch(/Invalid Star remote URL/);
  });

  it("attaches to an already running external instance", async () => {
    const spawn = vi.fn();
    const detectInstance = vi.fn(async () => ({
      found: true,
      instanceDir: "/tmp/star",
      instanceId: "inst-1",
      version: "0.1.9",
      workbenchPort: 4400,
      gatewayPort: 19999,
      running: true,
      entryUrl: "http://127.0.0.1:4400",
    }));
    const killTree = vi.fn();
    const supervisor = new StarSupervisor({
      spawn,
      detectInstance,
      killTree,
      platform: "darwin",
      homeDir: "/Users/example",
    });
    const status = await supervisor.start(baseStar({ mode: "attached" }), {
      serverUrl: "https://bayclaw.example.com",
    });
    expect(status).toMatchObject({
      state: "running",
      mode: "attached",
      entryUrl: "http://127.0.0.1:4400",
      workbenchPort: 4400,
      instanceId: "inst-1",
      version: "0.1.9",
    });
    expect(spawn).not.toHaveBeenCalled();

    const stopped = await supervisor.stop();
    expect(stopped.state).toBe("stopped");
    expect(killTree).not.toHaveBeenCalled();
  });

  it("does not spawn when a local-mode external instance is already running", async () => {
    const spawn = vi.fn();
    const detectInstance = vi.fn(async () => ({
      found: true,
      instanceDir: "/tmp/star",
      instanceId: "inst-1",
      version: "0.1.9",
      workbenchPort: 4400,
      gatewayPort: 19999,
      running: true,
      entryUrl: "http://127.0.0.1:4400",
    }));
    const supervisor = new StarSupervisor({
      spawn,
      detectInstance,
      platform: "darwin",
      homeDir: "/Users/example",
    });
    const status = await supervisor.start(baseStar({ mode: "local" }), {
      serverUrl: "https://bayclaw.example.com",
    });
    expect(status.state).toBe("running");
    expect(status.mode).toBe("local");
    expect(spawn).not.toHaveBeenCalled();
  });

  it("attaches automatically when a custom directory contains only an external instance", async () => {
    const instanceDir = "/tmp/external-star";
    const spawn = vi.fn();
    const supervisor = new StarSupervisor({
      fs: fakeFs({ files: {
        [`${instanceDir}/config/instance.json`]: JSON.stringify({ ports: { workbench: 4400 } }),
      } }),
      fetchImpl: jsonFetch(200),
      spawn,
    });

    expect(await supervisor.start(baseStar({ instanceDir }), { serverUrl: "https://bayclaw.example.com" }))
      .toMatchObject({ state: "running", mode: "local", entryUrl: "http://127.0.0.1:4400" });
    expect(spawn).not.toHaveBeenCalled();
    expect(supervisor.getHostAuthToken()).toBeNull();
  });

  it("cleans up verified managed PIDs before starting and skips recycled PIDs", async () => {
    const homeDir = "/Users/example";
    const instanceDir = resolveManagedStarDir({ platform: "darwin", homeDir });
    const pidFile = `${instanceDir}/private/${STAR_MANAGED_PIDS_FILE}`;
    const staleGateway = 62_000;
    const recycledWorkbench = 62_001;
    const fs = fakeFs({
      files: {
        [pidFile]: JSON.stringify({ schemaVersion: 1, ownerPid: 61_000, gatewayPid: staleGateway, workbenchPid: recycledWorkbench }),
        [`${instanceDir}/config/ports.json`]: JSON.stringify({ gateway: 5401, workbench: 5400 }),
      },
      paths: runtimePaths(instanceDir),
    });
    const inspectProcessCommand = vi.fn(async (pid: number) =>
      pid === staleGateway ? `${instanceDir}/current/openclaw gateway` : "/usr/bin/unrelated",
    );
    const killTree = vi.fn();
    let clock = 0;
    let pid = 63_000;
    const spawn = vi.fn(() => {
      expect(killTree).toHaveBeenCalledWith(staleGateway, { platform: "darwin", force: true, signal: "SIGKILL" });
      return fakeChild(pid++);
    });
    const supervisor = new StarSupervisor({
      fs, homeDir, platform: "darwin", spawn, inspectProcessCommand, killTree,
      fetchImpl: jsonFetch(200),
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
    });

    expect(await supervisor.start(baseStar(), { serverUrl: "https://bayclaw.example.com" }))
      .toMatchObject({ state: "running", gatewayPort: 5401, workbenchPort: 5400 });
    expect(inspectProcessCommand).toHaveBeenCalledWith(recycledWorkbench);
    expect(killTree.mock.calls).toEqual([
      [staleGateway, { platform: "darwin", force: false, signal: "SIGTERM" }],
      [staleGateway, { platform: "darwin", force: true, signal: "SIGKILL" }],
    ]);
    expect(JSON.parse(await fs.readFile(pidFile, "utf8"))).toMatchObject({
      schemaVersion: 1, ownerPid: process.pid, gatewayPid: 63_000, workbenchPid: 63_001,
      gatewayPort: 5401, workbenchPort: 5400, updatedAt: expect.any(String),
    });
    expect(fs.writes.filter(({ path }) => path.startsWith(pidFile)).map(({ mode }) => mode)).toEqual([0o600, 0o600]);
    await supervisor.stop({ timeoutMs: 0 });
    await expect(fs.readFile(pidFile, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects an occupied port before spawning, even when the listener returns 500", async () => {
    const instanceDir = "/tmp/star";
    const spawn = vi.fn();
    let clock = 0;
    const fetchImpl: StarFetch = vi.fn(async (url) => {
      expect(new URL(url).pathname).toBe("/");
      if (url.includes(`:${DEFAULT_WORKBENCH_PORT}/`)) throw new Error("ECONNREFUSED");
      return { status: 500 };
    });
    const supervisor = new StarSupervisor({
      fs: fakeFs({ paths: runtimePaths(instanceDir) }), spawn, fetchImpl,
      skipPortReleaseWait: false,
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
    });

    expect(await supervisor.start(baseStar({ instanceDir }), { serverUrl: "https://bayclaw.example.com" }))
      .toMatchObject({ state: "error", error: expect.stringContaining(String(DEFAULT_GATEWAY_PORT)) });
    expect(clock).toBe(4_000);
    expect(spawn).not.toHaveBeenCalled();
    expect(supervisor.getHostAuthToken()).toBeNull();
  });

  it("rechecks the workbench port after the gateway becomes ready", async () => {
    const instanceDir = "/tmp/star";
    const spawn = vi.fn(() => fakeChild(61_050));
    const killTree = vi.fn();
    let clock = 0;
    let gatewayReady = false;
    const fetchImpl: StarFetch = async (url) => {
      if (url.endsWith("/readyz")) {
        gatewayReady = true;
        return { status: 200 };
      }
      if (gatewayReady && url.endsWith(`:${DEFAULT_WORKBENCH_PORT}/`)) return { status: 200 };
      throw new Error("ECONNREFUSED");
    };
    const supervisor = new StarSupervisor({
      fs: fakeFs({ paths: runtimePaths(instanceDir) }), spawn, fetchImpl, killTree,
      skipPortReleaseWait: false,
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
    });

    expect(await supervisor.start(baseStar({ instanceDir }), { serverUrl: "https://bayclaw.example.com" }))
      .toMatchObject({ state: "error", error: expect.stringContaining(String(DEFAULT_WORKBENCH_PORT)) });
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(killTree).toHaveBeenCalledWith(61_050, expect.objectContaining({ force: true }));
  });

  it.each(["/readyz", "/api/local-auth/host-handshake"])("supersedes a start with an in-flight %s request", async (blockedPath) => {
    const instanceDir = "/tmp/star";
    const config = baseStar({ instanceDir });
    const server = { serverUrl: "https://bayclaw.example.com" };
    const probeStarted = deferred<AbortSignal>();
    const oldResponse = deferred<{ status: number }>();
    const states: string[] = [];
    const killed: number[] = [];
    const children: StarChildProcess[] = [];
    let didBlock = false;
    const fetchImpl: StarFetch = async (url, init) => {
      if (!didBlock && url.endsWith(blockedPath)) {
        didBlock = true;
        probeStarted.resolve(init?.signal as AbortSignal);
        return oldResponse.promise;
      }
      return { status: 200 };
    };
    const supervisor = new StarSupervisor({
      fs: fakeFs({ paths: runtimePaths(instanceDir) }), fetchImpl,
      spawn: () => {
        const child = fakeChild(61_100 + children.length);
        children.push(child);
        return child;
      },
      killTree: (pid) => { killed.push(pid); },
      onStatusChange: ({ state }) => states.push(state),
    });

    const first = supervisor.start(config, server);
    const oldSignal = await probeStarted.promise;
    const supersededPids = children.map((child) => child.pid).reverse();
    const second = supervisor.start(config, server);
    expect(oldSignal.aborted).toBe(true);
    expect((await first).state).toBe("starting");
    expect((await second).state).toBe("running");
    expect(children).toHaveLength(supersededPids.length + 2);
    const token = supervisor.getHostAuthToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    oldResponse.resolve({ status: 200 });
    await oldResponse.promise;
    expect(killed).toEqual(supersededPids);
    expect(supervisor.getHostAuthToken()).toBe(token);
    expect(states).not.toContain("error");
  });

  it("stops a managed start even if the health fetch never settles", async () => {
    const instanceDir = "/tmp/star";
    const healthStarted = deferred<void>();
    const killTree = vi.fn();
    const supervisor = new StarSupervisor({
      fs: fakeFs({ paths: runtimePaths(instanceDir) }),
      spawn: () => fakeChild(61_200),
      fetchImpl: () => {
        healthStarted.resolve();
        return new Promise(() => undefined);
      },
      killTree,
    });
    const starting = supervisor.start(baseStar({ instanceDir }), { serverUrl: "https://bayclaw.example.com" });
    await healthStarted.promise;
    expect((await supervisor.stop()).state).toBe("stopped");
    expect((await starting).state).toBe("starting");
    expect(killTree).toHaveBeenCalledTimes(1);
    expect(supervisor.getHostAuthToken()).toBeNull();
  });

  it.each([
    { event: "exit", args: [1, null], message: "exited early (code 1)" },
    { event: "exit", args: [null, "SIGTERM"], message: "exited early (signal SIGTERM)" },
    { event: "error", args: [new Error("spawn ENOENT")], message: "could not start (spawn ENOENT)" },
  ])("reports $message with a bounded stderr snippet", async ({ event, args, message }) => {
    const instanceDir = "/tmp/star";
    const events = new EventEmitter();
    const stderr = new EventEmitter();
    const child = { ...fakeChild(61_300), once: events.once.bind(events), stderr };
    const spawn = vi.fn(() => child);
    const diagnostic = "EADDRINUSE " + "x".repeat(300);
    const supervisor = new StarSupervisor({
      fs: fakeFs({ paths: runtimePaths(instanceDir) }), spawn, killTree: vi.fn(),
      fetchImpl: () => {
        stderr.emit("data", `${"old lines\n".repeat(300)}\n\u001b[31m${diagnostic}\u001b[0m\n\n`);
        events.emit(event, ...args);
        return new Promise(() => undefined);
      },
    });

    expect(await supervisor.start(baseStar({ instanceDir }), { serverUrl: "https://bayclaw.example.com" }))
      .toMatchObject({ state: "error", error: `Star gateway ${message}: ${diagnostic.slice(0, 240)}` });
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn).toHaveBeenCalledWith(expect.any(String), ["gateway"], expect.objectContaining({
      stdio: ["ignore", "ignore", "pipe"],
    }));
  });

  it("reports stopped when an attached instance is missing", async () => {
    const supervisor = new StarSupervisor({
      detectInstance: vi.fn(async () => notRunning),
      platform: "darwin",
      homeDir: "/Users/example",
    });
    const status = await supervisor.start(baseStar({ mode: "attached" }), {
      serverUrl: "https://bayclaw.example.com",
    });
    expect(status.state).toBe("stopped");
    expect(status.error).toMatch(/no running/i);
  });

  it("reports not_installed when the managed runtime is absent", async () => {
    const spawn = vi.fn();
    const supervisor = new StarSupervisor({
      spawn,
      detectInstance: vi.fn(async () => notRunning),
      fs: fakeFs(),
      platform: "darwin",
      homeDir: "/Users/example",
      localAppDataDir: "/tmp/local",
    });
    const status = await supervisor.start(baseStar({ instanceDir: "/tmp/star" }), {
      serverUrl: "https://bayclaw.example.com",
    });
    expect(status.state).toBe("not_installed");
    expect(spawn).not.toHaveBeenCalled();
  });

  it("starts managed gateway then workbench and stops them gracefully", async () => {
    const instanceDir = "/tmp/star";
    const io = fakeFs({
      paths: runtimePaths(instanceDir),
      files: {
        [`${instanceDir}/config/ports.json`]: JSON.stringify({
          workbench: 5000,
          gateway: 5001,
        }),
      },
    });
    const killOrder: string[] = [];
    const children: StarChildProcess[] = [];
    const spawn = vi.fn((command: string, _args: string[], options: { env?: NodeJS.ProcessEnv; detached?: boolean }) => {
      killOrder.push(command.endsWith("openclaw") ? "gateway" : "workbench");
      expect(options.detached).toBe(true);
      const child = fakeChild(1000 + children.length, (signal) => {
        expect(signal).toBe("SIGTERM");
        child.exitCode = 0;
      });
      children.push(child);
      expect(options.env?.NO_PROXY).toBe("127.0.0.1,localhost,::1");
      return child;
    });
    const fetchImpl: StarFetch = vi.fn(async (url) => {
      if (url.includes("host-handshake")) {
        return { status: 404, headers: { get: () => null, getSetCookie: () => [] } };
      }
      return { status: 200, headers: { get: () => null, getSetCookie: () => [] } };
    });
    const supervisor = new StarSupervisor({
      spawn,
      fetchImpl,
      detectInstance: vi.fn(async () => notRunning),
      fs: io,
      platform: "darwin",
      homeDir: "/Users/example",
      localAppDataDir: "/tmp/local",
      sleep: async () => undefined,
    });

    const status = await supervisor.start(baseStar({ instanceDir }), {
      serverUrl: "https://bayclaw.example.com",
    });
    expect(status).toMatchObject({
      state: "running",
      mode: "local",
      entryUrl: "http://127.0.0.1:5000",
      workbenchPort: 5000,
      gatewayPort: 5001,
    });
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(killOrder).toEqual(["gateway", "workbench"]);
    expect(io.writes.some((entry) => entry.mode === 0o600)).toBe(true);

    const stopped = await supervisor.stop();
    expect(stopped.state).toBe("stopped");
    expect(children.every((child) => child.exitCode === 0)).toBe(true);
  });

  it("syncs the owner identity into a managed workbench", async () => {
    const instanceDir = "/tmp/star";
    const io = fakeFs({ paths: runtimePaths(instanceDir) });
    const handshakes: Array<Record<string, unknown>> = [];
    const fetchImpl: StarFetch = vi.fn<StarFetch>(async (url, init) => {
      if (url.includes("host-handshake")) {
        handshakes.push(JSON.parse(init?.body ?? "{}") as Record<string, unknown>);
        return {
          status: 200,
          headers: { get: () => null, getSetCookie: () => ["helixhelm_local_auth=abc"] },
          json: async () => ({
            browser_url: "/home",
            star_ui_url: "http://127.0.0.1:4317/star/",
            owner_identity_synced: true,
          }),
        };
      }
      return { status: 200, headers: { get: () => null, getSetCookie: () => [] } };
    });
    const supervisor = new StarSupervisor({
      spawn: vi.fn(() => fakeChild(3000)),
      fetchImpl,
      detectInstance: vi.fn(async () => notRunning),
      fs: io,
      platform: "darwin",
      homeDir: "/Users/example",
      localAppDataDir: "/tmp/local",
      sleep: async () => undefined,
    });

    await supervisor.start(baseStar({ instanceDir }), {
      serverUrl: "https://bayclaw.example.com",
    });
    const result = await supervisor.syncOwnerIdentity({
      userId: "user-1",
      email: "ada@example.com",
      displayName: "Ada Lovelace",
    });
    expect(result).toEqual({
      ok: true,
      browserUrl: "http://127.0.0.1:4317/home",
      starUiUrl: "http://127.0.0.1:4317/star/",
      setCookies: ["helixhelm_local_auth=abc"],
      ownerIdentitySynced: true,
    });
    expect(handshakes.at(-1)).toEqual({
      owner_identity: {
        user_id: "user-1",
        email: "ada@example.com",
        display_name: "Ada Lovelace",
      },
    });
  });

  it.each([
    ["attached", "unavailable"], ["local", "missing_token"],
  ] as const)("reports the reason for a tokenless %s runtime", async (mode, reason) => {
    const supervisor = new StarSupervisor({
      fs: fakeFs(),
      detectInstance: vi.fn(async () => ({
        found: true,
        instanceDir: "/tmp/star",
        instanceId: "inst-1",
        version: "0.1.9",
        workbenchPort: 4400,
        gatewayPort: 19999,
        running: true,
        entryUrl: "http://127.0.0.1:4400",
      })),
      platform: "darwin",
      homeDir: "/Users/example",
    });
    await supervisor.start(baseStar({ mode }), {
      serverUrl: "https://bayclaw.example.com",
    });
    await expect(
      supervisor.syncOwnerIdentity({
        userId: "user-1",
        email: "ada@example.com",
        displayName: "Ada",
      }),
    ).resolves.toEqual({ ok: false, fallbackToLogin: true, reason });
  });

  it("force-kills a stuck process tree after the stop timeout", async () => {
    const instanceDir = "/tmp/star";
    const io = fakeFs({
      paths: runtimePaths(instanceDir),
    });
    const children: StarChildProcess[] = [];
    const spawn = vi.fn(() => {
      const child = fakeChild(2000 + children.length);
      children.push(child);
      return child;
    });
    const killTree = vi.fn(async () => undefined);
    let clock = 0;
    const supervisor = new StarSupervisor({
      spawn,
      fetchImpl: jsonFetch(200),
      detectInstance: vi.fn(async () => notRunning),
      fs: io,
      platform: "win32",
      homeDir: "C:/Users/example",
      localAppDataDir: "C:/AppData",
      killTree,
      now: () => (clock += 1000),
      sleep: async () => undefined,
    });

    await supervisor.start(baseStar({ instanceDir }), {
      serverUrl: "https://bayclaw.example.com",
    });
    const stopped = await supervisor.stop({ timeoutMs: 0 });
    expect(stopped.state).toBe("stopped");
    expect(killTree).toHaveBeenCalledTimes(2);
    expect(killTree).toHaveBeenCalledWith(2001, {
      platform: "win32",
      force: true,
      signal: "SIGKILL",
    });
    expect(killTree).toHaveBeenCalledWith(2000, {
      platform: "win32",
      force: true,
      signal: "SIGKILL",
    });
  });

  it("allows a slow Windows cold start but aborts immediately if the gateway crashes", async () => {
    const instanceDir = "/tmp/star-win-budget";
    const io = fakeFs({
      paths: runtimePaths(instanceDir),
    });
    let nowMs = 0;
    const gatewayReadyAt = 330_000;
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.includes(":19889") && nowMs < gatewayReadyAt) {
        if (nowMs < 120_000) throw new Error("ECONNREFUSED");
        return { status: 503, ok: false, json: async () => ({ ready: false }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, starUiUrl: "http://127.0.0.1:4317/star/" }),
      };
    });
    const supervisor = new StarSupervisor({
      spawn: vi.fn(() => fakeChild(3100)),
      fetchImpl,
      detectInstance: vi.fn(async () => notRunning),
      fs: io,
      platform: "win32",
      homeDir: "C:/Users/example",
      localAppDataDir: "C:/AppData",
      now: () => nowMs,
      sleep: async (ms) => {
        nowMs += ms;
      },
    });
    const status = await supervisor.start(baseStar({ instanceDir }), {
      serverUrl: "https://bayclaw.example.com",
    });
    expect(status.state).toBe("running");
    expect(nowMs).toBeGreaterThanOrEqual(gatewayReadyAt);

    // A child that already exited must not consume the entire cold-start budget.
    let crashNow = 0;
    const crashingChild = fakeChild(3200);
    crashingChild.exitCode = 1;
    const crashSupervisor = new StarSupervisor({
      spawn: vi.fn(() => crashingChild),
      fetchImpl: vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      }),
      detectInstance: vi.fn(async () => notRunning),
      fs: io,
      platform: "win32",
      homeDir: "C:/Users/example",
      localAppDataDir: "C:/AppData",
      now: () => crashNow,
      sleep: async (ms) => {
        crashNow += ms;
      },
    });
    const failed = await crashSupervisor.start(baseStar({ instanceDir }), {
      serverUrl: "https://bayclaw.example.com",
    });
    expect(failed.state).toBe("error");
    expect(crashNow).toBe(0);
  });

  it.each([true, false])("builds the managed child environment after the startup hook (config written: %s)", async (writeIntegration) => {
    const instanceDir = "/tmp/star-hook";
    const homeDir = "/Users/example";
    const caCertPath = join(homeDir, ".multica", "certs", "bayclaw-ca.pem");
    const dataDir = join(homeDir, "Library", "Application Support", "BayClaw", "star-data");
    const integrationPath = join(dataDir, "private", "multica-integration.json");
    const rawIntegration = '{"mode":"remote"}\n';
    const io = fakeFs({ paths: runtimePaths(instanceDir) });
    const events: string[] = [];
    const spawn = vi.fn((_cmd: string, args: readonly string[], _options: { env?: NodeJS.ProcessEnv }) => {
      events.push(args.includes("gateway") ? "spawn:gateway" : "spawn:workbench");
      return fakeChild(4000 + events.length);
    });
    const supervisor = new StarSupervisor({
      spawn,
      fetchImpl: jsonFetch(200),
      detectInstance: vi.fn(async () => notRunning),
      fs: io,
      platform: "darwin",
      homeDir,
      localAppDataDir: "/tmp/local",
      env: { HELIXHELM_MULTICA_CONFIG: "/stale/config.json" },
      sleep: async () => undefined,
      stopTimeoutMs: 0,
      killTree: vi.fn(),
      beforeStartManagedRuntime: async (managedDataDir) => {
        events.push(managedDataDir);
        if (writeIntegration) {
          await io.writeFile(integrationPath, rawIntegration, { mode: 0o600 });
          await io.writeFile(caCertPath, "test cert", { mode: 0o600 });
        }
      },
    });

    expect(supervisor.getLaunchedMulticaIntegrationSha256()).toBeUndefined();
    const status = await supervisor.start(baseStar({ instanceDir }), {
      serverUrl: "https://bayclaw.example.com",
    });
    expect(status.state).toBe("running");
    expect(events).toEqual([dataDir, "spawn:gateway", "spawn:workbench"]);
    const workbenchEnv = spawn.mock.calls[1]?.[2].env;
    expect(workbenchEnv).toBeDefined();
    if (writeIntegration) {
      expect(workbenchEnv?.HELIXHELM_MULTICA_CONFIG).toBe(integrationPath);
      expect(workbenchEnv?.NODE_EXTRA_CA_CERTS).toBe(caCertPath);
      expect(supervisor.getLaunchedMulticaIntegrationSha256()).toBe(
        createHash("sha256").update(rawIntegration).digest("hex"),
      );
    } else {
      expect(workbenchEnv).not.toHaveProperty("HELIXHELM_MULTICA_CONFIG");
      expect(supervisor.getLaunchedMulticaIntegrationSha256()).toBeNull();
    }
    await supervisor.stop();
    expect(supervisor.getLaunchedMulticaIntegrationSha256()).toBeUndefined();
  });
});

describe("managed runtime layout contract v1", () => {
  const instanceDir = "/tmp/star-runtime";
  const releaseDir = `${instanceDir}/releases/1.2.3`;

  function pointerFiles(overrides: Record<string, string> = {}): Record<string, string> {
    return {
      [`${instanceDir}/current.json`]: JSON.stringify({
        schemaVersion: 1,
        version: "1.2.3",
        runtimeDir: releaseDir,
        sha256: "a".repeat(64),
        installedAt: "2026-12-01T00:00:00Z",
      }),
      [`${releaseDir}/runtime-manifest.json`]: JSON.stringify({
        schemaVersion: 1,
        version: "1.2.3",
        target: "darwin-arm64",
        nodeVersion: "22.11.0",
        openclawVersion: "0.1.9",
        entry: {
          node: "node/bin/node",
          gateway: "bin/openclaw-gateway.mjs",
          workbench: "bin/workbench.mjs",
        },
      }),
      [`${releaseDir}/node/bin/node`]: "#!/bin/sh\n",
      [`${releaseDir}/bin/openclaw-gateway.mjs`]: "export {};\n",
      [`${releaseDir}/bin/workbench.mjs`]: "export {};\n",
      ...overrides,
    };
  }

  it("resolves current.json + runtime-manifest.json without symlinks", async () => {
    const runtime = await resolveManagedStarRuntime(
      instanceDir,
      fakeFs({ files: pointerFiles() }),
      "darwin",
    );
    expect(runtime).toEqual({
      instanceDir,
      currentDir: releaseDir,
      nodePath: `${releaseDir}/node/bin/node`,
      openclawPath: `${releaseDir}/bin/openclaw-gateway.mjs`,
      workbenchPath: `${releaseDir}/bin/workbench.mjs`,
      binDir: `${releaseDir}/node/bin`,
    });
  });

  it("rejects manifest entries that escape the release directory", async () => {
    const runtime = await resolveManagedStarRuntime(
      instanceDir,
      fakeFs({
        files: pointerFiles({
          [`${releaseDir}/runtime-manifest.json`]: JSON.stringify({
            schemaVersion: 1,
            version: "1.2.3",
            entry: {
              node: "../../../etc/passwd",
              gateway: "bin/openclaw-gateway.mjs",
              workbench: "bin/workbench.mjs",
            },
          }),
        }),
      }),
      "darwin",
    );
    expect(runtime).toBeNull();
  });

  it("rejects a pointer whose entry file is missing", async () => {
    const files = pointerFiles({
      [`${releaseDir}/bin/workbench.mjs`]: "",
    });
    delete files[`${releaseDir}/bin/workbench.mjs`];
    expect(
      await resolveManagedStarRuntime(instanceDir, fakeFs({ files }), "darwin"),
    ).toBeNull();
  });

  it("falls back to the legacy current/ directory layout", async () => {
    const runtime = await resolveManagedStarRuntime(
      instanceDir,
      fakeFs({ paths: runtimePaths(instanceDir) }),
      "darwin",
    );
    expect(runtime?.currentDir).toBe(`${instanceDir}/current`);
  });
});

describe(".mjs launchers", () => {
  it("runs script entry points with the bundled node binary", () => {
    const runtime = {
      instanceDir: "/tmp/star",
      currentDir: "/tmp/star/releases/1.2.3",
      nodePath: "/tmp/star/releases/1.2.3/node/bin/node",
      openclawPath: "/tmp/star/releases/1.2.3/bin/openclaw-gateway.mjs",
      workbenchPath: "/tmp/star/releases/1.2.3/bin/workbench.js",
      binDir: "/tmp/star/releases/1.2.3/node/bin",
    };
    const plans = buildStarSpawnPlans(runtime, { PATH: "/usr/bin" });
    expect(plans.gateway).toMatchObject({
      command: runtime.nodePath,
      args: [runtime.openclawPath],
      cwd: runtime.currentDir,
    });
    expect(plans.workbench).toMatchObject({
      command: runtime.nodePath,
      args: [runtime.workbenchPath],
    });
  });

  it("sets the exact HelixHelm native-index environment variables", () => {
    const env = buildStarChildEnv({
      runtime: { currentDir: "/tmp/star/releases/1.2.3", binDir: "/tmp/star/releases/1.2.3/node/bin" },
      instanceDir: "/tmp/star",
      dataDir: "/tmp/star-data",
      tokenFile: "/tmp/star/private/desktop-host-token",
      gatewayPort: 19889,
      workbenchPort: 4317,
      platform: "darwin",
      baseEnv: { PATH: "/usr/bin" },
    });
    expect(env.HELIXHELM_ENGINE).toBe("openclaw");
    expect(env.HELIXHELM_OPENCLAW_TOKEN_FILE).toBe("/tmp/star-data/openclaw/gateway-token");
    expect(env.HELIXHELM_OPENCLAW_AGENT_ID).toBe("main");
    expect(env.HELIXHELM_UI_MODE).toBe("control-ui");
    expect(env.HELIXHELM_ENVIRONMENT).toBe("production");
    expect(env.HELIXHELM_PORT).toBe("4317");
    expect(env.HELIXHELM_OPENCLAW_URL).toBe("ws://127.0.0.1:19889");
    expect(env.HELIXHELM_CONTROL_URL).toBe("http://127.0.0.1:19889/");
    expect(env.HELIXHELM_LOCAL_ACCOUNT_FILE).toBe(
      "/tmp/star-data/private/local-account.json",
    );
    expect(env.HELIXHELM_LOCAL_DASHBOARD_CONFIG).toBe(
      "/tmp/star-data/private/local-dashboard.json",
    );
    expect(env.HELIXHELM_INSTANCE_HOME).toBe("/tmp/star");
    expect(env.OPENCLAW_STATE_DIR).toBe("/tmp/star-data/openclaw");
  });
});

describe("ensureManagedOpenClawBootstrapConfig", () => {
  function statefulFs(initialFiles: Record<string, string>, symlinks: string[] = []) {
    const files: Record<string, string> = { ...initialFiles };
    const symlinkSet = new Set(symlinks);
    const writes: Array<{ path: string; data: string; mode?: number }> = [];
    const io: StarSupervisorFs = {
      async readFile(target) {
        if (target in files) return files[target] as string;
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
      async writeFile(target, data, opts) {
        files[target] = data;
        writes.push({ path: target, data, ...(opts.mode ? { mode: opts.mode } : {}) });
      },
      async mkdir() {
        return undefined;
      },
      async rename(oldPath, newPath) {
        files[newPath] = files[oldPath] as string;
        delete files[oldPath];
      },
      async unlink(target) {
        delete files[target];
      },
      async lstat(target) {
        if (symlinkSet.has(target)) return stat("symlink");
        if (target in files) return stat("file");
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
    };
    return { io, files, writes };
  }

  it("repairs a pre-created openclaw.json missing gateway.mode while preserving managed models and star-memory", async () => {
    const configPath = "/tmp/star-data/openclaw/openclaw.json";
    const tokenPath = "/tmp/star-data/openclaw/gateway-token";
    const { io, files } = statefulFs({
      [configPath]: JSON.stringify({
        models: { providers: { "bayclaw-managed": { api: "openai-completions" } } },
        agents: { defaults: { model: "bayclaw-managed/group/personal-agent", thinkingDefault: "ultra" } },
        mcp: { servers: { "star-memory": { enabled: true, transport: "stdio", command: "/usr/local/bin/multica", args: ["memory", "mcp"] } } },
      }),
    });

    const result = await ensureManagedOpenClawBootstrapConfig({
      dataDir: "/tmp/star-data",
      gatewayPort: 19889,
      io,
      randomBytes: () => Buffer.alloc(32, 0xab),
    });

    expect(result).toEqual({ repaired: true });
    const expectedToken = "ab".repeat(32);
    expect(files[tokenPath]).toBe(`${expectedToken}\n`);
    const repaired = JSON.parse(files[configPath] as string) as Record<string, unknown>;
    expect(repaired.gateway).toEqual({
      mode: "local",
      bind: "loopback",
      port: 19889,
      auth: { mode: "token", token: expectedToken },
      controlUi: {
        allowedOrigins: ["http://127.0.0.1:19889", "http://localhost:19889"],
        experimental: { customPlugins: true },
      },
    });
    expect(repaired.agents).toEqual({
      defaults: {
        model: "bayclaw-managed/group/personal-agent",
        thinkingDefault: "ultra",
        workspace: "/tmp/star-data/openclaw/workspace",
      },
    });
    expect(repaired.models).toEqual({ providers: { "bayclaw-managed": { api: "openai-completions" } } });
    expect(repaired.mcp).toEqual({
      servers: {
        "star-memory": {
          enabled: true,
          transport: "stdio",
          command: "/usr/local/bin/multica",
          args: ["memory", "mcp"],
        },
      },
    });
  });

  it("reuses an existing gateway-token file when repairing openclaw.json", async () => {
    const configPath = "/tmp/star-data/openclaw/openclaw.json";
    const tokenPath = "/tmp/star-data/openclaw/gateway-token";
    const { io, files } = statefulFs({
      [configPath]: JSON.stringify({ mcp: { servers: { "star-memory": { enabled: true } } } }),
      [tokenPath]: "existing-token-value\n",
    });

    const result = await ensureManagedOpenClawBootstrapConfig({
      dataDir: "/tmp/star-data",
      gatewayPort: 20444,
      io,
    });

    expect(result).toEqual({ repaired: true });
    expect(files[tokenPath]).toBe("existing-token-value\n");
    const repaired = JSON.parse(files[configPath] as string) as {
      gateway: { port: number; auth: { token: string } };
    };
    expect(repaired.gateway.port).toBe(20444);
    expect(repaired.gateway.auth.token).toBe("existing-token-value");
  });

  it("is a no-op when openclaw.json does not exist yet", async () => {
    const { io, writes } = statefulFs({});
    const result = await ensureManagedOpenClawBootstrapConfig({
      dataDir: "/tmp/star-data",
      gatewayPort: 19889,
      io,
    });
    expect(result).toEqual({ repaired: false });
    expect(writes).toHaveLength(0);
  });

  it("is a no-op when gateway.mode is already configured", async () => {
    const configPath = "/tmp/star-data/openclaw/openclaw.json";
    const original = JSON.stringify({
      gateway: { mode: "local", port: 19889 },
      mcp: { servers: { "sill-ensoul": { command: "/Users/admin/.local/bin/sill-ensoul-mcp", args: [] } } },
    });
    const { io, files, writes } = statefulFs({ [configPath]: original });

    const result = await ensureManagedOpenClawBootstrapConfig({
      dataDir: "/tmp/star-data",
      gatewayPort: 19889,
      io,
    });
    expect(result).toEqual({ repaired: false });
    expect(writes).toHaveLength(0);
    expect(files[configPath]).toBe(original);
  });

  it("refuses to write through a symlinked openclaw.json or gateway-token", async () => {
    const configPath = "/tmp/star-data/openclaw/openclaw.json";
    const tokenPath = "/tmp/star-data/openclaw/gateway-token";

    const symCfg = statefulFs({ [configPath]: "{}" }, [configPath]);
    expect(
      await ensureManagedOpenClawBootstrapConfig({
        dataDir: "/tmp/star-data",
        gatewayPort: 19889,
        io: symCfg.io,
      }),
    ).toEqual({ repaired: false });
    expect(symCfg.writes).toHaveLength(0);

    const symTok = statefulFs({ [configPath]: "{}" }, [tokenPath]);
    expect(
      await ensureManagedOpenClawBootstrapConfig({
        dataDir: "/tmp/star-data",
        gatewayPort: 19889,
        io: symTok.io,
      }),
    ).toEqual({ repaired: false });
    expect(symTok.writes).toHaveLength(0);
  });
});

describe("StarSupervisor Windows teardown", () => {
  it("uses killTree directly on win32 so launcher grandchildren are not orphaned", async () => {
    const instanceDir = "/tmp/bayclaw-win-star";
    const releaseDir = `${instanceDir}/releases/0.2.20`;
    const directKills: Array<{ pid: number; signal?: string }> = [];
    const killedTrees: Array<{ pid: number; platform: NodeJS.Platform; force: boolean }> = [];
    let nextPid = 2000;

    const supervisor = new StarSupervisor({
      platform: "win32",
      homeDir: "/tmp/tester",
      localAppDataDir: "/tmp/tester/AppData/Local",
      fs: fakeFs({
        files: {
          [`${instanceDir}/current.json`]: JSON.stringify({
            schemaVersion: 1,
            version: "0.2.20",
            runtimeDir: releaseDir,
            sha256: "a".repeat(64),
            installedAt: "2026-12-09T00:00:00Z",
          }),
          [`${releaseDir}/runtime-manifest.json`]: JSON.stringify({
            schemaVersion: 1,
            version: "0.2.20",
            target: "win32-x64",
            entry: {
              node: "node/node.exe",
              gateway: "bin/openclaw-gateway.mjs",
              workbench: "bin/workbench.mjs",
            },
          }),
          [`${releaseDir}/node/node.exe`]: "pe",
          [`${releaseDir}/bin/openclaw-gateway.mjs`]: "export {};\n",
          [`${releaseDir}/bin/workbench.mjs`]: "export {};\n",
        },
      }),
      spawn: () => {
        const pid = nextPid++;
        return fakeChild(pid, (signal) => {
          directKills.push({ pid, ...(signal ? { signal } : {}) });
        });
      },
      fetchImpl: async (url) => {
        if (url.endsWith("/api/local-auth/host-handshake")) {
          return {
            status: 200,
            headers: { get: () => null, getSetCookie: () => [] },
            json: async () => ({ ok: true, browser_url: "http://127.0.0.1:4317/" }),
            text: async () => JSON.stringify({ ok: true, browser_url: "http://127.0.0.1:4317/" }),
          };
        }
        return {
          status: 200,
          headers: { get: () => null, getSetCookie: () => [] },
          json: async () => ({}),
          text: async () => "{}",
        };
      },
      killTree: async (pid, options) => {
        killedTrees.push({ pid, platform: options.platform, force: options.force });
      },
      sleep: async () => undefined,
      detectInstance: async () => ({
        found: false,
        instanceDir,
        instanceId: null,
        version: null,
        workbenchPort: null,
        gatewayPort: null,
        running: false,
        entryUrl: null,
      }),
    });

    const started = await supervisor.start(
      { enabled: true, mode: "local", defaultLanding: "bayclaw", instanceDir },
      { serverUrl: "https://bayclaw.example.com" },
    );
    expect(started.state).toBe("running");

    const stopped = await supervisor.stop();
    expect(stopped.state).toBe("stopped");
    expect(directKills).toEqual([]);
    expect(killedTrees).toEqual([
      { pid: 2001, platform: "win32", force: true },
      { pid: 2000, platform: "win32", force: true },
    ]);
  });

  it("waits for /readyz 200 instead of falling through to /healthz while gateway returns 503", async () => {
    let readyzCalls = 0;
    const seenUrls: string[] = [];
    const ok = await waitForStarHealth({
      urls: [
        "http://127.0.0.1:19889/readyz",
        "http://127.0.0.1:19889/healthz",
      ],
      timeoutMs: 5000,
      pollIntervalMs: 1,
      sleep: async () => undefined,
      fetchImpl: async (url) => {
        seenUrls.push(url);
        if (url.endsWith("/readyz")) {
          readyzCalls += 1;
          return { status: readyzCalls < 3 ? 503 : 200 };
        }
        return { status: 200 };
      },
    });
    expect(ok).toBe(true);
    expect(readyzCalls).toBe(3);
    expect(seenUrls).toEqual([
      "http://127.0.0.1:19889/readyz",
      "http://127.0.0.1:19889/readyz",
      "http://127.0.0.1:19889/readyz",
    ]);
  });

  it("falls through to /healthz when an older gateway answers 404 on /readyz", async () => {
    const seenUrls: string[] = [];
    const ok = await waitForStarHealth({
      urls: [
        "http://127.0.0.1:19889/readyz",
        "http://127.0.0.1:19889/healthz",
      ],
      timeoutMs: 5000,
      pollIntervalMs: 1,
      sleep: async () => undefined,
      fetchImpl: async (url) => {
        seenUrls.push(url);
        return { status: url.endsWith("/readyz") ? 404 : 200 };
      },
    });
    expect(ok).toBe(true);
    expect(seenUrls).toEqual([
      "http://127.0.0.1:19889/readyz",
      "http://127.0.0.1:19889/healthz",
    ]);
  });
});
