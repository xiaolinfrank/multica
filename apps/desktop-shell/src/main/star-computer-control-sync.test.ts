// @vitest-environment node
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { syncStarComputerControlConfig } from "./star-computer-control-sync";

const HELIXHELM = "helixhelm-computer-control";
const CUA = "cua-computer";
let dataDir: string;
let stateDir: string;
let path: string;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "star-computer-control-"));
  stateDir = join(dataDir, "openclaw");
  path = join(stateDir, "openclaw.json");
  await mkdir(stateDir);
});

afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

describe("syncStarComputerControlConfig", () => {
  it.each([
    ["darwin", true, false, "coding"],
    ["win32", false, true, "minimal"],
    ["linux", false, true, "messaging"],
  ] as const)("enables the default provider on %s, including when the old CUA default was off", async (platform, helixEnabled, cuaEnabled, profile) => {
    const config = {
      models: { providers: { sample: { models: [] } } },
      mcp: { servers: { sample: {} } },
      channels: { sample: { enabled: true } },
      gateway: { mode: "local", port: 4318 },
      plugins: {
        entries: { [HELIXHELM]: { config: { sample: true } }, [CUA]: { enabled: false }, other: { enabled: true } },
        load: { paths: ["sample"] },
      },
      tools: { profile, alsoAllow: ["existing"], deny: ["computer"], other: true },
    };
    await writeFile(path, JSON.stringify(config));
    const options = { dataDir, platform, permissionsReady: true };
    await expect(syncStarComputerControlConfig(options)).resolves.toMatchObject({ changed: true, enabled: true });
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
      ...config,
      plugins: {
        ...config.plugins,
        entries: {
          ...config.plugins.entries,
          [HELIXHELM]: { enabled: helixEnabled, config: { sample: true, preference: "auto" } },
          [CUA]: { enabled: cuaEnabled },
        },
      },
      tools: { ...config.tools, alsoAllow: ["existing", "computer"] },
    });
    if (process.platform !== "win32") expect((await lstat(path)).mode & 0o777).toBe(0o600);
    expect(await readdir(stateDir)).toEqual(["openclaw.json"]);

    const neverWrite = vi.fn<typeof writeFile>();
    await expect(syncStarComputerControlConfig({ ...options, io: { writeFile: neverWrite } }))
      .resolves.toMatchObject({ changed: false, enabled: true });
    expect(neverWrite).not.toHaveBeenCalled();
  });

  it.each(["darwin", "win32", "linux"] as const)("respects explicit disablement on %s byte for byte", async (platform) => {
    const raw = `{"plugins":{"entries":{"${HELIXHELM}":{"enabled":false,"config":{"preference":"disabled"}},"${CUA}":{"enabled":false}}}}\n`;
    await writeFile(path, raw);
    await expect(syncStarComputerControlConfig({ dataDir, platform, permissionsReady: true }))
      .resolves.toEqual({ changed: false, enabled: false, reason: "user_disabled" });
    expect(await readFile(path, "utf8")).toBe(raw);
  });

  it.each(["auto", "invalid", undefined])("keeps both providers disabled without permission for preference %s", async (preference) => {
    const tools = { profile: "coding", alsoAllow: ["existing"] };
    await writeFile(path, JSON.stringify({
      plugins: { entries: { [HELIXHELM]: { enabled: true, config: { preference } }, [CUA]: { enabled: true } } },
      tools,
    }));
    await expect(syncStarComputerControlConfig({ dataDir, platform: "darwin", permissionsReady: false }))
      .resolves.toMatchObject({ changed: true, enabled: false });
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
      plugins: { entries: { [HELIXHELM]: { enabled: false, config: { preference: "auto" } }, [CUA]: { enabled: false } } },
      tools,
    });
    await expect(syncStarComputerControlConfig({ dataDir, platform: "darwin", permissionsReady: true }))
      .resolves.toMatchObject({ changed: true, enabled: true });
  });

  it.each([undefined, { profile: "full" }, { profile: "coding", alsoAllow: ["computer"] }])(
    "honors explicit enablement without native permission and preserves existing tool rules %j", async (tools) => {
      await writeFile(path, JSON.stringify({ plugins: { entries: { [HELIXHELM]: { config: { preference: "enabled" } } } }, tools }));
      await expect(syncStarComputerControlConfig({ dataDir, platform: "darwin", permissionsReady: false }))
        .resolves.toMatchObject({ changed: true, enabled: true });
      expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
        plugins: { entries: { [HELIXHELM]: { enabled: true, config: { preference: "enabled" } }, [CUA]: { enabled: false } } },
        ...(tools ? { tools } : {}),
      });
    },
  );

  it("adds the tool allowance for explicit enablement on a restricted profile", async () => {
    await writeFile(path, JSON.stringify({
      plugins: { entries: { [HELIXHELM]: { config: { preference: "enabled" } } } },
      tools: { profile: "minimal" },
    }));
    await syncStarComputerControlConfig({ dataDir, platform: "linux", permissionsReady: false });
    expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({
      tools: { profile: "minimal", alsoAllow: ["computer"] },
    });
  });

  it.each([undefined, "{", "null", "[]", '{"plugins":[]}'])("leaves a missing or unusable config intact: %j", async (raw) => {
    if (raw !== undefined) await writeFile(path, raw);
    await expect(syncStarComputerControlConfig({ dataDir, platform: "darwin", permissionsReady: true }))
      .resolves.toMatchObject({ changed: false, enabled: false });
    if (raw === undefined) {
      expect(await readdir(stateDir)).toEqual([]);
    } else {
      expect(await readFile(path, "utf8")).toBe(raw);
    }
  });

  it.skipIf(process.platform === "win32")("refuses a symlinked config file", async () => {
    const target = join(dataDir, "target.json");
    await writeFile(target, "{}");
    await symlink(target, path, "file");
    await expect(syncStarComputerControlConfig({ dataDir, platform: "darwin", permissionsReady: true }))
      .resolves.toMatchObject({ changed: false, enabled: false });
    expect((await lstat(path)).isSymbolicLink()).toBe(true);
    expect(await readFile(target, "utf8")).toBe("{}");
  });

  it("refuses a symlinked OpenClaw directory", async () => {
    const target = join(dataDir, "target");
    await rename(stateDir, target);
    await writeFile(join(target, "openclaw.json"), "{}");
    await symlink(target, stateDir, "junction");
    await expect(syncStarComputerControlConfig({ dataDir, platform: "linux", permissionsReady: true }))
      .resolves.toMatchObject({ changed: false, enabled: false });
    expect(await readFile(join(target, "openclaw.json"), "utf8")).toBe("{}");
  });

  it("cleans up the temporary file if rename fails and leaves the original available for retry", async () => {
    await writeFile(path, "{}");
    const options = { dataDir, platform: "darwin", permissionsReady: true } as const;
    const failure = new Error("rename failed");
    await expect(syncStarComputerControlConfig({ ...options, io: { rename: vi.fn().mockRejectedValue(failure) } }))
      .rejects.toBe(failure);
    expect(await readFile(path, "utf8")).toBe("{}");
    expect(await readdir(stateDir)).toEqual(["openclaw.json"]);
    await expect(syncStarComputerControlConfig(options)).resolves.toMatchObject({ changed: true, enabled: true });
  });

  it("preserves a config edited during the write", async () => {
    await writeFile(path, "{}");
    const updated = JSON.stringify({ plugins: { entries: { [HELIXHELM]: { config: { preference: "disabled" } } } } });
    await expect(syncStarComputerControlConfig({
      dataDir,
      platform: "darwin",
      permissionsReady: true,
      io: { writeFile: async (file, content, options) => {
        await writeFile(file, content, options);
        await writeFile(path, updated);
      } },
    })).resolves.toMatchObject({ changed: false, reason: "config_changed" });
    expect(await readFile(path, "utf8")).toBe(updated);
    expect(await readdir(stateDir)).toEqual(["openclaw.json"]);
  });

  it("does not modify configs on an unsupported platform", async () => {
    await writeFile(path, "{}");
    await expect(syncStarComputerControlConfig({ dataDir, platform: "freebsd", permissionsReady: true }))
      .resolves.toMatchObject({ changed: false, enabled: false });
    expect(await readFile(path, "utf8")).toBe("{}");
  });
});
