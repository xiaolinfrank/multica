// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ShellConfig } from "../shared/types";
import { loadSeedState, saveSeedState } from "./agent-seeder";
import {
  buildEnableStarConfig,
  formatStarUpgradePrompt,
  hasPriorSeedState,
  shouldPromptEnableStarAfterUpgrade,
} from "./star-upgrade-prompt";

const baseConfig: ShellConfig = {
  serverUrl: "https://bayclaw.example.com:13000",
  allowSelfSignedCert: true,
  collabSpaceHostOverride: "nas.example.com",
};

describe("hasPriorSeedState", () => {
  it("returns false for an empty state", () => {
    expect(hasPriorSeedState({})).toBe(false);
  });

  it("returns true when any pre-0.4.0 seed field is populated", () => {
    expect(hasPriorSeedState({ pathConfiguredOnce: true })).toBe(true);
    expect(hasPriorSeedState({ lastSeededCliSha256: "abc" })).toBe(true);
    expect(hasPriorSeedState({ lastSeededCaCertSha256: "def" })).toBe(true);
    expect(hasPriorSeedState({ lastLegacyPromptKey: "k1" })).toBe(true);
    expect(hasPriorSeedState({ seededSkills: { "agents-standard": "sha" } })).toBe(true);
  });
});

describe("shouldPromptEnableStarAfterUpgrade", () => {
  it("prompts on a standard version upgrade (e.g. 0.4.0 -> 0.4.1) when Star is off", () => {
    expect(
      shouldPromptEnableStarAfterUpgrade({
        config: baseConfig,
        currentAppVersion: "0.4.1",
        previousAppVersion: "0.4.0",
        appVersionChanged: true,
        upgradedFromLegacyVersion: false,
        seedState: { lastAppVersion: "0.4.1" },
      }),
    ).toBe(true);
  });

  it("prompts on a legacy v0.3.x -> v0.4.1 upgrade where lastAppVersion was not yet recorded", () => {
    expect(
      shouldPromptEnableStarAfterUpgrade({
        config: baseConfig,
        currentAppVersion: "0.4.1",
        previousAppVersion: null,
        appVersionChanged: false,
        upgradedFromLegacyVersion: true,
        seedState: { lastSeededCliSha256: "deadbeef", lastAppVersion: "0.4.1" },
      }),
    ).toBe(true);
  });

  it("does not prompt on a brand-new fresh install", () => {
    expect(
      shouldPromptEnableStarAfterUpgrade({
        config: baseConfig,
        currentAppVersion: "0.4.1",
        previousAppVersion: null,
        appVersionChanged: false,
        upgradedFromLegacyVersion: false,
        seedState: { lastAppVersion: "0.4.1" },
      }),
    ).toBe(false);
  });

  it("does not prompt when Star is already enabled", () => {
    expect(
      shouldPromptEnableStarAfterUpgrade({
        config: {
          ...baseConfig,
          star: { enabled: true, mode: "local", defaultLanding: "star" },
        },
        currentAppVersion: "0.4.1",
        previousAppVersion: "0.4.0",
        appVersionChanged: true,
        upgradedFromLegacyVersion: false,
        seedState: {},
      }),
    ).toBe(false);
  });

  it("never prompts again once already answered on any version", () => {
    expect(
      shouldPromptEnableStarAfterUpgrade({
        config: baseConfig,
        currentAppVersion: "0.4.2",
        previousAppVersion: "0.4.1",
        appVersionChanged: true,
        upgradedFromLegacyVersion: false,
        seedState: { starUpgradePromptedVersion: "0.4.1" },
      }),
    ).toBe(false);
  });

  it("does not prompt on repeated launches of the same version", () => {
    expect(
      shouldPromptEnableStarAfterUpgrade({
        config: baseConfig,
        currentAppVersion: "0.4.1",
        previousAppVersion: "0.4.1",
        appVersionChanged: false,
        upgradedFromLegacyVersion: true,
        seedState: { lastAppVersion: "0.4.1" },
      }),
    ).toBe(false);
  });

  it("respects BAYCLAW_NO_STAR_PROMPT=1 and unconfigured state", () => {
    expect(
      shouldPromptEnableStarAfterUpgrade({
        config: baseConfig,
        currentAppVersion: "0.4.1",
        previousAppVersion: "0.4.0",
        appVersionChanged: true,
        upgradedFromLegacyVersion: false,
        seedState: {},
        env: { BAYCLAW_NO_STAR_PROMPT: "1" },
      }),
    ).toBe(false);

    expect(
      shouldPromptEnableStarAfterUpgrade({
        config: null,
        currentAppVersion: "0.4.1",
        previousAppVersion: "0.4.0",
        appVersionChanged: true,
        upgradedFromLegacyVersion: false,
        seedState: {},
      }),
    ).toBe(false);
  });
});

