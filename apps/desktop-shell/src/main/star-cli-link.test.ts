// @vitest-environment node
import { EventEmitter } from "node:events";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  extractConsentUrl,
  inspectStarCliLink,
  resolveStarProfileName,
  startStarCliConsentLogin,
  syncStarCliServerAndCa,
  type StarCliChild,
  type StarCliSpawn,
} from "./star-cli-link";

const SERVER = "https://bayclaw.example.com";
const tempDirs: string[] = [];

async function makeHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "star-cli-link-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

interface FakeChild {
  child: StarCliChild;
  stdout: EventEmitter;
  stderr: EventEmitter;
  exit: EventEmitter;
  killed: boolean;
}

function fakeChild(): FakeChild {
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const state = { killed: false };
  const child = Object.assign(new EventEmitter(), {
    stdout,
    stderr,
    exitCode: null,
    kill: () => {
      state.killed = true;
      return true;
    },
  });
  return {
    child: child as unknown as StarCliChild,
    stdout,
    stderr,
    exit: child,
    get killed() {
      return state.killed;
    },
  };
}

describe("resolveStarProfileName", () => {
  it("uses a safe instance id and falls back to the shared default", () => {
    expect(resolveStarProfileName("abc_123-XYZ")).toBe("helixhelm-abc_123-XYZ");
    expect(resolveStarProfileName("")).toBe("helixhelm-default");
    expect(resolveStarProfileName(null)).toBe("helixhelm-default");
    expect(resolveStarProfileName(undefined)).toBe("helixhelm-default");
    expect(resolveStarProfileName("../escape")).toBe("helixhelm-default");
    expect(resolveStarProfileName("bad space")).toBe("helixhelm-default");
  });
});

describe("extractConsentUrl", () => {
  it("prefers the same-origin auth URL and ignores another origin", () => {
    const text =
      "See https://evil.example.com/auth/consent?x=1\n" +
      "Open https://bayclaw.example.com/auth/consent?state=abc to continue.";
    expect(extractConsentUrl(text, SERVER)).toBe(
      "https://bayclaw.example.com/auth/consent?state=abc",
    );
  });

  it("returns null when no same-origin URL is printed", () => {
    expect(extractConsentUrl("Open https://other.example.com/login", SERVER)).toBeNull();
    expect(extractConsentUrl("", SERVER)).toBeNull();
  });

  it("falls back to another same-origin http URL", () => {
    expect(extractConsentUrl("Visit https://bayclaw.example.com/help first.", SERVER)).toBe(
      "https://bayclaw.example.com/help",
    );
  });
});

describe("inspectStarCliLink", () => {
  it("reports a linked profile that matches the server and CA", async () => {
    const homeDir = await makeHome();
    const profileDir = join(homeDir, ".multica", "profiles", "helixhelm-inst1");
    await mkdir(profileDir, { recursive: true });
    await writeFile(
      join(profileDir, "config.json"),
      JSON.stringify({
        token: "profile-token",
        server_url: SERVER,
        app_url: SERVER,
        workspace_id: "ws-1",
        ca_cert_file: join(homeDir, ".multica", "certs", "bayclaw-ca.pem"),
      }),
    );
    await mkdir(join(homeDir, ".multica", "certs"), { recursive: true });
    await writeFile(join(homeDir, ".multica", "certs", "bayclaw-ca.pem"), "ca");

    const status = await inspectStarCliLink({
      serverUrl: SERVER,
      instanceId: "inst1",
      homeDir,
      cliBinary: null,
    });
    expect(status).toMatchObject({
      profileName: "helixhelm-inst1",
      linked: true,
      serverMatches: true,
      caConfigured: true,
      serverUrl: SERVER,
      workspaceId: "ws-1",
    });
  });

  it("tolerates missing and corrupt profiles and a foreign server", async () => {
    const homeDir = await makeHome();
    const missing = await inspectStarCliLink({
      serverUrl: SERVER,
      instanceId: "inst1",
      homeDir,
      cliBinary: null,
    });
    expect(missing).toMatchObject({ linked: false, serverMatches: false, caConfigured: false });

    const profileDir = join(homeDir, ".multica", "profiles", "helixhelm-inst1");
    await mkdir(profileDir, { recursive: true });
    await writeFile(join(profileDir, "config.json"), "{not json");
    expect(
      await inspectStarCliLink({
        serverUrl: SERVER,
        instanceId: "inst1",
        homeDir,
        cliBinary: null,
      }),
    ).toMatchObject({ linked: false });

    await writeFile(
      join(profileDir, "config.json"),
      JSON.stringify({ token: "t", server_url: "https://other.example.com" }),
    );
    expect(
      await inspectStarCliLink({
        serverUrl: SERVER,
        instanceId: "inst1",
        homeDir,
        cliBinary: null,
      }),
    ).toMatchObject({ linked: true, serverMatches: false });
  });

  it("refuses to read a symlinked profile config", async () => {
    const homeDir = await makeHome();
    const profileDir = join(homeDir, ".multica", "profiles", "helixhelm-inst1");
    await mkdir(profileDir, { recursive: true });
    const real = join(homeDir, "real-config.json");
    await writeFile(real, JSON.stringify({ token: "t", server_url: SERVER }));
    await symlink(real, join(profileDir, "config.json"));

    expect(
      await inspectStarCliLink({
        serverUrl: SERVER,
        instanceId: "inst1",
        homeDir,
        cliBinary: null,
      }),
    ).toMatchObject({ linked: false });
  });
});

