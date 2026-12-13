// @vitest-environment node
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ManagedCapabilitiesServerConfig,
  ManagedCapabilitiesSnapshot,
  StarCapabilitiesConfig,
} from "../shared/types";
import {
  DEFAULT_STAR_COMPACTION_TOKENS,
  DEFAULT_STAR_CONTEXT_WINDOW,
  DEFAULT_STAR_THINKING_LEVEL,
  ManagedCapabilitiesController,
  applyManagedCapabilitiesToOpenClawConfig,
  fetchManagedCapabilitiesConfig,
  getStarVoiceAvailability,
  managedCapabilitiesBackupPath,
  managedCapabilitiesCachePath,
  openClawConfigPath,
  parseManagedCapabilitiesServerConfig,
  readManagedCapabilitiesCache,
  writeManagedCapabilitiesCache,
} from "./managed-capabilities";
import { renderSetupPageHtml } from "./setup-page";

const USAGE_METERING = { enabled: true, idempotency: true, retryWindowSeconds: 604_800 };

let workDir: string;

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), "bayclaw-managed-cap-"));
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

function sampleServerConfig(
  overrides: Partial<ManagedCapabilitiesServerConfig> = {},
): ManagedCapabilitiesServerConfig {
  return {
    schemaVersion: 1,
    enabled: true,
    userEnabled: true,
    policyRevision: "rev-001",
    endpoints: {
      llmBasePath: "/api/ai/v1",
      embeddingBasePath: "/api/ai/v1",
      searchPath: "/api/ai/search",
      imageBasePath: "/api/ai/images/v1",
      usagePath: "/api/ai/usage/me",
    },
    llm: {
      enabled: true,
      defaultModel: "group/star-chat",
      models: [
        {
          id: "group/star-chat",
          name: "Star Chat",
          api: "openai-completions",
          contextWindow: 1_000_000,
          contextTokens: 500_000,
          reasoning: true,
          input: ["text", "image"],
        },
      ],
    },
    embedding: {
      enabled: true,
      model: "vendor/text-embedding-4b",
      dimensions: 2560,
    },
    webSearch: {
      enabled: true,
      provider: "managed",
      upstream: "team-search",
      fallbackConfigured: true,
    },
    imageGen: {
      enabled: true,
      defaultModel: "team-image",
      fallbackModel: "fallback-image",
      fallbackConfigured: true,
      models: [{
        id: "team-image", name: "Team Image", default: true, supportsEdit: true,
        sizes: ["1024x1024"], qualities: ["medium"], outputFormats: ["png"], maxCount: 2,
      }],
      defaults: { size: "1024x1024", quality: "medium", outputFormat: "png" },
      dailyLimit: 20,
      usedToday: 3,
    },
    asr: {
      enabled: true,
      maxSessionSeconds: 1800,
      dailySeconds: 7200,
      usedSecondsToday: 0,
    },
    quota: {
      dailyTokenLimit: 2_000_000,
      usedTokensToday: 12_345,
      dailySearchLimit: 200,
      usedSearchesToday: 3,
      dailyImageLimit: 20,
      usedImagesToday: 3,
    },
    ...overrides,
  };
}

