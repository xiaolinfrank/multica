// @vitest-environment node
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ShellConfig } from "../shared/types";
import {
  coerceHerdrConfig,
  coerceShellConfig,
  coerceStarCapabilities,
  coerceStarConfig,
  coerceTunnelConfig,
  defaultStarCapabilities,
  defaultTunnelConfig,
  isValidCanonicalHost,
  isValidCollabHost,
  isValidLanAddr,
  isValidRuntimeManifestPath,
  loadShellConfig,
  resolveTunnelConfig,
  saveShellConfig,
  validateShellConfigPayload,
} from "./config";

let workDir: string;

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), "bayclaw-shell-config-"));
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

const userConfigPath = (): string => join(workDir, "userData", "shell-config.json");
const bundledConfigPath = (): string => join(workDir, "resources", "shell-defaults.json");

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, JSON.stringify(value), "utf8");
}

describe("loadShellConfig", () => {
  it("prefers the CLI flag over the environment and persisted files", async () => {
    await writeJson(userConfigPath(), {
      serverUrl: "https://persisted.example.com",
      allowSelfSignedCert: false,
    });

    const loaded = await loadShellConfig({
      userConfigPath: userConfigPath(),
      env: {
        BAYCLAW_SHELL_URL: "https://env.example.com",
        BAYCLAW_ALLOW_SELF_SIGNED_CERT: "1",
        BAYCLAW_COLLAB_SPACE_HOST: "cli-nas.example.internal",
      },
      argv: ["electron", ".", "--url=http://localhost:13000/"],
    });

    expect(loaded.source).toBe("cli");
    expect(loaded.config).toEqual({
      serverUrl: "http://localhost:13000",
      allowSelfSignedCert: true,
      collabSpaceHostOverride: "cli-nas.example.internal",
    });
  });

  it("falls back to the environment when no CLI flag is present", async () => {
    const loaded = await loadShellConfig({
      userConfigPath: userConfigPath(),
      env: { BAYCLAW_SHELL_URL: "https://env.example.com/" },
      argv: [],
    });

    expect(loaded.source).toBe("cli");
    expect(loaded.config?.serverUrl).toBe("https://env.example.com");
    expect(loaded.config?.allowSelfSignedCert).toBe(false);
  });

  it("ignores an invalid CLI URL and uses the persisted config", async () => {
    await writeJson(userConfigPath(), {
      serverUrl: "https://persisted.example.com/",
      allowSelfSignedCert: true,
    });

    const loaded = await loadShellConfig({
      userConfigPath: userConfigPath(),
      env: {},
      argv: ["electron", ".", "--url=http://persisted.example.com"],
    });

    expect(loaded.source).toBe("user");
    expect(loaded.config).toEqual({
      serverUrl: "https://persisted.example.com",
      allowSelfSignedCert: true,
    });
  });

  it("reads the persisted user config before bundled defaults", async () => {
    await writeJson(userConfigPath(), {
      serverUrl: "https://persisted.example.com",
      allowSelfSignedCert: false,
      collabSpaceHostOverride: "nas.example.internal",
    });
    await writeJson(bundledConfigPath(), {
      serverUrl: "https://bundled.example.com",
      allowSelfSignedCert: false,
    });

    const loaded = await loadShellConfig({
      userConfigPath: userConfigPath(),
      bundledDefaultsPath: bundledConfigPath(),
      env: {},
      argv: [],
    });

    expect(loaded.source).toBe("user");
    expect(loaded.config?.serverUrl).toBe("https://persisted.example.com");
    expect(loaded.config?.collabSpaceHostOverride).toBe("nas.example.internal");
  });

  it("uses bundled defaults when nothing else exists", async () => {
    await writeJson(bundledConfigPath(), {
      serverUrl: "https://bundled.example.com/",
      allowSelfSignedCert: true,
    });

    const loaded = await loadShellConfig({
      userConfigPath: userConfigPath(),
      bundledDefaultsPath: bundledConfigPath(),
      env: {},
      argv: [],
    });

    expect(loaded.source).toBe("bundled");
    expect(loaded.config?.serverUrl).toBe("https://bundled.example.com");
    expect(loaded.config?.allowSelfSignedCert).toBe(true);
  });

  it("falls back to bundled defaults when the user file is not JSON", async () => {
    await mkdir(join(workDir, "userData"), { recursive: true });
    await writeFile(userConfigPath(), "{not json", "utf8");
    await writeJson(bundledConfigPath(), {
      serverUrl: "https://bundled.example.com",
      allowSelfSignedCert: false,
    });

    const loaded = await loadShellConfig({
      userConfigPath: userConfigPath(),
      bundledDefaultsPath: bundledConfigPath(),
      env: {},
      argv: [],
    });

    expect(loaded.source).toBe("bundled");
  });

  it("falls back to bundled defaults when the user file fails validation", async () => {
    await writeJson(userConfigPath(), {
      serverUrl: "http://remote.example.com",
      allowSelfSignedCert: false,
    });
    await writeJson(bundledConfigPath(), {
      serverUrl: "https://bundled.example.com",
      allowSelfSignedCert: false,
    });

    const loaded = await loadShellConfig({
      userConfigPath: userConfigPath(),
      bundledDefaultsPath: bundledConfigPath(),
      env: {},
      argv: [],
    });

    expect(loaded.source).toBe("bundled");
  });

  it("returns none and null when no configuration exists", async () => {
    const loaded = await loadShellConfig({
      userConfigPath: userConfigPath(),
      env: {},
      argv: [],
    });
    expect(loaded).toEqual({ config: null, source: "none" });
  });

  it("drops an invalid NAS override from a persisted file", async () => {
    await writeJson(userConfigPath(), {
      serverUrl: "https://persisted.example.com",
      allowSelfSignedCert: false,
      collabSpaceHostOverride: "nas host/with slash",
    });

    const loaded = await loadShellConfig({
      userConfigPath: userConfigPath(),
      env: {},
      argv: [],
    });

    expect(loaded.config?.collabSpaceHostOverride).toBeUndefined();
  });
});