describe("syncStarCliServerAndCa", () => {
  it("preserves the token, workspace, and unknown fields without copying the global token", async () => {
    const homeDir = await makeHome();
    await mkdir(join(homeDir, ".multica", "profiles", "helixhelm-inst1"), {
      recursive: true,
    });
    const profilePath = join(
      homeDir,
      ".multica",
      "profiles",
      "helixhelm-inst1",
      "config.json",
    );
    await writeFile(
      profilePath,
      JSON.stringify({
        token: "profile-token",
        workspace_id: "ws-profile",
        custom: { keep: true },
      }),
    );
    await writeFile(
      join(homeDir, ".multica", "config.json"),
      JSON.stringify({ token: "global-token" }),
    );
    await mkdir(join(homeDir, ".multica", "certs"), { recursive: true });
    const caPath = join(homeDir, ".multica", "certs", "bayclaw-ca.pem");
    await writeFile(caPath, "ca");

    const result = await syncStarCliServerAndCa({
      serverUrl: SERVER,
      instanceId: "inst1",
      homeDir,
    });
    expect(result.ok).toBe(true);

    const saved = JSON.parse(await readFile(profilePath, "utf8")) as Record<string, unknown>;
    expect(saved).toMatchObject({
      token: "profile-token",
      workspace_id: "ws-profile",
      custom: { keep: true },
      server_url: SERVER,
      app_url: SERVER,
      ca_cert_file: caPath,
    });
    expect(saved.token).not.toBe("global-token");
    const mode = (await lstat(profilePath)).mode & 0o777;
    expect(mode).toBe(0o600);

    const global = JSON.parse(
      await readFile(join(homeDir, ".multica", "config.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(global.token).toBe("global-token");
  });

  it("refuses to write through a symlinked profile config", async () => {
    const homeDir = await makeHome();
    const profileDir = join(homeDir, ".multica", "profiles", "helixhelm-inst1");
    await mkdir(profileDir, { recursive: true });
    const real = join(homeDir, "target.json");
    await writeFile(real, JSON.stringify({ token: "keep" }));
    await symlink(real, join(profileDir, "config.json"));

    const result = await syncStarCliServerAndCa({
      serverUrl: SERVER,
      instanceId: "inst1",
      homeDir,
    });
    expect(result.ok).toBe(false);
    expect(JSON.parse(await readFile(real, "utf8")).token).toBe("keep");
  });
});

describe("startStarCliConsentLogin", () => {
  it("syncs the profile, spawns the CLI, and forwards the consent URL", async () => {
    const homeDir = await makeHome();
    await mkdir(join(homeDir, ".multica", "certs"), { recursive: true });
    const caPath = join(homeDir, ".multica", "certs", "bayclaw-ca.pem");
    await writeFile(caPath, "ca");

    const fake = fakeChild();
    const spawnMock = vi.fn(() => fake.child);
    const spawn = spawnMock as unknown as StarCliSpawn;
    const onConsentUrl = vi.fn();

    const promise = startStarCliConsentLogin({
      serverUrl: SERVER,
      instanceId: "inst1",
      homeDir,
      cliBinary: "/opt/bayclaw/bin/multica",
      spawn,
      baseEnv: { PATH: "/usr/bin" },
      onConsentUrl,
      timeoutMs: 1000,
    });

    await vi.waitFor(() => {
      expect(spawnMock).toHaveBeenCalled();
    });
    fake.stdout.emit("data", Buffer.from("Waiting for browser...\n"));
    fake.stdout.emit(
      "data",
      Buffer.from("Open https://bayclaw.example.com/auth/consent?code=1\n"),
    );
    fake.exit.emit("exit", 0, null);

    await expect(promise).resolves.toEqual({ ok: true });
    expect(onConsentUrl).toHaveBeenCalledWith(
      "https://bayclaw.example.com/auth/consent?code=1",
    );

    const [command, args, options] = spawnMock.mock.calls[0] as unknown as [
      string,
      string[],
      { env: NodeJS.ProcessEnv },
    ];
    expect(command).toBe("/opt/bayclaw/bin/multica");
    expect(args).toEqual([
      "--profile",
      "helixhelm-inst1",
      "auth",
      "login",
      "--server-url",
      SERVER,
      "--app-url",
      SERVER,
    ]);
    expect(options.env.BROWSER).toBe("true");
    expect(options.env.MULTICA_CA_CERT_FILE).toBe(caPath);
    expect(options.env.SSL_CERT_FILE).toBe(caPath);
  });

  it("ignores a foreign consent URL", async () => {
    const homeDir = await makeHome();
    const fake = fakeChild();
    const onConsentUrl = vi.fn();
    const spawnMock = vi.fn(() => fake.child);
    const promise = startStarCliConsentLogin({
      serverUrl: SERVER,
      instanceId: "inst2",
      homeDir,
      cliBinary: "/opt/bayclaw/bin/multica",
      spawn: spawnMock as unknown as StarCliSpawn,
      onConsentUrl,
      timeoutMs: 1000,
    });
    await vi.waitFor(() => {
      expect(spawnMock).toHaveBeenCalled();
    });
    fake.stderr.emit("data", Buffer.from("https://evil.example.com/auth/consent\n"));
    fake.exit.emit("exit", 0, null);

    await expect(promise).resolves.toEqual({ ok: true });
    expect(onConsentUrl).not.toHaveBeenCalled();
  });

  it("reports a non-zero exit code", async () => {
    const homeDir = await makeHome();
    const fake = fakeChild();
    const spawnMock = vi.fn(() => fake.child);
    const promise = startStarCliConsentLogin({
      serverUrl: SERVER,
      instanceId: "inst3",
      homeDir,
      cliBinary: "/opt/bayclaw/bin/multica",
      spawn: spawnMock as unknown as StarCliSpawn,
      onConsentUrl: vi.fn(),
      timeoutMs: 1000,
    });
    await vi.waitFor(() => {
      expect(spawnMock).toHaveBeenCalled();
    });
    fake.exit.emit("exit", 1, null);
    await expect(promise).resolves.toMatchObject({ ok: false });
  });

  it("kills the child and fails after the timeout", async () => {
    const homeDir = await makeHome();
    const fake = fakeChild();
    const promise = startStarCliConsentLogin({
      serverUrl: SERVER,
      instanceId: "inst4",
      homeDir,
      cliBinary: "/opt/bayclaw/bin/multica",
      spawn: vi.fn(() => fake.child) as unknown as StarCliSpawn,
      onConsentUrl: vi.fn(),
      timeoutMs: 20,
    });
    await expect(promise).resolves.toMatchObject({ ok: false });
    expect(fake.killed).toBe(true);
  });

  it("fails clearly when the CLI is missing", async () => {
    const homeDir = await makeHome();
    const result = await startStarCliConsentLogin({
      serverUrl: SERVER,
      instanceId: "inst5",
      homeDir,
      cliBinary: null,
      onConsentUrl: vi.fn(),
    });
    expect(result).toMatchObject({ ok: false });
  });
});