describe("formatStarUpgradePrompt", () => {
  it("mentions attaching and preserving data when local HelixHelm is detected", () => {
    const prompt = formatStarUpgradePrompt({
      currentAppVersion: "0.4.1",
      helixhelmDetected: true,
      helixhelmVersion: "0.1.9",
    });
    expect(prompt.title).toContain("星舵");
    expect(prompt.message).toContain("v0.4.1");
    expect(prompt.detail).toContain("v0.1.9");
    expect(prompt.detail).toContain("自动附着连接");
    expect(prompt.detail).toContain("星舵与贝壳");
    expect(prompt.detail).not.toContain("本机执行监控");
    expect(prompt.buttons).toEqual(["开启星舵", "暂不开启"]);
    expect(prompt.defaultId).toBe(0);
    expect(prompt.cancelId).toBe(1);
  });

  it("mentions one-click managed runtime when no local HelixHelm exists", () => {
    const prompt = formatStarUpgradePrompt({
      currentAppVersion: "0.4.1",
      helixhelmDetected: false,
    });
    expect(prompt.message).toContain("v0.4.1");
    expect(prompt.detail).toContain("一键安装受管星舵运行时");
    expect(prompt.detail).not.toContain("自动附着连接");
  });
});

describe("buildEnableStarConfig", () => {
  it("selects attached mode when local HelixHelm is detected and preserves existing settings", () => {
    const next = buildEnableStarConfig(
      {
        ...baseConfig,
        herdr: { enabled: true, autoDiscoverAgents: false },
      },
      { helixhelmDetected: true },
    );
    expect(next.serverUrl).toBe(baseConfig.serverUrl);
    expect(next.allowSelfSignedCert).toBe(true);
    expect(next.collabSpaceHostOverride).toBe(baseConfig.collabSpaceHostOverride);
    expect(next.herdr).toEqual({ enabled: true, autoDiscoverAgents: false });
    expect(next.star).toEqual({
      enabled: true,
      mode: "attached",
      defaultLanding: "star",
      autoUpdate: true,
    });
  });

  it("selects local mode when no HelixHelm is detected and preserves custom star options", () => {
    const next = buildEnableStarConfig(
      {
        ...baseConfig,
        star: {
          enabled: false,
          mode: "local",
          defaultLanding: "bayclaw",
          autoUpdate: false,
          runtimeManifestPath: "/downloads/star-runtime/latest.json",
        },
      },
      { helixhelmDetected: false },
    );
    expect(next.star).toEqual({
      enabled: true,
      mode: "local",
      defaultLanding: "star",
      autoUpdate: false,
      runtimeManifestPath: "/downloads/star-runtime/latest.json",
    });
  });
});

describe("AgentSeedState persistence of starUpgradePromptedVersion", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("round-trips starUpgradePromptedVersion cleanly through loadSeedState / saveSeedState", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bayclaw-star-prompt-"));
    dirs.push(dir);

    saveSeedState(dir, {
      lastAppVersion: "0.4.1",
      starUpgradePromptedVersion: "0.4.1",
    });
    const loaded = loadSeedState(dir);
    expect(loaded.starUpgradePromptedVersion).toBe("0.4.1");
    expect(loaded.lastAppVersion).toBe("0.4.1");
  });
});
