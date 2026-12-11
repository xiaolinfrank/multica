// @vitest-environment node
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  UnifiedAuthManager,
  clearUnifiedCliCredentials,
  extractBayClawSessionCookies,
  linkDesktopSessionWithServer,
  readUnifiedAuthState,
  renewDesktopPat,
  unlinkDesktopSessionOnServer,
  unifiedAuthStatePath,
  writeUnifiedAuthState,
  writeUnifiedCliCredentials,
  type SessionCookie,
  type UnifiedAuthHttpRequestOptions,
  type UnifiedAuthHttpResponse,
  type UnifiedAuthManagerOptions,
} from "./unified-auth";

const SERVER = "https://bayclaw.example.com";
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "unified-auth-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

type Route = (
  url: string,
  options: UnifiedAuthHttpRequestOptions,
) => UnifiedAuthHttpResponse;

function requestJson(handler: Route) {
  return vi.fn(async (url: string, options: UnifiedAuthHttpRequestOptions) =>
    handler(url, options),
  );
}

function jsonBody(value: unknown): string {
  return JSON.stringify(value);
}

const sessionCookies: SessionCookie[] = [
  { name: "multica_auth", value: "auth-cookie" },
  { name: "multica_csrf", value: "legacy-csrf" },
  { name: "multica_csrf_session", value: "session-csrf" },
  { name: "unrelated", value: "ignored" },
];

const linkPayload = {
  user: { id: "user-1", name: "Ada Lovelace", email: "ada@example.com" },
  workspaces: [
    { id: "ws-1", name: "Team One", slug: "team-one" },
    { id: "ws-2", name: "Team Two", slug: "team-two" },
  ],
  default_workspace_id: "ws-1",
  token: {
    id: "pat-1",
    name: "BayClaw Desktop",
    token_prefix: "mul_abc",
    expires_at: "2027-01-01T00:00:00Z",
    token: "mul_secret_token_value",
  },
};

describe("extractBayClawSessionCookies", () => {
  it("requires multica_auth and prefers multica_csrf_session", () => {
    expect(
      extractBayClawSessionCookies([{ name: "multica_csrf", value: "x" }]),
    ).toBeNull();
    expect(extractBayClawSessionCookies(sessionCookies)).toEqual({
      authCookie: "auth-cookie",
      csrfToken: "session-csrf",
      cookieHeader:
        "multica_auth=auth-cookie; multica_csrf=legacy-csrf; multica_csrf_session=session-csrf",
    });
  });

  it("falls back to the legacy CSRF cookie and ignores foreign cookies", () => {
    expect(
      extractBayClawSessionCookies([
        { name: "multica_auth", value: "a" },
        { name: "multica_csrf", value: "legacy" },
        { name: "session_id", value: "nope" },
      ]),
    ).toEqual({
      authCookie: "a",
      csrfToken: "legacy",
      cookieHeader: "multica_auth=a; multica_csrf=legacy",
    });
  });

  it("treats empty values as absent", () => {
    expect(
      extractBayClawSessionCookies([{ name: "multica_auth", value: "" }]),
    ).toBeNull();
  });
});