async function seedOpenClawConfig(
  starDataDir: string,
  payload: Record<string, unknown>,
): Promise<string> {
  const target = openClawConfigPath(starDataDir);
  await mkdir(join(starDataDir, "openclaw"), { recursive: true });
  await writeFile(target, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return target;
}

describe("managed voice capabilities", () => {
  it("parses ASR fields and defaults missing or invalid fields safely", () => {
    const config = sampleServerConfig();
    expect(parseManagedCapabilitiesServerConfig(config)?.asr).toEqual(config.asr);
    expect(parseManagedCapabilitiesServerConfig({ ...config, asr: undefined })?.asr)
      .toEqual({ enabled: false });
    expect(parseManagedCapabilitiesServerConfig({
      ...config,
      asr: { enabled: true, maxSessionSeconds: "1800" },
    })?.asr).toEqual({ enabled: false });
  });

  it("uses authentication, connectivity and server configuration to explain availability", () => {
    const server = sampleServerConfig();
    const snapshot: ManagedCapabilitiesSnapshot = {
      status: "ready",
      localProxyUrl: null,
      modes: { llm: "managed", embedding: "managed", webSearch: "managed", imageGen: "managed" },
      server,
      lastSyncedAt: null,
      embeddingReindexNotice: null,
    };
    expect(getStarVoiceAvailability(snapshot, true, false))
      .toEqual({ enabled: true, maxSessionSeconds: 1800 });
    expect(getStarVoiceAvailability(snapshot, false, true).reason).toBe("signed_out");
    expect(getStarVoiceAvailability(snapshot, true, true).reason).toBe("offline");
    expect(getStarVoiceAvailability({ ...snapshot, status: "offline" }, true, false).reason)
      .toBe("offline");
    const legacy = { ...server, enabled: false, asr: { enabled: false } };
    expect(getStarVoiceAvailability({ ...snapshot, server: legacy }, true, false).reason)
      .toBe("asr_not_configured");
    const disabled = { ...server, asr: { ...server.asr, enabled: false } };
    expect(getStarVoiceAvailability({ ...snapshot, server: { ...disabled, enabled: false } }, true, false).reason)
      .toBe("ai_gateway_disabled");
    expect(getStarVoiceAvailability({ ...snapshot, server: { ...disabled, userEnabled: false } }, true, false).reason)
      .toBe("policy_disabled");
    expect(getStarVoiceAvailability({ ...snapshot, server: disabled }, true, false).reason)
      .toBe("asr_not_configured");
  });
});

describe("fetchManagedCapabilitiesConfig & offline cache", () => {
  it("parses bounded metering metadata without changing legacy capabilities", () => {
    const config = sampleServerConfig();
    const legacy = parseManagedCapabilitiesServerConfig(config);
    expect(legacy).not.toHaveProperty("usageMetering");
    for (const usageMetering of [
      null,
      { ...USAGE_METERING, enabled: "true" },
      { ...USAGE_METERING, idempotency: 1 },
      ...[undefined, "604800", 0, -1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1].map((retryWindowSeconds) => ({
        ...USAGE_METERING, retryWindowSeconds,
      })),
    ]) {
      expect(parseManagedCapabilitiesServerConfig({ ...config, usageMetering })).toEqual(legacy);
    }
    expect(parseManagedCapabilitiesServerConfig({ ...config, usageMetering: { ...USAGE_METERING, extra: "ignored" } }))
      .toEqual({ ...legacy, usageMetering: USAGE_METERING });
    const disabled = { ...USAGE_METERING, enabled: false, idempotency: false };
    expect(parseManagedCapabilitiesServerConfig({ ...config, usageMetering: disabled })?.usageMetering).toEqual(disabled);
  });

  it("defaults missing image and search metadata from legacy servers", () => {
    const server = sampleServerConfig();
    const legacySearch = { enabled: true, provider: "managed" };
    const legacy = parseManagedCapabilitiesServerConfig({
      ...server,
      endpoints: { ...server.endpoints, imageBasePath: undefined },
      webSearch: legacySearch,
      imageGen: undefined,
      quota: { ...server.quota, dailyImageLimit: undefined, usedImagesToday: undefined },
    });
    expect(legacy).toMatchObject({
      endpoints: { imageBasePath: "/api/ai/v1" },
      imageGen: {
        enabled: false,
        defaultModel: "",
        models: [],
        defaults: { size: "1024x1024", quality: "medium", outputFormat: "png" },
        fallbackConfigured: false,
        dailyLimit: 0,
        usedToday: 0,
      },
    });
    expect(legacy?.webSearch).toEqual(legacySearch);
    expect(legacy?.quota).not.toHaveProperty("dailyImageLimit");
    expect(legacy?.quota).not.toHaveProperty("usedImagesToday");
  });

  it("normalizes malformed image metadata and keeps only recognized fields", () => {
    const server = parseManagedCapabilitiesServerConfig({
      endpoints: { imageBasePath: "//other-host" },
      imageGen: {
        enabled: true,
        defaultModel: " image ",
        models: [null, { id: "" }, { id: " image ", sizes: [42, " 1024x1024 ", ""], supportsEdit: "yes", apiKey: "secret" }],
        defaults: { size: 42, quality: "", outputFormat: " webp " },
        usedToday: -1,
      },
    });
    expect(server?.endpoints.imageBasePath).toBe("/api/ai/v1");
    expect(server?.imageGen).toEqual({
      enabled: true,
      defaultModel: "image",
      models: [{ id: "image", name: "image", sizes: ["1024x1024"] }],
      defaults: { size: "1024x1024", quality: "medium", outputFormat: "webp" },
      fallbackConfigured: false,
      dailyLimit: 0,
      usedToday: 0,
    });
  });

  it("fetches /api/desktop/managed-config with Bearer PAT and parses config", async () => {
    const serverConfig = sampleServerConfig();
    const requestJson = vi.fn().mockResolvedValue({
      status: 200,
      body: JSON.stringify(serverConfig),
    });

    const result = await fetchManagedCapabilitiesConfig({
      serverUrl: "https://bayclaw.example.com/",
      pat: "mul_test_pat",
      allowSelfSignedCert: false,
      requestJson,
    });

    expect(result).toEqual({ kind: "ok", config: serverConfig });
    expect(requestJson).toHaveBeenCalledWith(
      "https://bayclaw.example.com/api/desktop/managed-config",
      expect.objectContaining({
        method: "GET",
        headers: expect.objectContaining({
          Authorization: "Bearer mul_test_pat",
        }),
        expectedHost: "bayclaw.example.com",
      }),
    );
  });

  it("returns unauthorized on HTTP 401", async () => {
    const result = await fetchManagedCapabilitiesConfig({
      serverUrl: "https://bayclaw.example.com",
      pat: "mul_expired_pat",
      allowSelfSignedCert: false,
      requestJson: vi.fn().mockResolvedValue({ status: 401, body: "{}" }),
    });
    expect(result).toEqual({ kind: "unauthorized" });
  });

  it("writes 0600 non-secret cache and reads it back only for the matching serverUrl", async () => {
    const userDataDir = join(workDir, "userData");
    const server = sampleServerConfig({ usageMetering: USAGE_METERING });
    await writeManagedCapabilitiesCache(userDataDir, {
      schemaVersion: 1,
      serverUrl: "https://bayclaw.example.com/",
      lastSyncedAt: "2026-12-06T12:00:00.000Z",
      server,
    });

    const cachePath = managedCapabilitiesCachePath(userDataDir);
    const info = await stat(cachePath);
    expect(info.mode & 0o777).toBe(0o600);

    const matched = await readManagedCapabilitiesCache(
      userDataDir,
      "https://bayclaw.example.com",
    );
    expect(matched?.server).toEqual(server);
    expect(matched?.lastSyncedAt).toBe("2026-12-06T12:00:00.000Z");

    const mismatched = await readManagedCapabilitiesCache(
      userDataDir,
      "https://other.example.com",
    );
    expect(mismatched).toBeNull();
  });
});

describe("applyManagedCapabilitiesToOpenClawConfig", () => {
  it("opts in only compatible registered plugins and removes the field on rollback, disable, or BYOK", async () => {
    const starDataDir = join(workDir, "star-data");
    const runtimeRoot = join(workDir, "star-runtime");
    const release = join(runtimeRoot, "releases", "test-current");
    const searchId = "helixhelm-managed-search";
    const imageId = "helixhelm-managed-image";
    const searchDir = join(release, "application", "native-plugins", searchId);
    const imageDir = join(release, "application", "native-plugins", imageId);
    const configFile = await seedOpenClawConfig(starDataDir, {
      plugins: { load: { paths: [searchDir, imageDir] } },
    });
    const writeManifest = async (dir: string, id: string, capability: string, supportsMetering: boolean) => {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "openclaw.plugin.json"), JSON.stringify({
        id,
        configSchema: {
          type: "object",
          additionalProperties: false,
          properties: {
            [capability]: {
              type: "object",
              additionalProperties: false,
              properties: { ...(supportsMetering ? { usageMetering: { type: "boolean" } } : {}) },
            },
          },
        },
      }));
    };
    await writeManifest(searchDir, searchId, "webSearch", true);
    await writeManifest(imageDir, imageId, "imageGen", false);
    const selectRelease = (runtimeDir: string) => writeFile(join(runtimeRoot, "current.json"), JSON.stringify({ schemaVersion: 1, runtimeDir }));
    await selectRelease(release);
    const options = {
      starDataDir,
      modes: { llm: "byok", embedding: "byok", webSearch: "managed", imageGen: "managed" } satisfies StarCapabilitiesConfig,
      aiProxyPort: 12345,
      localAiToken: "test-local-token",
      signedIn: true,
      server: sampleServerConfig({ usageMetering: USAGE_METERING }),
    };
    const readEntries = async () => JSON.parse(await readFile(configFile, "utf8")).plugins.entries;
    await applyManagedCapabilitiesToOpenClawConfig(options);
    expect(await readEntries()).toHaveProperty([searchId, "config", "webSearch", "usageMetering"], true);
    expect(await readEntries()).not.toHaveProperty([imageId, "config", "imageGen", "usageMetering"]);

    await writeManifest(imageDir, imageId, "imageGen", true);
    await applyManagedCapabilitiesToOpenClawConfig(options);
    expect(await readEntries()).toHaveProperty([imageId, "config", "imageGen", "usageMetering"], true);

    const expectNoMetering = async () => {
      const entries = await readEntries();
      expect(entries).not.toHaveProperty([searchId, "config", "webSearch", "usageMetering"]);
      expect(entries).not.toHaveProperty([imageId, "config", "imageGen", "usageMetering"]);
      return entries;
    };
    await selectRelease(join(runtimeRoot, "releases", "test-rollback"));
    await applyManagedCapabilitiesToOpenClawConfig(options);
    await expectNoMetering();

    await selectRelease(release);
    for (const server of [
      sampleServerConfig(),
      sampleServerConfig({ usageMetering: { ...USAGE_METERING, enabled: false } }),
      sampleServerConfig({ usageMetering: { ...USAGE_METERING, idempotency: false } }),
    ]) {
      await applyManagedCapabilitiesToOpenClawConfig(options);
      await applyManagedCapabilitiesToOpenClawConfig({ ...options, server });
      await expectNoMetering();
    }

    await applyManagedCapabilitiesToOpenClawConfig(options);
    await applyManagedCapabilitiesToOpenClawConfig({ ...options, modes: { ...options.modes, webSearch: "byok", imageGen: "byok" } });
    expect(await expectNoMetering()).toMatchObject({ [searchId]: { enabled: false }, [imageId]: { enabled: false } });
  });

  it("preserves all BYOK providers & helixhelm-aliyun-search, switches into managed, and restores pointers on BYOK", async () => {
    const starDataDir = join(workDir, "star-data");
    const initialConfig = {
      models: {
        providers: {
          openai: {
            api: "openai-completions",
            baseUrl: "https://api.openai.com/v1",
            apiKey: "sk-user-openai-key",
            models: [{ id: "gpt-4.1", name: "GPT-4.1" }],
          },
          deepseek: {
            api: "openai-completions",
            baseUrl: "https://api.deepseek.com/v1",
            apiKey: "sk-user-deepseek-key",
            models: [{ id: "deepseek-chat", name: "DeepSeek" }],
          },
        },
      },
      agents: {
        defaults: {
          model: "openai/gpt-4.1",
          mediaModels: {
            image: { primary: "fal/user-image", fallbacks: ["google/user-image"], timeoutMs: 60_000 },
            video: { primary: "fal/user-video" },
          },
          temperature: 0.2,
        },
      },
      memory: {
        search: {
          enabled: true,
          provider: "openai",
          model: "text-embedding-3-small",
          remote: { baseUrl: "https://custom-embed.example.com/v1" },
          topK: 8,
        },
      },
      tools: {
        web: {
          search: {
            enabled: true,
            provider: "aliyun",
            maxResults: 5,
          },
        },
      },
      plugins: {
        entries: {
          "helixhelm-aliyun-search": {
            enabled: true,
            config: {
              apiKey: "sk-user-aliyun-secret",
              endpoint: "https://search.example.com",
            },
          },
        },
      },
    };
    const configFile = await seedOpenClawConfig(starDataDir, initialConfig);

    // Step 1: Switch all capabilities to managed
    const server = sampleServerConfig();
    const toManaged = await applyManagedCapabilitiesToOpenClawConfig({
      starDataDir,
      modes: { llm: "managed", embedding: "managed", webSearch: "managed", imageGen: "managed" },
      server,
      aiProxyPort: 54321,
      localAiToken: "local_tok_abc",
      signedIn: true,
    });

    expect(toManaged.changed).toBe(true);
    expect(toManaged.embeddingChanged).toBe(true);
    expect(toManaged.embeddingReindexNotice).toContain("openai/text-embedding-3-small");
    expect(toManaged.embeddingReindexNotice).toContain(
      "bayclaw-managed/vendor/text-embedding-4b (2560d)",
    );

    const managedJson = JSON.parse(await readFile(configFile, "utf8")) as Record<
      string,
      any
    >;
    // BYOK providers are untouched
    expect(managedJson.models.providers.openai).toEqual(
      initialConfig.models.providers.openai,
    );
    expect(managedJson.models.providers.deepseek).toEqual(
      initialConfig.models.providers.deepseek,
    );
    // Managed provider written with loopback URL, ephemeral token & session-affinity compat
    expect(managedJson.models.providers["bayclaw-managed"]).toEqual({
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:54321/v1",
      apiKey: "local_tok_abc",
      models: server.llm.models.map((model) => ({
        ...model,
        compat: { sendSessionAffinityHeaders: true },
      })),
    });
    // LLM pointer updated, default thinking seeded to ultra, sibling fields kept
    expect(managedJson.agents.defaults.model).toBe(
      "bayclaw-managed/group/star-chat",
    );
    expect(managedJson.agents.defaults.thinkingDefault).toBe(
      DEFAULT_STAR_THINKING_LEVEL,
    );
    expect(managedJson.agents.defaults.temperature).toBe(0.2);
    // Embedding updated and `remote` override removed
    expect(managedJson.memory.search).toEqual({
      enabled: true,
      provider: "bayclaw-managed",
      model: "vendor/text-embedding-4b",
      topK: 8,
    });
    expect(managedJson.memory.search.remote).toBeUndefined();
    // Web search updated & managed search plugin configured; aliyun plugin UNTOUCHED
    expect(managedJson.tools.web.search).toEqual({
      enabled: true,
      provider: "bayclaw-managed",
      maxResults: 5,
    });
    expect(managedJson.plugins.entries["helixhelm-managed-search"]).toEqual({
      enabled: true,
      config: {
        webSearch: {
          endpoint: "http://127.0.0.1:54321/search",
          apiKey: "local_tok_abc",
        },
      },
    });
    expect(managedJson.plugins.entries["helixhelm-aliyun-search"]).toEqual(
      initialConfig.plugins.entries["helixhelm-aliyun-search"],
    );
    expect(managedJson.agents.defaults.mediaModels).toEqual({
      image: {
        primary: "bayclaw-managed/team-image",
        fallbacks: ["bayclaw-managed/fallback-image"],
        timeoutMs: 180_000,
      },
      video: initialConfig.agents.defaults.mediaModels.video,
    });
    expect(managedJson.plugins.entries["helixhelm-managed-image"]).toEqual({
      enabled: true,
      config: {
        imageGen: {
          baseUrl: "http://127.0.0.1:54321/v1",
          apiKey: "local_tok_abc",
          defaultModel: "team-image",
          models: server.imageGen.models,
          defaultSize: "1024x1024",
          defaultQuality: "medium",
          defaultOutputFormat: "png",
          fallbackModel: "fallback-image",
        },
      },
    });

    // Backup file exists with 0600 permissions
    const backupStat = await stat(managedCapabilitiesBackupPath(starDataDir));
    expect(backupStat.mode & 0o777).toBe(0o600);

    // Step 2: Re-applying identical state does NOT rewrite openclaw.json
    const writeSpy = vi.fn();
    const idempotent = await applyManagedCapabilitiesToOpenClawConfig({
      starDataDir,
      modes: { llm: "managed", embedding: "managed", webSearch: "managed", imageGen: "managed" },
      server,
      aiProxyPort: 54321,
      localAiToken: "local_tok_abc",
      signedIn: true,
      fs: {
        writeFile: async (...args) => {
          writeSpy(...args);
        },
      },
    });
    expect(idempotent).toEqual({
      changed: false,
      embeddingChanged: false,
      embeddingReindexNotice: null,
    });
    expect(writeSpy).not.toHaveBeenCalled();

    // Step 3: Switch back to BYOK and restore the prior pointers
    const toByok = await applyManagedCapabilitiesToOpenClawConfig({
      starDataDir,
      modes: { llm: "byok", embedding: "byok", webSearch: "byok", imageGen: "byok" },
      server,
      aiProxyPort: 54321,
      localAiToken: "local_tok_abc",
      signedIn: true,
    });

    expect(toByok.changed).toBe(true);
    expect(toByok.embeddingChanged).toBe(true);
    expect(toByok.embeddingReindexNotice).toContain("bayclaw-managed/vendor/text-embedding-4b");
    expect(toByok.embeddingReindexNotice).toContain("openai/text-embedding-3-small");

    const restoredJson = JSON.parse(await readFile(configFile, "utf8")) as Record<
      string,
      any
    >;
    expect(restoredJson.agents.defaults.model).toBe("openai/gpt-4.1");
    expect(restoredJson.memory.search).toEqual(initialConfig.memory.search);
    expect(restoredJson.tools.web.search).toEqual(initialConfig.tools.web.search);
    expect(restoredJson.agents.defaults.mediaModels).toEqual(initialConfig.agents.defaults.mediaModels);
    expect(restoredJson.plugins.entries["helixhelm-managed-image"]).toMatchObject({
      enabled: false,
      config: { imageGen: { apiKey: "" } },
    });
    expect(restoredJson.plugins.entries["helixhelm-managed-search"].enabled).toBe(
      false,
    );
    expect(restoredJson.plugins.entries["helixhelm-aliyun-search"]).toEqual(
      initialConfig.plugins.entries["helixhelm-aliyun-search"],
    );
  });

  it.each(["signed out", "image server disabled", "BYOK with no prior model"])(
    "disables the image plugin and restores the prior model when %s",
    async (condition) => {
      const starDataDir = join(workDir, "star-image");
      const previousImage = condition === "BYOK with no prior model" ? undefined : "openai/user-image";
      const configFile = await seedOpenClawConfig(starDataDir, {
        agents: { defaults: { mediaModels: { image: previousImage, video: "fal/user-video" } } },
      });
      const server = sampleServerConfig();
      server.imageGen.fallbackModel = server.imageGen.defaultModel;
      const options = {
        starDataDir,
        modes: { llm: "byok", embedding: "byok", webSearch: "byok", imageGen: "managed" } as const,
        server,
        aiProxyPort: 54321,
        localAiToken: "local-image-token",
        signedIn: true,
      };
      await applyManagedCapabilitiesToOpenClawConfig(options);
      const managedJson = JSON.parse(await readFile(configFile, "utf8")) as Record<string, any>;
      expect(managedJson.agents.defaults.mediaModels.image).toEqual({
        primary: "bayclaw-managed/team-image",
        timeoutMs: 180_000,
      });
      await applyManagedCapabilitiesToOpenClawConfig({
        ...options,
        modes: { ...options.modes, imageGen: previousImage ? "managed" : "byok" },
        server: condition === "image server disabled"
          ? { ...server, imageGen: { ...server.imageGen, enabled: false } }
          : server,
        signedIn: condition !== "signed out",
      });

      const restoredJson = JSON.parse(await readFile(configFile, "utf8")) as Record<string, any>;
      expect(restoredJson.agents.defaults.mediaModels.image).toBe(previousImage);
      expect(restoredJson.agents.defaults.mediaModels.video).toBe("fal/user-video");
      expect(restoredJson.plugins.entries["helixhelm-managed-image"]).toMatchObject({
        enabled: false,
        config: { imageGen: { apiKey: "" } },
      });
    },
  );

  it("triggers embeddingReindexNotice when managed embedding dimensions change", async () => {
    const starDataDir = join(workDir, "star-dim");
    const serverV1 = sampleServerConfig();
    const first = await applyManagedCapabilitiesToOpenClawConfig({
      starDataDir,
      modes: { llm: "managed", embedding: "managed", webSearch: "managed", imageGen: "managed" },
      server: serverV1,
      aiProxyPort: 41000,
      localAiToken: "tok_1",
      signedIn: true,
    });
    // First-time setup with no prior embedding should not emit a switch notice
    expect(first.changed).toBe(true);
    expect(first.embeddingChanged).toBe(false);
    expect(first.embeddingReindexNotice).toBeNull();

    // Server changes embedding dimensions from 2560 -> 1536
    const serverV2 = sampleServerConfig({
      embedding: {
        enabled: true,
        model: "vendor/text-embedding-4b",
        dimensions: 1536,
      },
    });
    const second = await applyManagedCapabilitiesToOpenClawConfig({
      starDataDir,
      modes: { llm: "managed", embedding: "managed", webSearch: "managed", imageGen: "managed" },
      server: serverV2,
      aiProxyPort: 41000,
      localAiToken: "tok_1",
      signedIn: true,
    });
    expect(second.embeddingChanged).toBe(true);
    expect(second.embeddingReindexNotice).toContain("2560d");
    expect(second.embeddingReindexNotice).toContain("1536d");
  });

  it("never overwrites a BYOK model the user manually configured in Star when toggling BYOK", async () => {
    const starDataDir = join(workDir, "star-manual-byok");
    const configFile = await seedOpenClawConfig(starDataDir, {
      agents: { defaults: { model: "anthropic/claude-sonnet" } },
      memory: {
        search: { enabled: true, provider: "ollama", model: "nomic-embed-text" },
      },
      tools: { web: { search: { enabled: true, provider: "tavily" } } },
    });

    const result = await applyManagedCapabilitiesToOpenClawConfig({
      starDataDir,
      modes: { llm: "byok", embedding: "byok", webSearch: "byok", imageGen: "byok" },
      server: sampleServerConfig(),
      aiProxyPort: 41000,
      localAiToken: "tok_1",
      signedIn: true,
    });

    const after = JSON.parse(await readFile(configFile, "utf8")) as Record<
      string,
      any
    >;
    expect(after.agents.defaults.model).toBe("anthropic/claude-sonnet");
    expect(after.memory.search.provider).toBe("ollama");
    expect(after.tools.web.search.provider).toBe("tavily");
    expect(result.embeddingChanged).toBe(false);
  });

  it("removes bayclaw-managed provider when signed out while keeping BYOK providers", async () => {
    const starDataDir = join(workDir, "star-signed-out");
    const configFile = await seedOpenClawConfig(starDataDir, {
      models: {
        providers: {
          openai: { apiKey: "sk-keep-me" },
          "bayclaw-managed": { apiKey: "old-token", baseUrl: "http://127.0.0.1:1/v1" },
        },
      },
      plugins: {
        entries: {
          "helixhelm-aliyun-search": { enabled: true, config: { apiKey: "ali-key" } },
          "helixhelm-managed-search": {
            enabled: true,
            config: { webSearch: { endpoint: "http://127.0.0.1:1/search", apiKey: "old-token" } },
          },
        },
      },
    });

    const result = await applyManagedCapabilitiesToOpenClawConfig({
      starDataDir,
      modes: { llm: "managed", embedding: "managed", webSearch: "managed", imageGen: "managed" },
      server: sampleServerConfig(),
      aiProxyPort: 41000,
      localAiToken: "tok_1",
      signedIn: false,
    });
    expect(result.changed).toBe(true);

    const after = JSON.parse(await readFile(configFile, "utf8")) as Record<
      string,
      any
    >;
    expect(after.models.providers["bayclaw-managed"]).toBeUndefined();
    expect(after.models.providers.openai).toEqual({ apiKey: "sk-keep-me" });
    expect(after.plugins.entries["helixhelm-managed-search"].enabled).toBe(false);
    expect(after.plugins.entries["helixhelm-managed-search"].config.webSearch.apiKey).toBe("");
    expect(after.plugins.entries["helixhelm-aliyun-search"]).toEqual({
      enabled: true,
      config: { apiKey: "ali-key" },
    });
  });

  it("refuses to write through a symlinked openclaw.json", async () => {
    const starDataDir = join(workDir, "star-symlink");
    const realTarget = join(workDir, "outside.json");
    await writeFile(realTarget, "{}", "utf8");
    await mkdir(join(starDataDir, "openclaw"), { recursive: true });
    await symlink(realTarget, openClawConfigPath(starDataDir));

    await expect(
      applyManagedCapabilitiesToOpenClawConfig({
        starDataDir,
        modes: { llm: "managed", embedding: "managed", webSearch: "managed", imageGen: "managed" },
        server: sampleServerConfig(),
        aiProxyPort: 41000,
        localAiToken: "tok_1",
        signedIn: true,
      }),
    ).rejects.toThrow(/symlink/i);
  });

  it("applies 1M contextWindow and 500k contextTokens defaults when omitted and clamps oversized contextTokens", async () => {
    const starDataDir = join(workDir, "star-context-defaults");
    const server = sampleServerConfig({
      llm: {
        enabled: true,
        defaultModel: "group/personal-agent",
        models: [
          {
            id: "group/personal-agent",
            name: "Personal Agent",
            api: "openai-completions",
            reasoning: true,
            input: ["text", "image"],
          },
          {
            id: "group/hard-tasks",
            name: "Hard Tasks",
            api: "openai-completions",
            contextWindow: 400_000,
            contextTokens: 900_000,
            reasoning: true,
            input: ["text", "image"],
          },
        ],
      },
    });

    const result = await applyManagedCapabilitiesToOpenClawConfig({
      starDataDir,
      modes: { llm: "managed", embedding: "managed", webSearch: "managed", imageGen: "managed" },
      server,
      aiProxyPort: 41000,
      localAiToken: "tok_ctx",
      signedIn: true,
    });
    expect(result.changed).toBe(true);

    const written = JSON.parse(
      await readFile(openClawConfigPath(starDataDir), "utf8"),
    ) as Record<string, any>;
    expect(written.models.providers["bayclaw-managed"].models).toEqual([
      {
        id: "group/personal-agent",
        name: "Personal Agent",
        api: "openai-completions",
        contextWindow: DEFAULT_STAR_CONTEXT_WINDOW,
        contextTokens: DEFAULT_STAR_COMPACTION_TOKENS,
        reasoning: true,
        input: ["text", "image"],
        compat: { sendSessionAffinityHeaders: true },
      },
      {
        id: "group/hard-tasks",
        name: "Hard Tasks",
        api: "openai-completions",
        contextWindow: 400_000,
        contextTokens: 400_000,
        reasoning: true,
        input: ["text", "image"],
        compat: { sendSessionAffinityHeaders: true },
      },
    ]);
    expect(written.agents.defaults.model).toBe(
      "bayclaw-managed/group/personal-agent",
    );
    expect(written.agents.defaults.thinkingDefault).toBe("ultra");
  });

  it("preserves an explicit user thinkingDefault and does not create openclaw.json when signed out before init", async () => {
    const existingDir = join(workDir, "star-thinking-override");
    const existingFile = await seedOpenClawConfig(existingDir, {
      agents: {
        defaults: {
          thinkingDefault: "medium",
        },
      },
    });

    await applyManagedCapabilitiesToOpenClawConfig({
      starDataDir: existingDir,
      modes: { llm: "managed", embedding: "managed", webSearch: "managed", imageGen: "managed" },
      server: sampleServerConfig(),
      aiProxyPort: 41000,
      localAiToken: "tok_override",
      signedIn: true,
    });

    const after = JSON.parse(await readFile(existingFile, "utf8")) as Record<
      string,
      any
    >;
    expect(after.agents.defaults.thinkingDefault).toBe("medium");

    const uninitDir = join(workDir, "star-uninitialized");
    const signedOutResult = await applyManagedCapabilitiesToOpenClawConfig({
      starDataDir: uninitDir,
      modes: { llm: "managed", embedding: "managed", webSearch: "managed", imageGen: "managed" },
      server: null,
      aiProxyPort: null,
      localAiToken: null,
      signedIn: false,
    });
    expect(signedOutResult.changed).toBe(false);
    await expect(stat(openClawConfigPath(uninitDir))).rejects.toThrow();
  });
});