describe("saveShellConfig", () => {
  const baseConfig: ShellConfig = {
    serverUrl: "https://bayclaw.example.com/",
    allowSelfSignedCert: false,
  };

  it("writes a normalized config that reloads identically", async () => {
    const saved = await saveShellConfig(userConfigPath(), baseConfig);
    expect(saved.serverUrl).toBe("https://bayclaw.example.com");

    const loaded = await loadShellConfig({
      userConfigPath: userConfigPath(),
      env: {},
      argv: [],
    });

    expect(loaded.source).toBe("user");
    expect(loaded.config).toEqual(saved);
  });

  it("writes the file with 0600 permissions", async () => {
    await saveShellConfig(userConfigPath(), baseConfig);
    const info = await stat(userConfigPath());
    expect(info.mode & 0o777).toBe(0o600);
  });

  it("persists the self-signed flag and a valid override", async () => {
    const saved = await saveShellConfig(userConfigPath(), {
      serverUrl: "https://bayclaw.example.com",
      allowSelfSignedCert: true,
      collabSpaceHostOverride: "nas.example.internal",
    });

    expect(saved).toEqual({
      serverUrl: "https://bayclaw.example.com",
      allowSelfSignedCert: true,
      collabSpaceHostOverride: "nas.example.internal",
    });
    expect(JSON.parse(await readFile(userConfigPath(), "utf8"))).toEqual(saved);
  });

  it("rejects an invalid or insecure server URL", async () => {
    await expect(
      saveShellConfig(userConfigPath(), {
        serverUrl: "http://remote.example.com",
        allowSelfSignedCert: false,
      }),
    ).rejects.toThrow(/Invalid server URL/);
    await expect(
      saveShellConfig(userConfigPath(), {
        serverUrl: "https://user:pass@bayclaw.example.com",
        allowSelfSignedCert: false,
      }),
    ).rejects.toThrow(/Invalid server URL/);
  });

  it("rejects an invalid NAS override", async () => {
    await expect(
      saveShellConfig(userConfigPath(), {
        serverUrl: "https://bayclaw.example.com",
        allowSelfSignedCert: false,
        collabSpaceHostOverride: "nas host",
      }),
    ).rejects.toThrow(/Invalid NAS host override/);
  });
});