describe("linkDesktopSessionWithServer", () => {
  const baseOptions = {
    serverUrl: SERVER,
    cookieHeader: "multica_auth=a",
    csrfToken: "csrf",
    deviceName: "MacBook Pro",
    profileName: "helixhelm-default",
    allowSelfSignedCert: false,
  };

  it("exchanges the session for a device-scoped PAT", async () => {
    const request = requestJson((url, options) => {
      expect(url).toBe(`${SERVER}/api/desktop/session-link`);
      expect(options.method).toBe("POST");
      expect(options.headers?.Cookie).toBe("multica_auth=a");
      expect(options.headers?.["X-CSRF-Token"]).toBe("csrf");
      expect(JSON.parse(options.body ?? "{}")).toEqual({
        device_name: "MacBook Pro",
        profile_name: "helixhelm-default",
        expires_in_days: 90,
      });
      return { status: 200, body: jsonBody(linkPayload) };
    });

    const result = await linkDesktopSessionWithServer({
      ...baseOptions,
      requestJson: request,
    });
    expect(result).toEqual({
      kind: "linked",
      user: { id: "user-1", name: "Ada Lovelace", email: "ada@example.com" },
      workspaces: linkPayload.workspaces,
      defaultWorkspaceId: "ws-1",
      token: "mul_secret_token_value",
      tokenId: "pat-1",
      tokenExpiresAt: "2027-01-01T00:00:00Z",
      fallback: false,
    });
  });

  it("classifies 401 as signed out and rejects non-mul_ tokens", async () => {
    const signedOut = await linkDesktopSessionWithServer({
      ...baseOptions,
      requestJson: requestJson(() => ({ status: 401, body: "" })),
    });
    expect(signedOut).toEqual({ kind: "signed_out" });

    const forged = await linkDesktopSessionWithServer({
      ...baseOptions,
      requestJson: requestJson(() => ({
        status: 200,
        body: jsonBody({
          ...linkPayload,
          token: { ...linkPayload.token, token: "evil_token" },
        }),
      })),
    });
    expect(forged).toEqual({
      kind: "error",
      error: "Malformed session-link response.",
    });
  });

  it("falls back to /api/me + /api/workspaces + /api/tokens on 404", async () => {
    const calls: string[] = [];
    const request = requestJson((url, options) => {
      calls.push(`${options.method} ${url}`);
      if (url.endsWith("/api/desktop/session-link")) {
        return { status: 404, body: "" };
      }
      if (url.endsWith("/api/me")) {
        return {
          status: 200,
          body: jsonBody({
            id: "user-9",
            name: "Grace Hopper",
            email: "grace@example.com",
          }),
        };
      }
      if (url.endsWith("/api/workspaces")) {
        return {
          status: 200,
          body: jsonBody([{ id: "ws-9", name: "Fallback", slug: "fallback" }]),
        };
      }
      if (url.endsWith("/api/tokens")) {
        expect(JSON.parse(options.body ?? "{}")).toEqual({
          name: "BayClaw Desktop (helixhelm-default)",
          expires_in_days: 90,
        });
        return {
          status: 200,
          body: jsonBody({
            id: "pat-9",
            expires_at: "2027-02-01T00:00:00Z",
            token: "mul_fallback_token",
          }),
        };
      }
      throw new Error(`unexpected ${url}`);
    });

    const result = await linkDesktopSessionWithServer({
      ...baseOptions,
      requestJson: request,
    });
    expect(result).toMatchObject({
      kind: "linked",
      token: "mul_fallback_token",
      tokenId: "pat-9",
      defaultWorkspaceId: "ws-9",
      fallback: true,
    });
    expect(calls).toEqual([
      `POST ${SERVER}/api/desktop/session-link`,
      `GET ${SERVER}/api/me`,
      `GET ${SERVER}/api/workspaces`,
      `POST ${SERVER}/api/tokens`,
    ]);
  });

  it("reports a network failure as an error", async () => {
    const result = await linkDesktopSessionWithServer({
      ...baseOptions,
      requestJson: vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      }),
    });
    expect(result).toEqual({ kind: "error", error: "ECONNREFUSED" });
  });
});