describe("ManagedCapabilitiesController", () => {
  it("never exposes PAT or localAiToken in snapshots or cache, and handles offline fallback", async () => {
    const userDataDir = join(workDir, "userData");
    const starDataDir = join(workDir, "star-data");
    const secretPat = "mul_super_secret_pat_999";
    const secretLocalToken = "local_super_secret_hex_888";

    let currentPat: string | null = secretPat;
    let persistedModes: StarCapabilitiesConfig | null = null;
    let proxyPort = 49999;
    const onUpdateProxyAuthToken = vi.fn();
    const snapshots: ManagedCapabilitiesSnapshot[] = [];
    const onOpenClawChanged = vi.fn();
    const onUpdateProxyUpstream = vi.fn();

    const serverConfig = sampleServerConfig();
    const requestJson = vi.fn().mockResolvedValue({
      status: 200,
      body: JSON.stringify(serverConfig),
    });

    const controller = new ManagedCapabilitiesController({
      serverUrl: "https://bayclaw.example.com",
      allowSelfSignedCert: false,
      userDataDir,
      starDataDir,
      getPat: async () => currentPat,
      getLocalProxyInfo: () => ({
        port: proxyPort,
        token: secretLocalToken,
        baseUrl: `http://127.0.0.1:${proxyPort}`,
      }),
      onUpdateProxyAuthToken,
      onUpdateProxyUpstream,
      requestJson,
      persistModes: async (modes) => {
        persistedModes = modes;
      },
      onOpenClawConfigChanged: onOpenClawChanged,
      onChanged: (snapshot) => {
        snapshots.push(snapshot);
      },
      now: () => new Date("2026-12-06T14:00:00.000Z"),
    });

    const initial = await controller.initialize();
    expect(initial.status).toBe("ready");
    expect(initial.localProxyUrl).toBe("http://127.0.0.1:49999");
    expect(onUpdateProxyUpstream).toHaveBeenLastCalledWith(expect.objectContaining({
      endpoints: expect.objectContaining({ imageBasePath: serverConfig.endpoints.imageBasePath }),
    }));
    expect(initial.modes).toEqual({
      llm: "managed",
      embedding: "managed",
      webSearch: "managed",
      imageGen: "managed",
    });

    // Verify zero secret leakage in snapshots and cache file
    for (const snap of [initial, ...snapshots, controller.getSnapshot()]) {
      const serialized = JSON.stringify(snap);
      expect(serialized).not.toContain(secretPat);
      expect(serialized).not.toContain(secretLocalToken);
    }
    const cacheRaw = await readFile(
      managedCapabilitiesCachePath(userDataDir),
      "utf8",
    );
    expect(cacheRaw).not.toContain(secretPat);
    expect(cacheRaw).not.toContain(secretLocalToken);

    // Toggle embedding to BYOK -> persists mode, triggers reindex notice & restart hook
    const imageToggled = await controller.setCapabilitiesMode({ imageGen: "byok" });
    expect(imageToggled.modes.imageGen).toBe("byok");
    const toggled = await controller.setCapabilitiesMode({ embedding: "byok" });
    expect(persistedModes).toEqual({
      llm: "managed",
      embedding: "byok",
      webSearch: "managed",
      imageGen: "byok",
    });
    expect(toggled.modes.embedding).toBe("byok");
    expect(toggled.embeddingReindexNotice).toContain("重建记忆索引");
    expect(onOpenClawChanged).toHaveBeenCalledWith({
      changed: true,
      embeddingChanged: true,
      source: "user_mode",
    });

    proxyPort += 1;
    await controller.refresh();
    expect(onOpenClawChanged).toHaveBeenLastCalledWith(expect.objectContaining({ source: "refresh" }));

    proxyPort += 1;
    currentPat = "renewed-pat";
    const renewal = controller.handleAuthChanged(currentPat, { abortInFlight: false, source: "auth_renew" });
    expect(onUpdateProxyAuthToken).toHaveBeenLastCalledWith(currentPat, { abortInFlight: false });
    await renewal;
    expect(onUpdateProxyAuthToken).toHaveBeenLastCalledWith(currentPat, { abortInFlight: false });
    expect(onOpenClawChanged).toHaveBeenLastCalledWith(expect.objectContaining({ source: "auth_renew" }));

    // Sign out cuts off proxy token immediately
    currentPat = null;
    const signOut = controller.handleAuthChanged(null);
    expect(onUpdateProxyAuthToken).toHaveBeenLastCalledWith(null, { abortInFlight: true });
    const signedOut = await signOut;
    expect(signedOut.status).toBe("signed_out");
    expect(onOpenClawChanged).toHaveBeenLastCalledWith(expect.objectContaining({ source: "auth" }));

    // A stale linked PAT must not reactivate the image plugin after sign-out.
    currentPat = secretPat;
    await controller.setCapabilitiesMode({ imageGen: "managed" });
    const signedOutConfig = await readFile(openClawConfigPath(starDataDir), "utf8");
    expect(signedOutConfig).not.toContain(secretLocalToken);

    // Offline restart with cached config renders status "offline" instead of crashing
    const offlineController = new ManagedCapabilitiesController({
      serverUrl: "https://bayclaw.example.com",
      allowSelfSignedCert: false,
      userDataDir,
      starDataDir,
      getPat: async () => currentPat,
      getLocalProxyInfo: () => ({
        port: 49999,
        token: secretLocalToken,
        baseUrl: "http://127.0.0.1:49999",
      }),
      requestJson: vi.fn().mockRejectedValue(new Error("ECONNREFUSED")),
    });

    const offlineSnap = await offlineController.initialize();
    expect(offlineSnap.status).toBe("offline");
    expect(offlineSnap.server).toEqual(serverConfig);
    expect(JSON.stringify(offlineSnap)).not.toContain(secretPat);
    expect(JSON.stringify(offlineSnap)).not.toContain(secretLocalToken);
  });

  it("keeps the renewed proxy PAT when an older refresh returns unauthorized", async () => {
    const onUpdateProxyAuthToken = vi.fn();
    let startOldRequest!: () => void;
    const oldRequestStarted = new Promise<void>((resolve) => { startOldRequest = resolve; });
    let finishOldRequest!: (response: { status: number; body: string }) => void;
    const oldRequest = new Promise<{ status: number; body: string }>((resolve) => { finishOldRequest = resolve; });
    const requestJson = vi.fn()
      .mockImplementationOnce(() => {
        startOldRequest();
        return oldRequest;
      })
      .mockResolvedValue({ status: 200, body: JSON.stringify(sampleServerConfig()) });
    const controller = new ManagedCapabilitiesController({
      serverUrl: "https://bayclaw.example.com",
      allowSelfSignedCert: false,
      userDataDir: join(workDir, "userData-auth-race"),
      starDataDir: null,
      getPat: async () => "old-pat",
      getLocalProxyInfo: () => ({ port: null, token: null, baseUrl: null }),
      onUpdateProxyAuthToken,
      requestJson,
    });

    const refresh = controller.refresh();
    await oldRequestStarted;
    const renewal = controller.handleAuthChanged("new-pat", { abortInFlight: false, source: "auth_renew" });
    finishOldRequest({ status: 401, body: "{}" });
    await refresh;
    expect((await renewal).status).toBe("ready");
    expect(onUpdateProxyAuthToken.mock.calls).toEqual([
      ["old-pat"], ["new-pat", { abortInFlight: false }],
    ]);

    await controller.handleAuthChanged("   ", { abortInFlight: false, source: "auth_renew" });
    expect(onUpdateProxyAuthToken).toHaveBeenLastCalledWith(null, { abortInFlight: true });
  });

  it("syncOpenClawBeforeStarStart writes config without triggering restart callback", async () => {
    const userDataDir = join(workDir, "userData-hook");
    const starDataDir = join(workDir, "star-hook");
    const onOpenClawChanged = vi.fn();

    const controller = new ManagedCapabilitiesController({
      serverUrl: "https://bayclaw.example.com",
      allowSelfSignedCert: false,
      userDataDir,
      starDataDir,
      getPat: async () => "mul_hook_pat",
      getLocalProxyInfo: () => ({
        port: 48888,
        token: "local_hook_tok",
        baseUrl: "http://127.0.0.1:48888",
      }),
      requestJson: vi.fn().mockResolvedValue({
        status: 200,
        body: JSON.stringify(sampleServerConfig()),
      }),
      onOpenClawConfigChanged: onOpenClawChanged,
    });

    await controller.syncOpenClawBeforeStarStart();
    expect(onOpenClawChanged).not.toHaveBeenCalled();

    const written = JSON.parse(
      await readFile(openClawConfigPath(starDataDir), "utf8"),
    ) as Record<string, any>;
    expect(written.models.providers["bayclaw-managed"].baseUrl).toBe(
      "http://127.0.0.1:48888/v1",
    );
    expect(written.models.providers["bayclaw-managed"].apiKey).toBe(
      "local_hook_tok",
    );
  });

  it("renders the managed capabilities panel and privacy notice in setup-page HTML", () => {
    const html = renderSetupPageHtml();
    expect(html).toContain("星舵托管能力与个人密钥");
    expect(html).toContain('id="cap-llm"');
    expect(html).toContain('id="cap-embedding"');
    expect(html).toContain('id="cap-web-search"');
    expect(html).toContain('id="managed-embedding-notice"');
    expect(html).toContain('id="managed-refresh"');
    expect(html).toContain(
      "托管模式下请求经团队受管网关转发，服务端仅统计用量、不留存对话与搜索正文，可随时按项切换为个人密钥。",
    );
  });
});