describe("coerceShellConfig", () => {
  it("rejects non-objects and arrays", () => {
    expect(coerceShellConfig(null)).toBeNull();
    expect(coerceShellConfig("https://bayclaw.example.com")).toBeNull();
    expect(coerceShellConfig([])).toBeNull();
  });

  it("defaults allowSelfSignedCert to false unless strictly true", () => {
    expect(
      coerceShellConfig({
        serverUrl: "https://bayclaw.example.com",
        allowSelfSignedCert: "yes",
      }),
    ).toEqual({
      serverUrl: "https://bayclaw.example.com",
      allowSelfSignedCert: false,
    });
  });
});

describe("isValidCollabHost", () => {
  it("accepts hostnames and IP literals", () => {
    expect(isValidCollabHost("nas.example.internal")).toBe(true);
    expect(isValidCollabHost("192.0.2.10")).toBe(true);
    expect(isValidCollabHost("2001:db8::10")).toBe(true);
    expect(isValidCollabHost("[2001:db8::10]")).toBe(true);
    expect(isValidCollabHost("team-nas")).toBe(true);
  });

  it("rejects slashes, whitespace, credentials, control characters, and empties", () => {
    expect(isValidCollabHost("")).toBe(false);
    expect(isValidCollabHost("   ")).toBe(false);
    expect(isValidCollabHost(" nas.example.internal")).toBe(false);
    expect(isValidCollabHost("nas.example.internal ")).toBe(false);
    expect(isValidCollabHost("nas host")).toBe(false);
    expect(isValidCollabHost("nas/example")).toBe(false);
    expect(isValidCollabHost("nas\\example")).toBe(false);
    expect(isValidCollabHost("user@nas.example.internal")).toBe(false);
    expect(isValidCollabHost("nas.example.internal?x=1")).toBe(false);
    expect(isValidCollabHost("nas.example.internal\u0000")).toBe(false);
  });

  it("rejects malformed DNS labels", () => {
    expect(isValidCollabHost(".nas.example.internal")).toBe(false);
    expect(isValidCollabHost("nas..example.internal")).toBe(false);
    expect(isValidCollabHost(`${"a".repeat(64)}.example.internal`)).toBe(false);
    expect(isValidCollabHost("nas example.internal")).toBe(false);
  });
});

describe("validateShellConfigPayload", () => {
  it("normalizes valid payloads including optional NAS host override", () => {
    expect(
      validateShellConfigPayload({
        serverUrl: "https://bayclaw.example.com/",
        allowSelfSignedCert: true,
        collabSpaceHostOverride: " 192.0.2.10 ",
        extraIgnored: "nope",
      }),
    ).toEqual({
      ok: true,
      config: {
        serverUrl: "https://bayclaw.example.com",
        allowSelfSignedCert: true,
        collabSpaceHostOverride: "192.0.2.10",
      },
    });
  });

  it("rejects invalid server URLs", () => {
    const result = validateShellConfigPayload({ serverUrl: "http://remote.example.com" });
    expect(result.ok).toBe(false);
  });

  it("explicitly rejects malformed non-empty collabSpaceHostOverride", () => {
    const badHost = validateShellConfigPayload({
      serverUrl: "https://bayclaw.example.com",
      collabSpaceHostOverride: "nas host with spaces",
    });
    expect(badHost.ok).toBe(false);

    const badType = validateShellConfigPayload({
      serverUrl: "https://bayclaw.example.com",
      collabSpaceHostOverride: 123,
    });
    expect(badType.ok).toBe(false);
  });

  it("allows empty or omitted collabSpaceHostOverride", () => {
    expect(
      validateShellConfigPayload({
        serverUrl: "https://bayclaw.example.com",
        allowSelfSignedCert: false,
        collabSpaceHostOverride: "   ",
      }),
    ).toEqual({
      ok: true,
      config: {
        serverUrl: "https://bayclaw.example.com",
        allowSelfSignedCert: false,
      },
    });
  });
});