describe("unlinkDesktopSessionOnServer", () => {
  const baseOptions = {
    serverUrl: SERVER,
    cookieHeader: "multica_auth=a",
    csrfToken: "csrf",
    tokenId: "pat-1",
    profileName: "helixhelm-default",
    deviceName: "MacBook Pro",
    allowSelfSignedCert: false,
  };

  it("posts the unlink request", async () => {
    const request = requestJson((url, options) => {
      expect(url).toBe(`${SERVER}/api/desktop/session-unlink`);
      expect(JSON.parse(options.body ?? "{}")).toEqual({
        token_id: "pat-1",
        profile_name: "helixhelm-default",
        device_name: "MacBook Pro",
      });
      return { status: 200, body: "{}" };
    });
    await expect(
      unlinkDesktopSessionOnServer({ ...baseOptions, requestJson: request }),
    ).resolves.toEqual({ ok: true });
  });

  it("falls back to DELETE /api/tokens/<id> on 404", async () => {
    const request = requestJson((url, options) => {
      if (url.endsWith("/api/desktop/session-unlink")) {
        return { status: 404, body: "" };
      }
      expect(url).toBe(`${SERVER}/api/tokens/pat-1`);
      expect(options.method).toBe("DELETE");
      return { status: 200, body: "" };
    });
    await expect(
      unlinkDesktopSessionOnServer({ ...baseOptions, requestJson: request }),
    ).resolves.toEqual({ ok: true });
  });

  it("never throws on a network failure", async () => {
    const result = await unlinkDesktopSessionOnServer({
      ...baseOptions,
      requestJson: vi.fn(async () => {
        throw new Error("offline");
      }),
    });
    expect(result).toEqual({ ok: false, error: "offline" });
  });
});

describe("renewDesktopPat", () => {
  const baseOptions = {
    serverUrl: SERVER,
    token: "mul_abc",
    allowSelfSignedCert: false,
  };

  it("reports renewed state and expiry", async () => {
    const request = requestJson((url, options) => {
      expect(url).toBe(`${SERVER}/api/tokens/current/renew`);
      expect(options.headers?.Authorization).toBe("Bearer mul_abc");
      return {
        status: 200,
        body: jsonBody({ renewed: true, expires_at: "2027-03-01T00:00:00Z" }),
      };
    });
    await expect(
      renewDesktopPat({ ...baseOptions, requestJson: request }),
    ).resolves.toEqual({
      status: "ok",
      renewed: true,
      expiresAt: "2027-03-01T00:00:00Z",
    });
  });

  it("classifies 401 as unauthorized and transport failures as errors", async () => {
    await expect(
      renewDesktopPat({
        ...baseOptions,
        requestJson: requestJson(() => ({ status: 401, body: "" })),
      }),
    ).resolves.toEqual({ status: "unauthorized" });

    await expect(
      renewDesktopPat({
        ...baseOptions,
        requestJson: vi.fn(async () => {
          throw new Error("boom");
        }),
      }),
    ).resolves.toEqual({ status: "error", error: "boom" });
  });
});

describe("local credentials", () => {
  it("writes a 0600 profile, seeds the global config, and preserves fields", async () => {
    const homeDir = await makeTempDir();
    const profileDir = join(homeDir, ".multica", "profiles", "desk");
    await mkdir(profileDir, { recursive: true });
    await writeFile(
      join(profileDir, "config.json"),
      jsonBody({ token: "old", workspace_id: "old-ws", custom: "keep" }),
    );

    const result = await writeUnifiedCliCredentials({
      homeDir,
      profileName: "desk",
      serverUrl: SERVER,
      token: "mul_new_token",
      workspaceId: "ws-1",
      deviceName: "MacBook Pro",
    });
    expect(result.globalSeeded).toBe(true);
    expect(result.globalManagedTokenSha256).toHaveLength(64);

    const profile = JSON.parse(
      await readFile(join(profileDir, "config.json"), "utf8"),
    );
    expect(profile).toMatchObject({
      server_url: SERVER,
      app_url: SERVER,
      token: "mul_new_token",
      workspace_id: "ws-1",
      device_name: "MacBook Pro",
      custom: "keep",
    });
    expect((await stat(join(profileDir, "config.json"))).mode & 0o777).toBe(
      0o600,
    );

    const global = JSON.parse(
      await readFile(join(homeDir, ".multica", "config.json"), "utf8"),
    );
    expect(global.token).toBe("mul_new_token");
    expect((await stat(join(homeDir, ".multica", "config.json"))).mode & 0o777).toBe(
      0o600,
    );
  });

  it("does not clobber a manually managed global token", async () => {
    const homeDir = await makeTempDir();
    await mkdir(join(homeDir, ".multica"), { recursive: true });
    await writeFile(
      join(homeDir, ".multica", "config.json"),
      jsonBody({ token: "mul_manual_token" }),
    );

    const result = await writeUnifiedCliCredentials({
      homeDir,
      profileName: "desk",
      serverUrl: SERVER,
      token: "mul_desktop_token",
    });
    expect(result.globalSeeded).toBe(false);
    expect(result.globalManagedTokenSha256).toBeNull();
    const global = JSON.parse(
      await readFile(join(homeDir, ".multica", "config.json"), "utf8"),
    );
    expect(global.token).toBe("mul_manual_token");
  });

  it("rotates the global token only when it still matches the tracked hash", async () => {
    const homeDir = await makeTempDir();
    const first = await writeUnifiedCliCredentials({
      homeDir,
      profileName: "desk",
      serverUrl: SERVER,
      token: "mul_first",
    });
    expect(first.globalSeeded).toBe(true);

    const second = await writeUnifiedCliCredentials({
      homeDir,
      profileName: "desk",
      serverUrl: SERVER,
      token: "mul_second",
      previousManagedGlobalTokenSha256: first.globalManagedTokenSha256,
    });
    expect(second.globalSeeded).toBe(true);
    const global = JSON.parse(
      await readFile(join(homeDir, ".multica", "config.json"), "utf8"),
    );
    expect(global.token).toBe("mul_second");

    // A third party replaces the global token: the shell must back off.
    await writeFile(
      join(homeDir, ".multica", "config.json"),
      jsonBody({ token: "mul_someone_else" }),
    );
    const third = await writeUnifiedCliCredentials({
      homeDir,
      profileName: "desk",
      serverUrl: SERVER,
      token: "mul_third",
      previousManagedGlobalTokenSha256: second.globalManagedTokenSha256,
    });
    expect(third.globalSeeded).toBe(false);
    expect(
      JSON.parse(await readFile(join(homeDir, ".multica", "config.json"), "utf8"))
        .token,
    ).toBe("mul_someone_else");
  });

  it("writes the managed Star integration file when asked", async () => {
    const homeDir = await makeTempDir();
    const starDataDir = await makeTempDir();
    const result = await writeUnifiedCliCredentials({
      homeDir,
      profileName: "desk",
      serverUrl: SERVER,
      token: "mul_token",
      workspaceId: "ws-1",
      starDataDir,
      cliBinary: "/usr/local/bin/multica",
    });
    expect(result.integrationPath).toBe(
      join(starDataDir, "private", "multica-integration.json"),
    );
    const integration = JSON.parse(
      await readFile(result.integrationPath as string, "utf8"),
    );
    expect(integration).toEqual({
      mode: "remote",
      binary: "/usr/local/bin/multica",
      profile: "desk",
      serverUrl: SERVER,
      webUrl: SERVER,
      workspaceId: "ws-1",
    });
    expect((await stat(result.integrationPath as string)).mode & 0o777).toBe(
      0o600,
    );
  });

  it("refuses invalid profile names and symlinked profile files", async () => {
    const homeDir = await makeTempDir();
    await expect(
      writeUnifiedCliCredentials({
        homeDir,
        profileName: "../escape",
        serverUrl: SERVER,
        token: "mul_token",
      }),
    ).rejects.toThrow(/profile name/i);

    const profileDir = join(homeDir, ".multica", "profiles", "desk");
    await mkdir(profileDir, { recursive: true });
    const outside = join(homeDir, "outside.json");
    await writeFile(outside, "{}");
    await symlink(outside, join(profileDir, "config.json"));
    await expect(
      writeUnifiedCliCredentials({
        homeDir,
        profileName: "desk",
        serverUrl: SERVER,
        token: "mul_token",
      }),
    ).rejects.toThrow(/symlink|regular/i);
  });

  it("clears only the managed token and preserves routing fields", async () => {
    const homeDir = await makeTempDir();
    const written = await writeUnifiedCliCredentials({
      homeDir,
      profileName: "desk",
      serverUrl: SERVER,
      token: "mul_token",
      workspaceId: "ws-1",
    });
    const cleared = await clearUnifiedCliCredentials({
      homeDir,
      profileName: "desk",
      trackedGlobalTokenSha256: written.globalManagedTokenSha256,
    });
    expect(cleared).toEqual({ profileCleared: true, globalCleared: true });

    const profile = JSON.parse(
      await readFile(join(homeDir, ".multica", "profiles", "desk", "config.json"), "utf8"),
    );
    expect(profile.token).toBeUndefined();
    expect(profile.server_url).toBe(SERVER);
    expect(profile.app_url).toBe(SERVER);
    expect(profile.workspace_id).toBe("ws-1");

    const global = JSON.parse(
      await readFile(join(homeDir, ".multica", "config.json"), "utf8"),
    );
    expect(global.token).toBeUndefined();
    expect(global.server_url).toBe(SERVER);

    // Re-clear is idempotent.
    await expect(
      clearUnifiedCliCredentials({ homeDir, profileName: "desk" }),
    ).resolves.toEqual({ profileCleared: false, globalCleared: false });
  });
});