describe("ShellConfig v2 — star and herdr", () => {
  it("loads a v1 payload unchanged with star and herdr undefined", () => {
    const config = coerceShellConfig({
      serverUrl: "https://bayclaw.example.com",
      allowSelfSignedCert: false,
    });
    expect(config).toEqual({
      serverUrl: "https://bayclaw.example.com",
      allowSelfSignedCert: false,
    });
    expect(config?.star).toBeUndefined();
    expect(config?.herdr).toBeUndefined();
    expect(config?.schemaVersion).toBeUndefined();
  });

  it("coerces star defaults from an enabled payload", () => {
    expect(coerceStarConfig({ enabled: true })).toEqual({
      enabled: true,
      mode: "local",
      defaultLanding: "star",
    });
    expect(coerceStarConfig({ enabled: false })).toEqual({
      enabled: false,
      mode: "local",
      defaultLanding: "bayclaw",
    });
  });

  it("keeps valid star fields and drops unsafe ones", () => {
    const star = coerceStarConfig({
      enabled: true,
      mode: "remote",
      defaultLanding: "last",
      instanceDir: "  /tmp/star  ",
      remoteUrl: "https://star.example.com/",
      runtimeManifestPath: "/downloads/star-runtime/latest.json",
    });
    expect(star).toEqual({
      enabled: true,
      mode: "remote",
      defaultLanding: "last",
      instanceDir: "/tmp/star",
      remoteUrl: "https://star.example.com",
      runtimeManifestPath: "/downloads/star-runtime/latest.json",
    });

    expect(
      coerceStarConfig({
        enabled: true,
        mode: "bogus",
        defaultLanding: "bogus",
        instanceDir: "bad\u0000path",
        remoteUrl: "http://remote.example.com",
        runtimeManifestPath: "/a/../b",
      }),
    ).toEqual({ enabled: true, mode: "local", defaultLanding: "star" });
  });

  it("validates runtime manifest paths", () => {
    expect(isValidRuntimeManifestPath("/downloads/star-runtime/latest.json")).toBe(true);
    expect(isValidRuntimeManifestPath("downloads/latest.json")).toBe(false);
    expect(isValidRuntimeManifestPath("/a/../b")).toBe(false);
    expect(isValidRuntimeManifestPath("/a\u0001b")).toBe(false);
  });

  it("defaults herdr flags to enabled", () => {
    expect(coerceHerdrConfig({})).toEqual({
      enabled: true,
      autoDiscoverAgents: true,
    });
    expect(coerceHerdrConfig({ enabled: false, autoDiscoverAgents: false })).toEqual({
      enabled: false,
      autoDiscoverAgents: false,
    });
  });

  it("rejects an invalid remote URL in a validated payload", () => {
    const result = validateShellConfigPayload({
      serverUrl: "https://bayclaw.example.com",
      star: { enabled: true, mode: "remote", remoteUrl: "http://remote.example.com" },
    });
    expect(result.ok).toBe(false);

    const missing = validateShellConfigPayload({
      serverUrl: "https://bayclaw.example.com",
      star: { enabled: true, mode: "remote" },
    });
    expect(missing.ok).toBe(false);

    const valid = validateShellConfigPayload({
      serverUrl: "https://bayclaw.example.com",
      star: {
        enabled: true,
        mode: "remote",
        remoteUrl: "https://star.example.com/",
      },
      herdr: { enabled: true, autoDiscoverAgents: false },
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.config.star).toEqual({
        enabled: true,
        mode: "remote",
        defaultLanding: "star",
        remoteUrl: "https://star.example.com",
      });
      expect(valid.config.herdr).toEqual({
        enabled: true,
        autoDiscoverAgents: false,
      });
      expect(valid.config.schemaVersion).toBe(2);
    }
  });

  it("rejects malformed star and herdr payload shapes", () => {
    expect(
      validateShellConfigPayload({
        serverUrl: "https://bayclaw.example.com",
        star: "yes",
      }).ok,
    ).toBe(false);
    expect(
      validateShellConfigPayload({
        serverUrl: "https://bayclaw.example.com",
        star: { enabled: "yes" },
      }).ok,
    ).toBe(false);
    expect(
      validateShellConfigPayload({
        serverUrl: "https://bayclaw.example.com",
        herdr: { autoDiscoverAgents: "yes" },
      }).ok,
    ).toBe(false);
    expect(
      validateShellConfigPayload({
        serverUrl: "https://bayclaw.example.com",
        star: { runtimeManifestPath: "not/rooted" },
      }).ok,
    ).toBe(false);
  });

  it("leaves the Star floating orb preference unset in older configs", () => {
    expect(coerceStarConfig({ enabled: true })).not.toHaveProperty("floatingEnabled");
  });

  it.each([true, false])("preserves floatingEnabled: %s through validation, save and load", async (floatingEnabled) => {
    const validated = validateShellConfigPayload({
      serverUrl: "https://bayclaw.example.com",
      star: { enabled: true, floatingEnabled },
    });
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    expect(validated.config.star?.floatingEnabled).toBe(floatingEnabled);
    const filePath = userConfigPath();
    await saveShellConfig(filePath, validated.config);
    const loaded = await loadShellConfig({ userConfigPath: filePath, env: {}, argv: [] });
    expect(loaded.config?.star?.floatingEnabled).toBe(floatingEnabled);
  });

  it.each(["false", 0, null])("rejects a non-boolean floatingEnabled: %j in settings", (floatingEnabled) => {
    expect(coerceStarConfig({ enabled: true, floatingEnabled })).not.toHaveProperty("floatingEnabled");
    expect(validateShellConfigPayload({
      serverUrl: "https://bayclaw.example.com",
      star: { enabled: true, floatingEnabled },
    })).toEqual({ ok: false, error: "Invalid Star configuration: floatingEnabled must be a boolean." });
  });

  it("parses and persists the optional star.autoUpdate flag", async () => {
    expect(coerceStarConfig({ enabled: true, autoUpdate: true })?.autoUpdate).toBe(true);
    expect(coerceStarConfig({ enabled: true, autoUpdate: false })?.autoUpdate).toBe(
      false,
    );
    expect(coerceStarConfig({ enabled: true })?.autoUpdate).toBeUndefined();
    expect(
      coerceStarConfig({ enabled: true, autoUpdate: "yes" })?.autoUpdate,
    ).toBeUndefined();

    const saved = await saveShellConfig(userConfigPath(), {
      serverUrl: "https://bayclaw.example.com",
      allowSelfSignedCert: false,
      star: {
        enabled: true,
        mode: "local",
        defaultLanding: "star",
        autoUpdate: false,
      },
    });
    expect(saved.star?.autoUpdate).toBe(false);
    const raw = JSON.parse(await readFile(userConfigPath(), "utf8")) as {
      star?: { autoUpdate?: boolean };
    };
    expect(raw.star?.autoUpdate).toBe(false);

    const loaded = await loadShellConfig({
      userConfigPath: userConfigPath(),
      env: {},
      argv: [],
    });
    expect(loaded.config?.star?.autoUpdate).toBe(false);

    const omitted = await saveShellConfig(userConfigPath(), {
      serverUrl: "https://bayclaw.example.com",
      allowSelfSignedCert: false,
      star: { enabled: true, mode: "local", defaultLanding: "star" },
    });
    expect(omitted.star?.autoUpdate).toBeUndefined();
  });

  it("rejects a non-boolean star.autoUpdate", () => {
    expect(
      validateShellConfigPayload({
        serverUrl: "https://bayclaw.example.com",
        star: { enabled: true, autoUpdate: "yes" },
      }).ok,
    ).toBe(false);
  });

  it("parses, normalizes, and validates optional star.capabilities", async () => {
    expect(defaultStarCapabilities()).toEqual({
      llm: "managed",
      embedding: "managed",
      webSearch: "managed",
      imageGen: "managed",
    });
    expect(coerceStarCapabilities({ llm: "byok", embedding: "invalid", imageGen: "invalid" })).toEqual({
      llm: "byok",
      embedding: "managed",
      webSearch: "managed",
      imageGen: "managed",
    });

    const coerced = coerceStarConfig({
      enabled: true,
      capabilities: { webSearch: "byok" },
    });
    expect(coerced?.capabilities).toEqual({
      llm: "managed",
      embedding: "managed",
      webSearch: "byok",
      imageGen: "managed",
    });

    expect(
      validateShellConfigPayload({
        serverUrl: "https://bayclaw.example.com",
        star: { enabled: true, capabilities: { llm: "byok", webSearch: "managed" } },
      }).ok,
    ).toBe(true);
    expect(
      validateShellConfigPayload({
        serverUrl: "https://bayclaw.example.com",
        star: { enabled: true, capabilities: { imageGen: "unknown" } },
      }).ok,
    ).toBe(false);
    expect(
      validateShellConfigPayload({
        serverUrl: "https://bayclaw.example.com",
        star: { enabled: true, capabilities: "managed" },
      }).ok,
    ).toBe(false);

    const saved = await saveShellConfig(userConfigPath(), {
      serverUrl: "https://bayclaw.example.com",
      allowSelfSignedCert: false,
      star: {
        enabled: true,
        mode: "local",
        defaultLanding: "star",
        capabilities: { llm: "managed", embedding: "byok", webSearch: "managed", imageGen: "byok" },
      },
    });
    expect(saved.star?.capabilities).toEqual({
      llm: "managed",
      embedding: "byok",
      webSearch: "managed",
      imageGen: "byok",
    });
    const loaded = await loadShellConfig({
      userConfigPath: userConfigPath(),
      env: {},
      argv: [],
    });
    expect(loaded.config?.star?.capabilities).toEqual({
      llm: "managed",
      embedding: "byok",
      webSearch: "managed",
      imageGen: "byok",
    });
  });

  it("persists star and herdr with schemaVersion 2", async () => {
    const saved = await saveShellConfig(userConfigPath(), {
      serverUrl: "https://bayclaw.example.com",
      allowSelfSignedCert: false,
      star: { enabled: true, mode: "attached", defaultLanding: "star" },
      herdr: { enabled: true, autoDiscoverAgents: true },
    });
    expect(saved.schemaVersion).toBe(2);
    expect(saved.star).toEqual({
      enabled: true,
      mode: "attached",
      defaultLanding: "star",
    });

    const loaded = await loadShellConfig({
      userConfigPath: userConfigPath(),
      env: {},
      argv: [],
    });
    expect(loaded.config).toEqual(saved);
    expect(JSON.parse(await readFile(userConfigPath(), "utf8"))).toEqual(saved);
  });

  it("omits schemaVersion when neither star nor herdr is present", async () => {
    const saved = await saveShellConfig(userConfigPath(), baseConfigForV1());
    expect(saved.schemaVersion).toBeUndefined();
    expect(saved.star).toBeUndefined();
    expect(saved.herdr).toBeUndefined();
  });

  it("rejects saving remote star without a valid remote URL", async () => {
    await expect(
      saveShellConfig(userConfigPath(), {
        serverUrl: "https://bayclaw.example.com",
        allowSelfSignedCert: false,
        star: { enabled: true, mode: "remote", defaultLanding: "star" },
      }),
    ).rejects.toThrow(/Invalid Star remote URL/);
  });

  it("attaches star config from CLI environment overrides", async () => {
    const loaded = await loadShellConfig({
      userConfigPath: userConfigPath(),
      env: {
        BAYCLAW_SHELL_URL: "https://bayclaw.example.com",
        BAYCLAW_STAR_ENABLED: "true",
        BAYCLAW_STAR_MODE: "remote",
        BAYCLAW_STAR_INSTANCE_DIR: "/tmp/star",
        BAYCLAW_STAR_REMOTE_URL: "https://star.example.com/",
      },
      argv: [],
    });
    expect(loaded.source).toBe("cli");
    expect(loaded.config?.star).toEqual({
      enabled: true,
      mode: "remote",
      defaultLanding: "star",
      instanceDir: "/tmp/star",
      remoteUrl: "https://star.example.com",
    });
  });

  it("attaches an attached-mode star config by default for CLI", async () => {
    const loaded = await loadShellConfig({
      userConfigPath: userConfigPath(),
      env: {
        BAYCLAW_SHELL_URL: "https://bayclaw.example.com",
        BAYCLAW_STAR_ENABLED: "1",
      },
      argv: [],
    });
    expect(loaded.config?.star).toEqual({
      enabled: true,
      mode: "attached",
      defaultLanding: "star",
    });
  });

  it("normalizes, validates, persists, and defaults tunnel configuration", async () => {
    expect(defaultTunnelConfig()).toEqual({ enabled: false });
    expect(resolveTunnelConfig(baseConfigForV1())).toEqual({ enabled: false });

    expect(isValidCanonicalHost("bayclaw.example.com")).toBe(true);
    expect(isValidCanonicalHost("bayclaw.example.com:443")).toBe(false);
    expect(isValidCanonicalHost("https://bayclaw.example.com")).toBe(false);

    expect(isValidLanAddr("10.0.0.10:13000")).toBe(true);
    expect(isValidLanAddr("[::1]:13000")).toBe(true);
    expect(isValidLanAddr("10.0.0.10")).toBe(false);
    expect(isValidLanAddr("10.0.0.10:99999")).toBe(false);

    expect(
      coerceTunnelConfig({
        enabled: true,
        canonicalHost: "  BayClaw.Example.COM ",
        lanAddr: " 10.0.0.10:13000 ",
        bootstrapAuthUrl: "https://auth.example.com/",
      }),
    ).toEqual({
      enabled: true,
      canonicalHost: "bayclaw.example.com",
      lanAddr: "10.0.0.10:13000",
      bootstrapAuthUrl: "https://auth.example.com",
    });

    expect(
      validateShellConfigPayload({
        serverUrl: "https://bayclaw.example.com",
        tunnel: {
          enabled: true,
          canonicalHost: "bayclaw.example.com",
          lanAddr: "10.0.0.10:13000",
          bootstrapAuthUrl: "https://auth.example.com",
        },
      }).ok,
    ).toBe(true);

    expect(
      validateShellConfigPayload({
        serverUrl: "https://bayclaw.example.com",
        tunnel: { enabled: true, canonicalHost: "https://bad.example.com" },
      }).ok,
    ).toBe(false);

    expect(
      validateShellConfigPayload({
        serverUrl: "https://bayclaw.example.com",
        tunnel: { enabled: true, lanAddr: "not-a-host-port" },
      }).ok,
    ).toBe(false);

    expect(
      validateShellConfigPayload({
        serverUrl: "https://bayclaw.example.com",
        tunnel: { enabled: true, bootstrapAuthUrl: "http://remote.example.com" },
      }).ok,
    ).toBe(false);

    const saved = await saveShellConfig(userConfigPath(), {
      serverUrl: "https://bayclaw.example.com",
      allowSelfSignedCert: false,
      tunnel: {
        enabled: true,
        canonicalHost: "BayClaw.Example.com",
        lanAddr: "10.0.0.10:13000",
        bootstrapAuthUrl: "https://auth.example.com/",
      },
    });
    expect(saved.schemaVersion).toBe(2);
    expect(saved.tunnel).toEqual({
      enabled: true,
      canonicalHost: "bayclaw.example.com",
      lanAddr: "10.0.0.10:13000",
      bootstrapAuthUrl: "https://auth.example.com",
    });

    const loaded = await loadShellConfig({
      userConfigPath: userConfigPath(),
      env: {},
      argv: [],
    });
    expect(loaded.config?.tunnel).toEqual(saved.tunnel);

    const cliLoaded = await loadShellConfig({
      userConfigPath: userConfigPath(),
      env: {
        BAYCLAW_SHELL_URL: "https://bayclaw.example.com",
        BAYCLAW_TUNNEL_ENABLED: "1",
        BAYCLAW_TUNNEL_CANONICAL_HOST: "bayclaw.example.com",
        BAYCLAW_TUNNEL_LAN_ADDR: "10.0.0.10:13000",
        BAYCLAW_TUNNEL_BOOTSTRAP_AUTH_URL: "https://auth.example.com/",
      },
      argv: [],
    });
    expect(cliLoaded.config?.tunnel).toEqual({
      enabled: true,
      canonicalHost: "bayclaw.example.com",
      lanAddr: "10.0.0.10:13000",
      bootstrapAuthUrl: "https://auth.example.com",
    });
  });

  it("auto-migrates existing LAN-IP user configs to bundled tunnel defaults while preserving opt-outs and custom servers", async () => {
    const bundledPath = bundledConfigPath();
    await writeJson(bundledPath, {
      serverUrl: "https://bayclaw.helixhelm.me",
      allowSelfSignedCert: false,
      collabSpaceHostOverride: "10.35.182.50",
      tunnel: {
        enabled: true,
        canonicalHost: "bayclaw.helixhelm.me",
        lanAddr: "10.35.178.181:13000",
        bootstrapAuthUrl: "https://auth.helixhelm.me:9443",
      },
    });

    // 1. Existing user on direct LAN IP with no explicit tunnel setting -> migrates seamlessly.
    await saveShellConfig(userConfigPath(), {
      serverUrl: "https://10.35.178.181:13000",
      allowSelfSignedCert: true,
      collabSpaceHostOverride: "10.35.182.50",
      star: { enabled: true, mode: "local", defaultLanding: "star", autoUpdate: true },
    });

    const migrated = await loadShellConfig({
      userConfigPath: userConfigPath(),
      bundledDefaultsPath: bundledPath,
      env: {},
      argv: [],
    });
    expect(migrated.source).toBe("user");
    expect(migrated.tunnelMigratedFrom).toBe("https://10.35.178.181:13000");
    expect(migrated.config).toMatchObject({
      serverUrl: "https://bayclaw.helixhelm.me",
      allowSelfSignedCert: false,
      collabSpaceHostOverride: "10.35.182.50",
      schemaVersion: 2,
      star: { enabled: true, mode: "local", defaultLanding: "star", autoUpdate: true },
      tunnel: {
        enabled: true,
        canonicalHost: "bayclaw.helixhelm.me",
        lanAddr: "10.35.178.181:13000",
        bootstrapAuthUrl: "https://auth.helixhelm.me:9443",
      },
    });

    // 2. Explicit user opt-out (`tunnel.enabled: false`) -> MUST NOT be overridden.
    await saveShellConfig(userConfigPath(), {
      serverUrl: "https://10.35.178.181:13000",
      allowSelfSignedCert: true,
      tunnel: { enabled: false },
    });
    const optedOut = await loadShellConfig({
      userConfigPath: userConfigPath(),
      bundledDefaultsPath: bundledPath,
      env: {},
      argv: [],
    });
    expect(optedOut.tunnelMigratedFrom).toBeUndefined();
    expect(optedOut.config?.serverUrl).toBe("https://10.35.178.181:13000");
    expect(optedOut.config?.tunnel).toEqual({ enabled: false });

    // 3. Custom unrelated server URL -> MUST NOT be touched.
    await saveShellConfig(userConfigPath(), {
      serverUrl: "https://dev.internal:13000",
      allowSelfSignedCert: true,
    });
    const customServer = await loadShellConfig({
      userConfigPath: userConfigPath(),
      bundledDefaultsPath: bundledPath,
      env: {},
      argv: [],
    });
    expect(customServer.tunnelMigratedFrom).toBeUndefined();
    expect(customServer.config?.serverUrl).toBe("https://dev.internal:13000");
    expect(customServer.config?.tunnel).toBeUndefined();
  });
});

function baseConfigForV1(): ShellConfig {
  return {
    serverUrl: "https://bayclaw.example.com",
    allowSelfSignedCert: false,
  };
}