describe("auth state", () => {
  it("round-trips metadata without persisting a raw token", async () => {
    const userDataDir = await makeTempDir();
    const state = {
      user: { id: "u1", name: "Ada", email: "ada@example.com" },
      workspaces: [{ id: "ws-1", name: "Team", slug: "team" }],
      activeWorkspaceId: "ws-1",
      profileName: "desk",
      patId: "pat-1",
      patSha256: "a".repeat(64),
      globalManagedTokenSha256: "b".repeat(64),
      tokenExpiresAt: "2027-01-01T00:00:00Z",
      lastSyncedAt: "2026-12-05T00:00:00Z",
      serverUrl: SERVER,
    };
    await writeUnifiedAuthState(userDataDir, state);

    const path = unifiedAuthStatePath(userDataDir);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    const raw = await readFile(path, "utf8");
    expect(raw).not.toContain("mul_");
    await expect(readUnifiedAuthState(userDataDir)).resolves.toEqual(state);
  });

  it("rejects a state file without serverUrl/profileName", async () => {
    const userDataDir = await makeTempDir();
    await writeFile(unifiedAuthStatePath(userDataDir), jsonBody({ user: null }));
    await expect(readUnifiedAuthState(userDataDir)).resolves.toBeNull();
  });
});

describe("UnifiedAuthManager", () => {
  const linkPayloadFor = (userId: string, email: string, name: string) => ({
    ...linkPayload,
    user: { id: userId, name, email },
  });

  function createManager(overrides: {
    homeDir: string;
    userDataDir: string;
    cookies: () => Promise<SessionCookie[]>;
    route: (url: string, options: UnifiedAuthHttpRequestOptions) => UnifiedAuthHttpResponse;
    applyOwnerIdentity?: (
      identity: { userId: string; email: string; displayName: string },
    ) => Promise<{ ok: boolean; setCookies: string[] }>;
    onChanged?: (snapshot: unknown) => void;
    onAuthTokenChanged?: UnifiedAuthManagerOptions["onAuthTokenChanged"];
    now?: () => Date;
  }) {
    const requestJsonMock = requestJson(overrides.route);
    const manager = new UnifiedAuthManager({
      serverUrl: SERVER,
      profileName: "desk",
      deviceName: "MacBook Pro",
      userDataDir: overrides.userDataDir,
      homeDir: overrides.homeDir,
      allowSelfSignedCert: false,
      requestJson: requestJsonMock,
      getCookies: overrides.cookies,
      ...(overrides.applyOwnerIdentity
        ? { applyOwnerIdentity: overrides.applyOwnerIdentity }
        : {}),
      ...(overrides.onChanged ? { onChanged: overrides.onChanged } : {}),
      ...(overrides.onAuthTokenChanged
        ? { onAuthTokenChanged: overrides.onAuthTokenChanged }
        : {}),
      ...(overrides.now ? { now: overrides.now } : {}),
      expiresInDays: 90,
    });
    return { manager, requestJsonMock };
  }

  it("links, writes credentials, and pushes the Star identity", async () => {
    const homeDir = await makeTempDir();
    const userDataDir = await makeTempDir();
    const applyOwnerIdentity = vi.fn(async () => ({
      ok: true,
      setCookies: ["helixhelm_local_auth=abc"],
    }));
    const { manager, requestJsonMock } = createManager({
      homeDir,
      userDataDir,
      cookies: async () => sessionCookies,
      route: () => ({ status: 200, body: jsonBody(linkPayload) }),
      applyOwnerIdentity,
    });

    const snapshot = await manager.syncFromSession();
    expect(snapshot.status).toBe("signed_in");
    expect(snapshot.user).toMatchObject({ id: "user-1", email: "ada@example.com" });
    expect(snapshot.workspaces).toHaveLength(2);
    expect(snapshot.profileLinked).toBe(true);
    expect(snapshot.starHandshake).toBe("ok");
    expect(requestJsonMock).toHaveBeenCalledTimes(1);
    expect(applyOwnerIdentity).toHaveBeenCalledWith({
      userId: "user-1",
      email: "ada@example.com",
      displayName: "Ada Lovelace",
    });

    const token = JSON.parse(
      await readFile(join(homeDir, ".multica", "profiles", "desk", "config.json"), "utf8"),
    ).token;
    expect(token).toBe("mul_secret_token_value");

    const state = await readUnifiedAuthState(userDataDir);
    expect(state?.user?.id).toBe("user-1");
    expect(JSON.stringify(state)).not.toContain("mul_secret_token_value");
  });

  it("skips re-minting while the same user and token are still valid", async () => {
    const homeDir = await makeTempDir();
    const userDataDir = await makeTempDir();
    const applyOwnerIdentity = vi.fn(async () => ({
      ok: true,
      setCookies: [],
    }));
    let calls = 0;
    const route = (url: string): UnifiedAuthHttpResponse => {
      if (url.endsWith("/api/me")) {
        calls += 1;
        return {
          status: 200,
          body: jsonBody({ id: "user-1", name: "Ada", email: "ada@example.com" }),
        };
      }
      if (url.endsWith("/api/desktop/session-link")) {
        calls += 1;
        return { status: 200, body: jsonBody(linkPayload) };
      }
      throw new Error(`unexpected ${url}`);
    };
    const { manager } = createManager({
      homeDir,
      userDataDir,
      cookies: async () => sessionCookies,
      route,
      applyOwnerIdentity,
      now: () => new Date("2026-12-05T00:00:00Z"),
    });

    await manager.syncFromSession();
    expect(calls).toBe(1);
    const second = await manager.syncFromSession();
    expect(second.status).toBe("signed_in");
    expect(calls).toBe(2); // only /api/me; no new PAT minted
    expect(second.tokenExpiresAt).toBe("2027-01-01T00:00:00Z");
    expect(applyOwnerIdentity).toHaveBeenCalledTimes(2);
  });

  it("rotates when the browser session switches accounts", async () => {
    const homeDir = await makeTempDir();
    const userDataDir = await makeTempDir();
    const onAuthTokenChanged = vi.fn();
    let currentUser = { id: "user-1", name: "Ada", email: "ada@example.com" };
    const route = (url: string): UnifiedAuthHttpResponse => {
      if (url.endsWith("/api/me")) {
        return { status: 200, body: jsonBody(currentUser) };
      }
      if (url.endsWith("/api/desktop/session-link")) {
        return {
          status: 200,
          body: jsonBody(linkPayloadFor(currentUser.id, currentUser.email, currentUser.name)),
        };
      }
      throw new Error(`unexpected ${url}`);
    };
    const { manager } = createManager({
      homeDir,
      userDataDir,
      cookies: async () => sessionCookies,
      route,
      onAuthTokenChanged,
      now: () => new Date("2026-12-05T00:00:00Z"),
    });

    await manager.syncFromSession();
    currentUser = { id: "user-2", name: "Grace", email: "grace@example.com" };
    const switched = await manager.syncFromSession();
    expect(switched.user).toMatchObject({ id: "user-2", email: "grace@example.com" });
    expect(onAuthTokenChanged).toHaveBeenNthCalledWith(1, expect.any(String), { userId: "user-1" });
    expect(onAuthTokenChanged).toHaveBeenNthCalledWith(2, expect.any(String), { userId: "user-2" });
    const state = await readUnifiedAuthState(userDataDir);
    expect(state?.user?.id).toBe("user-2");
  });

  it("clears local credentials when the browser session disappears", async () => {
    const homeDir = await makeTempDir();
    const userDataDir = await makeTempDir();
    let signedIn = true;
    const route = (url: string): UnifiedAuthHttpResponse => {
      if (url.endsWith("/api/me")) {
        return { status: 200, body: jsonBody(linkPayload.user) };
      }
      if (url.endsWith("/api/desktop/session-link")) {
        return { status: 200, body: jsonBody(linkPayload) };
      }
      if (url.endsWith("/api/desktop/session-unlink")) {
        return { status: 200, body: "{}" };
      }
      throw new Error(`unexpected ${url}`);
    };
    const { manager } = createManager({
      homeDir,
      userDataDir,
      cookies: async () => (signedIn ? sessionCookies : []),
      route,
      now: () => new Date("2026-12-05T00:00:00Z"),
    });

    await manager.syncFromSession();
    signedIn = false;
    const cleared = await manager.syncFromSession();
    expect(cleared.status).toBe("signed_out");
    expect(cleared.user).toBeNull();
    expect(await readUnifiedAuthState(userDataDir)).toBeNull();
    const profile = JSON.parse(
      await readFile(join(homeDir, ".multica", "profiles", "desk", "config.json"), "utf8"),
    );
    expect(profile.token).toBeUndefined();
  });

  it("unlinkDevice clears credentials and reports an unlinked state", async () => {
    const homeDir = await makeTempDir();
    const userDataDir = await makeTempDir();
    const route = (url: string): UnifiedAuthHttpResponse => {
      if (url.endsWith("/api/me")) {
        return { status: 200, body: jsonBody(linkPayload.user) };
      }
      if (url.endsWith("/api/desktop/session-link")) {
        return { status: 200, body: jsonBody(linkPayload) };
      }
      if (url.endsWith("/api/desktop/session-unlink")) {
        return { status: 404, body: "" };
      }
      if (url.includes("/api/tokens/pat-1")) {
        return { status: 200, body: "" };
      }
      throw new Error(`unexpected ${url}`);
    };
    const { manager } = createManager({
      homeDir,
      userDataDir,
      cookies: async () => sessionCookies,
      route,
      now: () => new Date("2026-12-05T00:00:00Z"),
    });

    await manager.syncFromSession();
    const unlinked = await manager.unlinkDevice();
    expect(unlinked.status).toBe("unlinked");
    expect(unlinked.profileLinked).toBe(false);
    expect(await readUnifiedAuthState(userDataDir)).toBeNull();
  });

  it("renews a near-expiry PAT without re-minting", async () => {
    const homeDir = await makeTempDir();
    const userDataDir = await makeTempDir();
    let renewed = 0;
    const route = (url: string): UnifiedAuthHttpResponse => {
      if (url.endsWith("/api/me")) {
        return { status: 200, body: jsonBody(linkPayload.user) };
      }
      if (url.endsWith("/api/desktop/session-link")) {
        return { status: 200, body: jsonBody(linkPayload) };
      }
      if (url.endsWith("/api/tokens/current/renew")) {
        renewed += 1;
        return {
          status: 200,
          body: jsonBody({ renewed: true, expires_at: "2027-04-01T00:00:00Z" }),
        };
      }
      throw new Error(`unexpected ${url}`);
    };
    const { manager } = createManager({
      homeDir,
      userDataDir,
      cookies: async () => sessionCookies,
      route,
      now: () => new Date("2026-12-05T00:00:00Z"),
    });

    await manager.syncFromSession();
    const state = await readUnifiedAuthState(userDataDir);
    await writeUnifiedAuthState(userDataDir, {
      ...(state as NonNullable<typeof state>),
      tokenExpiresAt: "2026-12-05T12:00:00Z",
    });
    await manager.initialize();

    const snapshot = await manager.renewIfNeeded();
    expect(renewed).toBe(1);
    expect(snapshot.status).toBe("signed_in");
    expect(snapshot.tokenExpiresAt).toBe("2027-04-01T00:00:00Z");
  });

  it("coalesces rapid scheduleSync calls into one sync", async () => {
    vi.useFakeTimers();
    const homeDir = await makeTempDir();
    const userDataDir = await makeTempDir();
    let links = 0;
    const route = (url: string): UnifiedAuthHttpResponse => {
      if (url.endsWith("/api/me")) {
        return {
          status: 200,
          body: jsonBody({ id: "user-1", name: "Ada", email: "ada@example.com" }),
        };
      }
      if (url.endsWith("/api/desktop/session-link")) {
        links += 1;
        return { status: 200, body: jsonBody(linkPayload) };
      }
      throw new Error(`unexpected ${url}`);
    };
    const { manager } = createManager({
      homeDir,
      userDataDir,
      cookies: async () => sessionCookies,
      route,
      now: () => new Date("2026-12-05T00:00:00Z"),
    });

    manager.scheduleSync();
    manager.scheduleSync();
    manager.scheduleSync();
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(links).toBe(1));
    manager.dispose();
  });

  it("exposes getActivePat internally and notifies onAuthTokenChanged on login, renewal, and unlink without leaking PAT into snapshots", async () => {
    const homeDir = await makeTempDir();
    const userDataDir = await makeTempDir();
    const onAuthTokenChanged = vi.fn();
    const snapshots: unknown[] = [];

    const route = (url: string): UnifiedAuthHttpResponse => {
      if (url.endsWith("/api/desktop/session-link")) {
        return { status: 200, body: jsonBody(linkPayload) };
      }
      if (url.endsWith("/api/tokens/current/renew")) {
        return {
          status: 200,
          body: jsonBody({ renewed: true, expires_at: "2027-06-01T00:00:00Z" }),
        };
      }
      if (url.endsWith("/api/desktop/session-unlink")) {
        return { status: 200, body: jsonBody({ ok: true }) };
      }
      throw new Error(`unexpected ${url}`);
    };

    const { manager } = createManager({
      homeDir,
      userDataDir,
      cookies: async () => sessionCookies,
      route,
      onChanged: (snap) => snapshots.push(snap),
      onAuthTokenChanged,
      now: () => new Date("2026-12-31T12:00:00Z"),
    });

    await manager.syncFromSession();
    expect(await manager.getActivePat()).toBe("mul_secret_token_value");
    expect(onAuthTokenChanged).toHaveBeenNthCalledWith(1, "mul_secret_token_value", { userId: linkPayload.user.id });

    await manager.renewIfNeeded();
    expect(await manager.getActivePat()).toBe("mul_secret_token_value");
    expect(onAuthTokenChanged).toHaveBeenNthCalledWith(2, "mul_secret_token_value", { userId: linkPayload.user.id });

    await manager.unlinkDevice();
    expect(await manager.getActivePat()).toBeNull();
    expect(onAuthTokenChanged).toHaveBeenNthCalledWith(3, null, { userId: null });
    expect(onAuthTokenChanged).toHaveBeenCalledTimes(3);

    for (const snap of [manager.getSnapshot(), ...snapshots]) {
      expect(JSON.stringify(snap)).not.toContain("mul_secret_token_value");
    }
  });
});
