// @vitest-environment node
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PATH_BLOCK_MARKER,
  SEED_STATE_FILENAME,
  computeDirectorySha256,
  computeFileSha256,
  computeLegacyPromptKey,
  detectAgentSkillTargets,
  ensureCliOnPath,
  formatLegacyMigrationPrompt,
  formatSeedSummary,
  formatShadowHint,
  inspectCliPath,
  loadSeedState,
  readBundleManifest,
  resolveCaCertInstallPath,
  resolveCliConfigPath,
  resolveCliInstallPath,
  saveSeedState,
  seedBundledCliAndSkills,
  seedCaCert,
  seedCliBinary,
  seedCliConfig,
  seedSkillToTarget,
  shouldShowLegacyMigrationPrompt,
  type AgentSeedState,
  type AgentSkillTarget,
  type SeedRunReport,
} from "./agent-seeder";

const tempDirs: string[] = [];
function makeTempDir(prefix = "bayclaw-agent-seeder-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function writeFile(root: string, relativePath: string, content: string): string {
  const target = path.join(root, ...relativePath.split("/"));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  return target;
}

function makeSkillTree(root: string, body = "# Skill\n"): void {
  writeFile(root, "SKILL.md", body);
  writeFile(root, "agents/openai.yaml", "name: multica-cli\n");
  writeFile(root, "references/one.md", "# One\n");
}

function targetAt(skillsRootDir: string, id = "test", label = "Test"): AgentSkillTarget {
  return {
    id,
    label,
    skillsRootDir,
    targetSkillDir: path.join(skillsRootDir, "multica-cli"),
  };
}

const ALL_AGENT_IDS = [
  "agents-standard",
  "claude-code",
  "codex",
  "antigravity",
  "gemini-cli",
  "workbuddy",
  "qwenwork-cn",
  "qwenwork",
  "qwen-code",
  "grok-build",
  "openclaw",
  "hermes",
  "kimi-code",
  "kimi-cli",
  "pi",
  "kilo-code",
  "cursor",
  "opencode",
  "windsurf",
  "codebuddy",
  "trae",
  "trae-cn",
  "roo-code",
  "cline",
  "kiro",
  "qoder",
  "github-copilot",
];

describe("detectAgentSkillTargets", () => {
  it("detects every requested Agent when its config exists", () => {
    const home = makeTempDir();
    for (const dir of [
      ".claude",
      ".codex",
      ".gemini/config",
      ".workbuddy",
      ".qwenworkcn",
      ".qwenwork",
      ".qwen",
      ".grok",
      ".openclaw",
      ".hermes",
      ".kimi-code",
      ".kilocode",
      ".cursor",
      ".config/opencode",
      ".codeium/windsurf",
      ".codebuddy",
      ".trae",
      ".trae-cn",
      ".roo",
      ".cline",
      ".kiro",
      ".qoder",
      ".copilot",
      ".pi/agent",
      ".kimi/skills",
    ]) {
      fs.mkdirSync(path.join(home, ...dir.split("/")), { recursive: true });
    }
    writeFile(home, ".gemini/settings.json", "{}");

    const targets = detectAgentSkillTargets({
      homeDir: home,
      platform: "darwin",
      env: {},
      applicationsDir: path.join(home, "Applications"),
    });

    expect(targets.map((target) => target.id)).toEqual(ALL_AGENT_IDS);
    const byId = new Map(targets.map((target) => [target.id, target]));
    expect(byId.get("agents-standard")?.targetSkillDir).toBe(
      path.join(home, ".agents", "skills", "multica-cli"),
    );
    expect(byId.get("claude-code")?.skillsRootDir).toBe(
      path.join(home, ".claude", "skills"),
    );
    expect(byId.get("pi")?.skillsRootDir).toBe(
      path.join(home, ".pi", "agent", "skills"),
    );
    expect(byId.get("opencode")?.skillsRootDir).toBe(
      path.join(home, ".config", "opencode", "skills"),
    );
    expect(byId.get("qwenwork-cn")?.skillsRootDir).toBe(
      path.join(home, ".qwenworkcn", "skills"),
    );
  });

  it("returns only the universal standard for an empty home", () => {
    const home = makeTempDir();
    const targets = detectAgentSkillTargets({
      homeDir: home,
      platform: "darwin",
      env: {},
      applicationsDir: path.join(home, "Applications"),
    });
    expect(targets.map((target) => target.id)).toEqual(["agents-standard"]);
    expect(targets[0]?.alwaysSeed).toBe(true);
    expect(fs.existsSync(path.join(home, ".agents"))).toBe(false);
  });

  it("detects macOS application bundles and Windows app data", () => {
    const macHome = makeTempDir();
    const apps = path.join(macHome, "Applications");
    fs.mkdirSync(path.join(apps, "WorkBuddy.app"), { recursive: true });
    fs.mkdirSync(path.join(apps, "千问办公.app"), { recursive: true });
    fs.mkdirSync(path.join(apps, "Grok Bot.app"), { recursive: true });

    const macTargets = detectAgentSkillTargets({
      homeDir: macHome,
      platform: "darwin",
      env: {},
      applicationsDir: apps,
    }).map((target) => target.id);
    expect(macTargets).toEqual(
      expect.arrayContaining(["workbuddy", "qwenwork-cn", "grok-build"]),
    );

    const winHome = makeTempDir();
    const appData = path.join(winHome, "AppData", "Roaming");
    fs.mkdirSync(path.join(appData, "WorkBuddy"), { recursive: true });
    fs.mkdirSync(path.join(appData, "QwenWork"), { recursive: true });
    const winTargets = detectAgentSkillTargets({
      homeDir: winHome,
      platform: "win32",
      env: {},
      appDataDir: appData,
    }).map((target) => target.id);
    expect(winTargets).toEqual(
      expect.arrayContaining(["workbuddy", "qwenwork-cn"]),
    );
  });

  it("skips Kimi CLI after migration to Kimi Code", () => {
    const home = makeTempDir();
    fs.mkdirSync(path.join(home, ".kimi"), { recursive: true });
    writeFile(home, ".kimi/.migrated-to-kimi-code", "");

    const ids = detectAgentSkillTargets({
      homeDir: home,
      platform: "darwin",
      env: {},
      applicationsDir: path.join(home, "Applications"),
    }).map((target) => target.id);
    expect(ids).not.toContain("kimi-cli");
  });

  it("honors absolute env overrides and ignores relative values", () => {
    const home = makeTempDir();
    const overrides = {
      CLAUDE_CONFIG_DIR: path.join(home, "alt-claude"),
      CODEX_HOME: path.join(home, "alt-codex"),
      OPENCLAW_STATE_DIR: path.join(home, "alt-openclaw"),
      HERMES_HOME: path.join(home, "alt-hermes"),
      KIMI_CODE_HOME: path.join(home, "alt-kimi"),
      PI_CODING_AGENT_DIR: path.join(home, "alt-pi"),
      OPENCODE_CONFIG_DIR: path.join(home, "alt-opencode"),
    };
    for (const dir of Object.values(overrides)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const targets = detectAgentSkillTargets({
      homeDir: home,
      platform: "darwin",
      env: overrides,
      applicationsDir: path.join(home, "Applications"),
    });
    const byId = new Map(targets.map((target) => [target.id, target]));
    expect(byId.get("claude-code")?.skillsRootDir).toBe(
      path.join(overrides.CLAUDE_CONFIG_DIR, "skills"),
    );
    expect(byId.get("codex")?.skillsRootDir).toBe(
      path.join(overrides.CODEX_HOME, "skills"),
    );
    expect(byId.get("openclaw")?.skillsRootDir).toBe(
      path.join(overrides.OPENCLAW_STATE_DIR, "skills"),
    );
    expect(byId.get("hermes")?.skillsRootDir).toBe(
      path.join(overrides.HERMES_HOME, "skills"),
    );
    expect(byId.get("kimi-code")?.skillsRootDir).toBe(
      path.join(overrides.KIMI_CODE_HOME, "skills"),
    );
    expect(byId.get("pi")?.skillsRootDir).toBe(
      path.join(overrides.PI_CODING_AGENT_DIR, "skills"),
    );
    expect(byId.get("opencode")?.skillsRootDir).toBe(
      path.join(overrides.OPENCODE_CONFIG_DIR, "skills"),
    );

    const relativeHome = makeTempDir();
    const relative = detectAgentSkillTargets({
      homeDir: relativeHome,
      platform: "darwin",
      env: { CLAUDE_CONFIG_DIR: "relative/claude" },
      applicationsDir: path.join(relativeHome, "Applications"),
    }).map((target) => target.id);
    expect(relative).not.toContain("claude-code");

    // Stale (non-existent) env overrides must not hijack skillsRoot when falling
    // back to an existing default root.
    const fallbackHome = makeTempDir();
    fs.mkdirSync(path.join(fallbackHome, ".claude"), { recursive: true });
    fs.mkdirSync(path.join(fallbackHome, ".pi"), { recursive: true });
    fs.mkdirSync(path.join(fallbackHome, ".config", "opencode"), { recursive: true });
    const fallbackTargets = new Map(
      detectAgentSkillTargets({
        homeDir: fallbackHome,
        platform: "darwin",
        env: {
          CLAUDE_CONFIG_DIR: path.join(fallbackHome, "missing-claude"),
          PI_CODING_AGENT_DIR: path.join(fallbackHome, "missing-pi"),
          OPENCODE_CONFIG_DIR: path.join(fallbackHome, "missing-opencode"),
        },
        applicationsDir: path.join(fallbackHome, "Applications"),
      }).map((target) => [target.id, target]),
    );
    expect(fallbackTargets.get("claude-code")?.skillsRootDir).toBe(
      path.join(fallbackHome, ".claude", "skills"),
    );
    expect(fallbackTargets.get("pi")?.skillsRootDir).toBe(
      path.join(fallbackHome, ".pi", "agent", "skills"),
    );
    expect(fallbackTargets.get("opencode")?.skillsRootDir).toBe(
      path.join(fallbackHome, ".config", "opencode", "skills"),
    );
  });

  it("deduplicates targets whose skills directory is symlinked", () => {
    const home = makeTempDir();
    fs.mkdirSync(path.join(home, ".agents", "skills"), { recursive: true });
    fs.mkdirSync(path.join(home, ".cursor"), { recursive: true });
    fs.symlinkSync(
      path.join(home, ".agents", "skills"),
      path.join(home, ".cursor", "skills"),
    );

    const targets = detectAgentSkillTargets({
      homeDir: home,
      platform: "darwin",
      env: {},
      applicationsDir: path.join(home, "Applications"),
    });
    const ids = targets.map((target) => target.id);
    expect(ids).toEqual(["agents-standard"]);
    expect(targets[0]?.aliases).toContain("Cursor");
  });
});

describe("seedSkillToTarget", () => {
  it("installs into a missing target and reports up_to_date on a repeat run", () => {
    const home = makeTempDir();
    const source = makeTempDir();
    makeSkillTree(source);
    const sha256 = computeDirectorySha256(source);
    const target = targetAt(path.join(home, ".claude", "skills"));

    const first = seedSkillToTarget({
      sourceDir: source,
      bundledSha256: sha256,
      appVersion: "0.3.0",
      target,
    });
    expect(first.status).toBe("installed");
    expect(fs.existsSync(path.join(target.targetSkillDir, "SKILL.md"))).toBe(true);
    expect(
      fs.existsSync(path.join(target.targetSkillDir, ".bayclaw-managed.json")),
    ).toBe(true);

    const second = seedSkillToTarget({
      sourceDir: source,
      bundledSha256: sha256,
      appVersion: "0.3.0",
      target,
    });
    expect(second.status).toBe("up_to_date");
  });

  it("never touches a symlink, even when forced", () => {
    const home = makeTempDir();
    const source = makeTempDir();
    makeSkillTree(source);
    const external = makeTempDir();
    writeFile(external, "keep.md", "keep\n");
    const skillsRoot = path.join(home, ".agents", "skills");
    fs.mkdirSync(skillsRoot, { recursive: true });
    const target = targetAt(skillsRoot);
    fs.symlinkSync(external, target.targetSkillDir);

    const result = seedSkillToTarget({
      sourceDir: source,
      bundledSha256: computeDirectorySha256(source),
      appVersion: "0.3.0",
      target,
      forceReplace: true,
    });

    expect(result.status).toBe("skipped_symlink");
    expect(fs.lstatSync(target.targetSkillDir).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(external, "keep.md"), "utf8")).toBe("keep\n");
  });

  it("leaves an unmanaged directory alone unless forced", () => {
    const home = makeTempDir();
    const source = makeTempDir();
    makeSkillTree(source);
    const skillsRoot = path.join(home, ".cursor", "skills");
    fs.mkdirSync(skillsRoot, { recursive: true });
    const target = targetAt(skillsRoot);
    writeFile(target.targetSkillDir, "SKILL.md", "# Custom\n");

    expect(
      seedSkillToTarget({
        sourceDir: source,
        bundledSha256: computeDirectorySha256(source),
        appVersion: "0.3.0",
        target,
      }).status,
    ).toBe("skipped_user_managed");

    const forced = seedSkillToTarget({
      sourceDir: source,
      bundledSha256: computeDirectorySha256(source),
      appVersion: "0.3.0",
      target,
      forceReplace: true,
    });
    expect(forced.status).toBe("updated");
    expect(
      fs.readFileSync(path.join(target.targetSkillDir, "SKILL.md"), "utf8"),
    ).toBe("# Skill\n");
  });

  it("upgrades an untouched managed skill but protects user edits", () => {
    const home = makeTempDir();
    const sourceA = makeTempDir();
    const sourceB = makeTempDir();
    makeSkillTree(sourceA, "# Skill A\n");
    makeSkillTree(sourceB, "# Skill B\n");
    const target = targetAt(path.join(home, ".claude", "skills"));

    seedSkillToTarget({
      sourceDir: sourceA,
      bundledSha256: computeDirectorySha256(sourceA),
      appVersion: "0.3.0",
      target,
    });

    const upgraded = seedSkillToTarget({
      sourceDir: sourceB,
      bundledSha256: computeDirectorySha256(sourceB),
      appVersion: "0.3.1",
      target,
    });
    expect(upgraded.status).toBe("updated");
    expect(
      fs.readFileSync(path.join(target.targetSkillDir, "SKILL.md"), "utf8"),
    ).toBe("# Skill B\n");

    writeFile(target.targetSkillDir, "SKILL.md", "# User edited\n");
    const protectedResult = seedSkillToTarget({
      sourceDir: sourceB,
      bundledSha256: computeDirectorySha256(sourceB),
      appVersion: "0.3.1",
      target,
    });
    expect(protectedResult.status).toBe("skipped_user_modified");
    expect(
      fs.readFileSync(path.join(target.targetSkillDir, "SKILL.md"), "utf8"),
    ).toBe("# User edited\n");
  });
});

describe("seedCliBinary", () => {
  it("installs an executable binary, then reports up_to_date", () => {
    const home = makeTempDir();
    const source = writeFile(makeTempDir(), "multica", "binary-v1");
    const sha256 = computeFileSha256(source);
    const state: AgentSeedState = {};

    const first = seedCliBinary({
      sourcePath: source,
      bundledSha256: sha256,
      state,
      platform: "darwin",
      homeDir: home,
    });
    expect(first.status).toBe("installed");
    const destination = resolveCliInstallPath({ platform: "darwin", homeDir: home });
    expect(first.targetPath).toBe(destination);
    expect(fs.statSync(destination).mode & 0o111).not.toBe(0);

    const second = seedCliBinary({
      sourcePath: source,
      bundledSha256: sha256,
      state,
      platform: "darwin",
      homeDir: home,
    });
    expect(second.status).toBe("up_to_date");
  });

  it("upgrades a binary it previously wrote and skips a foreign one", () => {
    const home = makeTempDir();
    const destination = resolveCliInstallPath({ platform: "darwin", homeDir: home });
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, "binary-old");
    const oldSha = computeFileSha256(destination);

    const upgradedSource = writeFile(makeTempDir(), "multica", "binary-new");
    const upgradedSha = computeFileSha256(upgradedSource);

    expect(
      seedCliBinary({
        sourcePath: upgradedSource,
        bundledSha256: upgradedSha,
        state: { lastSeededCliSha256: oldSha },
        platform: "darwin",
        homeDir: home,
      }).status,
    ).toBe("updated");
    expect(fs.readFileSync(destination, "utf8")).toBe("binary-new");

    const thirdSource = writeFile(makeTempDir(), "multica", "binary-third");
    expect(
      seedCliBinary({
        sourcePath: thirdSource,
        bundledSha256: computeFileSha256(thirdSource),
        state: {},
        platform: "darwin",
        homeDir: home,
      }).status,
    ).toBe("skipped_user_managed");
    expect(fs.readFileSync(destination, "utf8")).toBe("binary-new");

    expect(
      seedCliBinary({
        sourcePath: thirdSource,
        bundledSha256: computeFileSha256(thirdSource),
        state: {},
        platform: "darwin",
        homeDir: home,
        forceReplace: true,
      }).status,
    ).toBe("updated");
    expect(fs.readFileSync(destination, "utf8")).toBe("binary-third");
  });

  it("refuses a bundled binary whose digest does not match the manifest", () => {
    const home = makeTempDir();
    const source = writeFile(makeTempDir(), "multica", "corrupted");
    const result = seedCliBinary({
      sourcePath: source,
      bundledSha256: "0".repeat(64),
      state: {},
      platform: "darwin",
      homeDir: home,
    });
    expect(result.status).toBe("error");
    expect(result.error).toMatch(/checksum mismatch/i);
    expect(
      fs.existsSync(resolveCliInstallPath({ platform: "darwin", homeDir: home })),
    ).toBe(false);
  });

  it("never overwrites a symlinked CLI, even when forced", () => {
    const home = makeTempDir();
    const destination = resolveCliInstallPath({ platform: "darwin", homeDir: home });
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    const realBinary = writeFile(makeTempDir(), "multica-real", "real");
    fs.symlinkSync(realBinary, destination);

    const source = writeFile(makeTempDir(), "multica", "bundled");
    const result = seedCliBinary({
      sourcePath: source,
      bundledSha256: computeFileSha256(source),
      state: {},
      platform: "darwin",
      homeDir: home,
      forceReplace: true,
    });
    expect(result.status).toBe("skipped_symlink");
    expect(fs.lstatSync(destination).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(realBinary, "utf8")).toBe("real");
  });
});

describe("inspectCliPath and ensureCliOnPath", () => {
  it("detects an already-configured bin directory and a shadowing binary", () => {
    const home = makeTempDir();
    const binDir = path.join(home, ".local", "bin");
    const shadowDir = path.join(home, "shadow-bin");
    fs.mkdirSync(shadowDir, { recursive: true });
    fs.writeFileSync(path.join(shadowDir, "multica"), "shadow");

    const inspection = inspectCliPath({
      binDir,
      platform: "darwin",
      homeDir: home,
      env: { PATH: `${shadowDir}:${binDir}:/usr/bin`, SHELL: "/bin/zsh" },
    });
    expect(inspection.inCurrentPath).toBe(true);
    expect(inspection.shadowedBy).toBe(path.join(shadowDir, "multica"));

    expect(
      ensureCliOnPath({
        binDir,
        platform: "darwin",
        homeDir: home,
        env: { PATH: `${shadowDir}:${binDir}:/usr/bin`, SHELL: "/bin/zsh" },
      }).status,
    ).toBe("already_in_path");
  });

  it("appends an idempotent block to zsh profiles once", () => {
    const home = makeTempDir();
    const binDir = path.join(home, ".local", "bin");
    const env = { PATH: "/usr/bin:/bin", SHELL: "/bin/zsh" };

    const first = ensureCliOnPath({
      binDir,
      platform: "darwin",
      homeDir: home,
      env,
    });
    expect(first.status).toBe("added");
    expect(first.modifiedFiles).toEqual([
      path.join(home, ".zprofile"),
      path.join(home, ".zshrc"),
    ]);

    for (const profile of first.modifiedFiles ?? []) {
      const content = fs.readFileSync(profile, "utf8");
      expect(content).toContain(PATH_BLOCK_MARKER);
      expect(content).toContain(`export PATH="$HOME/.local/bin:$PATH"`);
    }

    expect(
      ensureCliOnPath({ binDir, platform: "darwin", homeDir: home, env }).status,
    ).toBe("already_in_profile");
  });

  it("writes a custom bin directory and is idempotent", () => {
    const home = makeTempDir();
    const binDir = path.join(home, "tools", "bin");
    const first = ensureCliOnPath({
      binDir,
      platform: "linux",
      homeDir: home,
      env: { PATH: "/usr/bin", SHELL: "/bin/bash" },
    });
    expect(first.status).toBe("added");
    const profile = path.join(home, ".bash_profile");
    expect(fs.readFileSync(profile, "utf8")).toContain(binDir);
    expect(first.modifiedFiles).not.toContain(path.join(home, ".bashrc"));
  });

  it("respects a previous registration after the user removes it", () => {
    const home = makeTempDir();
    const binDir = path.join(home, ".local", "bin");
    const env = { PATH: "/usr/bin", SHELL: "/bin/zsh" };
    ensureCliOnPath({ binDir, platform: "darwin", homeDir: home, env });
    fs.rmSync(path.join(home, ".zprofile"));
    fs.rmSync(path.join(home, ".zshrc"));

    const result = ensureCliOnPath({
      binDir,
      platform: "darwin",
      homeDir: home,
      env,
      state: { pathConfiguredOnce: true },
    });
    expect(result.status).toBe("skipped_previously_configured");
    expect(fs.existsSync(path.join(home, ".zprofile"))).toBe(false);
  });

  it("honors BAYCLAW_NO_PATH_UPDATE but lets force override it", () => {
    const home = makeTempDir();
    const binDir = path.join(home, ".local", "bin");
    const env = { PATH: "/usr/bin", SHELL: "/bin/zsh", BAYCLAW_NO_PATH_UPDATE: "1" };
    expect(ensureCliOnPath({ binDir, platform: "darwin", homeDir: home, env }).status).toBe(
      "disabled",
    );
    expect(
      ensureCliOnPath({ binDir, platform: "darwin", homeDir: home, env, force: true })
        .status,
    ).toBe("added");
  });

  it("passes the Windows bin directory through the environment, not the script", () => {
    const home = makeTempDir();
    const binDir = "C:\\Users\\tester\\AppData\\Local\\BayClaw\\bin";
    const execFileSync = vi.fn().mockReturnValue("");

    const result = ensureCliOnPath({
      binDir,
      platform: "win32",
      homeDir: home,
      env: { PATH: "C:\\Windows", BAYCLAW_NO_PATH_UPDATE: "0" },
      execFileSync,
      existsSync: () => false,
    });

    expect(result.status).toBe("added");
    expect(execFileSync).toHaveBeenCalledTimes(2);
    const [file, args, options] = execFileSync.mock.calls[1] as [
      string,
      string[],
      { env: Record<string, string> },
    ];
    expect(file).toBe("powershell.exe");
    expect(args[0]).toBe("-NoProfile");
    expect(args[1]).toBe("-NonInteractive");
    expect(args[2]).toBe("-Command");
    expect(args[3]).not.toContain(binDir);
    expect(args[3]).toContain("BAYCLAW_PATH_ENTRY");
    expect(options.env.BAYCLAW_PATH_ENTRY).toBe(binDir);
  });
});

describe("bundle manifest handling and the orchestrator", () => {
  function prepareResources(): {
    resourcesDir: string;
    skillSha: string;
    cliSha: string;
  } {
    const resourcesDir = makeTempDir();
    const skillDir = path.join(resourcesDir, "skills", "multica-cli");
    makeSkillTree(skillDir);
    const cliSource = writeFile(resourcesDir, "cli/multica", "cli-binary");
    const skillSha = computeDirectorySha256(skillDir);
    const cliSha = computeFileSha256(cliSource);
    fs.writeFileSync(
      path.join(resourcesDir, "bundle-manifest.json"),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          appVersion: "0.3.0",
          cli: {
            relativePath: "cli/multica",
            version: "v0.3.0-test",
            commit: "abc1234",
            sha256: cliSha,
            platform: "darwin",
            arch: "arm64",
          },
          skills: [
            {
              name: "multica-cli",
              relativePath: "skills/multica-cli",
              sha256: skillSha,
              fileCount: 3,
            },
          ],
        },
        null,
        2,
      )}\n`,
    );
    return { resourcesDir, skillSha, cliSha };
  }

  it("rejects a manifest that escapes the resources directory", () => {
    const resourcesDir = makeTempDir();
    fs.writeFileSync(
      path.join(resourcesDir, "bundle-manifest.json"),
      JSON.stringify({
        schemaVersion: 1,
        appVersion: "0.3.0",
        cli: null,
        skills: [
          {
            name: "multica-cli",
            relativePath: "../evil",
            sha256: "0".repeat(64),
            fileCount: 1,
          },
        ],
      }),
    );

    expect(readBundleManifest(resourcesDir).manifest).toBeNull();
    const report = seedBundledCliAndSkills({
      resourcesDir,
      userDataDir: makeTempDir(),
      platform: "darwin",
      homeDir: makeTempDir(),
      env: {},
    });
    expect(report.available).toBe(false);
    expect(report.error).toMatch(/outside the resources directory/i);
  });

  it("reports unavailable when the manifest is missing", () => {
    const report = seedBundledCliAndSkills({
      resourcesDir: makeTempDir(),
      userDataDir: makeTempDir(),
      platform: "darwin",
      homeDir: makeTempDir(),
      env: {},
    });
    expect(report.available).toBe(false);
    expect(formatSeedSummary(report).detail).toContain("development build");
  });

  it("installs CLI and skill, persists state, and is idempotent", () => {
    const { resourcesDir, cliSha } = prepareResources();
    const home = makeTempDir();
    const userDataDir = makeTempDir();
    const base = {
      resourcesDir,
      userDataDir,
      platform: "darwin" as const,
      homeDir: home,
      env: { PATH: "/usr/bin:/bin", SHELL: "/bin/zsh" },
      applicationsDir: path.join(home, "Applications"),
    };

    const first = seedBundledCliAndSkills({ ...base, ensurePath: false });
    expect(first.available).toBe(true);
    expect(first.cli?.status).toBe("installed");
    expect(first.cli?.version).toBe("v0.3.0-test");
    expect(first.path).toEqual({ status: "not_configured", shadowedBy: null });
    expect(formatSeedSummary(first).needsPathSetup).toBe(true);
    expect(fs.existsSync(path.join(home, ".zprofile"))).toBe(false);
    expect(first.skills.map((entry) => entry.target.id)).toEqual(["agents-standard"]);
    expect(first.counts.installed).toBe(1);

    const statePath = path.join(userDataDir, SEED_STATE_FILENAME);
    const state = JSON.parse(fs.readFileSync(statePath, "utf8")) as AgentSeedState;
    expect(state.lastSeededCliSha256).toBe(cliSha);
    expect(fs.statSync(statePath).mode & 0o777).toBe(0o600);

    const second = seedBundledCliAndSkills({ ...base, ensurePath: false });
    expect(second.cli?.status).toBe("up_to_date");
    expect(second.counts.upToDate).toBe(1);

    const withPath = seedBundledCliAndSkills({ ...base, ensurePath: true });
    expect(withPath.path?.status).toBe("added");
    const persisted = JSON.parse(
      fs.readFileSync(statePath, "utf8"),
    ) as AgentSeedState;
    expect(persisted.pathConfiguredOnce).toBe(true);
  });

  it("seeds the optional herdr-core hc binary with the same guardrails", () => {
    const { resourcesDir } = prepareResources();
    const hcSource = writeFile(resourcesDir, "cli/hc", "hc-binary");
    const manifestPath = path.join(resourcesDir, "bundle-manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as Record<
      string,
      unknown
    >;
    manifest.herdrCore = {
      relativePath: "cli/hc",
      version: "0.1.23",
      commit: "hcc0ffee",
      sha256: computeFileSha256(hcSource),
      platform: "darwin",
      arch: "arm64",
    };
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    expect(readBundleManifest(resourcesDir).manifest?.herdrCore).toMatchObject({
      relativePath: "cli/hc",
      version: "0.1.23",
    });

    const home = makeTempDir();
    const userDataDir = makeTempDir();
    const report = seedBundledCliAndSkills({
      resourcesDir,
      userDataDir,
      platform: "darwin",
      homeDir: home,
      env: { PATH: "/usr/bin:/bin" },
      ensurePath: false,
    });

    expect(report.herdrCore).toMatchObject({
      status: "installed",
      targetPath: path.join(home, ".local", "bin", "hc"),
      version: "0.1.23",
    });
    expect(fs.readFileSync(path.join(home, ".local", "bin", "hc"), "utf8")).toBe(
      "hc-binary",
    );
    const state = JSON.parse(
      fs.readFileSync(path.join(userDataDir, SEED_STATE_FILENAME), "utf8"),
    ) as AgentSeedState;
    expect(state.lastSeededHcSha256).toBe(computeFileSha256(hcSource));

    // A user-managed hc is never overwritten.
    fs.writeFileSync(path.join(home, ".local", "bin", "hc"), "custom-hc");
    const second = seedBundledCliAndSkills({
      resourcesDir,
      userDataDir,
      platform: "darwin",
      homeDir: home,
      env: { PATH: "/usr/bin:/bin" },
      ensurePath: false,
    });
    expect(second.herdrCore?.status).toBe("skipped_user_managed");
    expect(fs.readFileSync(path.join(home, ".local", "bin", "hc"), "utf8")).toBe(
      "custom-hc",
    );
  });

  it("leaves herdrCore null when the bundle has no hc binary", () => {
    const { resourcesDir } = prepareResources();
    const report = seedBundledCliAndSkills({
      resourcesDir,
      userDataDir: makeTempDir(),
      platform: "darwin",
      homeDir: makeTempDir(),
      env: { PATH: "/usr/bin:/bin" },
      ensurePath: false,
    });
    expect(report.herdrCore).toBeNull();
  });

  it("formats a compact summary with PATH setup and custom skips", () => {
    const report: SeedRunReport = {
      available: true,
      appVersion: "0.3.0",
      previousAppVersion: null,
      appVersionChanged: false,
      cli: {
        status: "updated",
        targetPath: "/home/u/.local/bin/multica",
        version: "v0.4.19-bayclaw.1",
        sha256: "a",
      },
      path: { status: "not_configured", shadowedBy: "/opt/homebrew/bin/multica" },
      skills: [
        {
          target: { ...targetAt("/home/u/.agents/skills"), label: "Agents Standard" },
          result: { status: "installed", targetPath: "/a" },
        },
        {
          target: { ...targetAt("/home/u/.cursor/skills"), label: "Cursor" },
          result: { status: "up_to_date", targetPath: "/b" },
        },
        {
          target: { ...targetAt("/home/u/.claude/skills"), label: "Claude Code" },
          result: { status: "skipped_user_managed", targetPath: "/c" },
        },
      ],
      caCert: null,
      cliConfig: null,
      counts: {
        installed: 1,
        updated: 0,
        upToDate: 1,
        skippedSymlink: 0,
        skippedUserManaged: 1,
        skippedUserModified: 0,
        errors: 0,
      },
    };

    const summary = formatSeedSummary(report);
    expect(summary.needsPathSetup).toBe(true);
    expect(summary.hasSkippedCustom).toBe(true);
    expect(summary.detail).toContain("v0.4.19-bayclaw.1");
    expect(summary.detail).toContain("/home/u/.local/bin/multica");
    expect(summary.detail).toContain("shadowed by /opt/homebrew/bin/multica");
    expect(summary.detail).toContain("Left untouched: Claude Code");
    expect(summary.detail).toContain("Changed: Agents Standard");
    expect(summary.message).toMatch(/custom items were left untouched/);

    const previouslyConfigured = formatSeedSummary({
      ...report,
      path: { status: "skipped_previously_configured", shadowedBy: null },
    });
    expect(previouslyConfigured.needsPathSetup).toBe(true);
  });

  it("writes and reloads seed state atomically", () => {
    const userDataDir = makeTempDir();
    saveSeedState(userDataDir, { pathConfiguredOnce: true, lastSeededCliSha256: "abc" });
    const state = JSON.parse(
      fs.readFileSync(path.join(userDataDir, SEED_STATE_FILENAME), "utf8"),
    ) as AgentSeedState;
    expect(state).toMatchObject({ pathConfiguredOnce: true, lastSeededCliSha256: "abc" });
  });

  it("seeds a bundled CLI signed after afterPack (no manifest sha256) and records its live digest", () => {
    const resourcesDir = makeTempDir();
    const skillDir = path.join(resourcesDir, "skills", "multica-cli");
    makeSkillTree(skillDir);
    const cliSource = writeFile(resourcesDir, "cli/multica", "signed-mach-o-bytes");
    const liveSha = computeFileSha256(cliSource);
    fs.writeFileSync(
      path.join(resourcesDir, "bundle-manifest.json"),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          appVersion: "0.3.0",
          cli: {
            relativePath: "cli/multica",
            version: "v0.3.0-signed",
            commit: "abc1234",
            platform: "darwin",
            arch: "arm64",
          },
          skills: [
            {
              name: "multica-cli",
              relativePath: "skills/multica-cli",
              sha256: computeDirectorySha256(skillDir),
              fileCount: 3,
            },
          ],
        },
        null,
        2,
      )}\n`,
    );

    const home = makeTempDir();
    const userDataDir = makeTempDir();
    const first = seedBundledCliAndSkills({
      resourcesDir,
      userDataDir,
      platform: "darwin",
      homeDir: home,
      env: { PATH: "/usr/bin:/bin", SHELL: "/bin/zsh" },
      applicationsDir: path.join(home, "Applications"),
      ensurePath: false,
    });
    expect(first.available).toBe(true);
    expect(first.cli?.status).toBe("installed");
    expect(first.cli?.sha256).toBe(liveSha);

    const persisted = JSON.parse(
      fs.readFileSync(path.join(userDataDir, SEED_STATE_FILENAME), "utf8"),
    ) as AgentSeedState;
    expect(persisted.lastSeededCliSha256).toBe(liveSha);

    // Simulating a newer signed binary in the next app update upgrades cleanly.
    fs.writeFileSync(cliSource, "signed-mach-o-bytes-v2");
    const v2Sha = computeFileSha256(cliSource);
    const second = seedBundledCliAndSkills({
      resourcesDir,
      userDataDir,
      platform: "darwin",
      homeDir: home,
      env: { PATH: "/usr/bin:/bin", SHELL: "/bin/zsh" },
      applicationsDir: path.join(home, "Applications"),
      ensurePath: false,
    });
    expect(second.cli?.status).toBe("updated");
    expect(second.cli?.sha256).toBe(v2Sha);
  });

  function writeStarResources(appVersion: string): {
    resourcesDir: string;
    home: string;
    skillDir: string;
    managedSkills: string;
    attachedSkills: string;
    writeManifest: (version: string) => void;
    extraTargets: Array<{
      id: string;
      label: string;
      skillsRootDir: string;
      alwaysSeed?: boolean;
      detectPaths?: string[];
    }>;
  } {
    const resourcesDir = makeTempDir();
    const skillDir = path.join(resourcesDir, "skills", "multica-cli");
    makeSkillTree(skillDir);
    const cliSource = writeFile(resourcesDir, "cli/multica", "cli-binary");
    const writeManifest = (version: string): void => {
      fs.writeFileSync(
        path.join(resourcesDir, "bundle-manifest.json"),
        `${JSON.stringify(
          {
            schemaVersion: 1,
            appVersion: version,
            cli: {
              relativePath: "cli/multica",
              version: `v${version}-test`,
              commit: "abc1234",
              sha256: computeFileSha256(cliSource),
              platform: "darwin",
              arch: "arm64",
            },
            skills: [
              {
                name: "multica-cli",
                relativePath: "skills/multica-cli",
                sha256: computeDirectorySha256(skillDir),
                fileCount: 3,
              },
            ],
          },
          null,
          2,
        )}\n`,
      );
    };
    writeManifest(appVersion);

    const home = makeTempDir();
    const managedRoot = path.join(home, "star-data", "openclaw");
    const attachedRoot = path.join(home, "HelixHelm", "data", "openclaw");
    return {
      resourcesDir,
      home,
      skillDir,
      writeManifest,
      managedSkills: path.join(managedRoot, "skills"),
      attachedSkills: path.join(attachedRoot, "skills"),
      extraTargets: [
        {
          id: "bayclaw-star-managed",
          label: "Star (Managed OpenClaw)",
          skillsRootDir: path.join(managedRoot, "skills"),
          alwaysSeed: true,
          detectPaths: [managedRoot],
        },
        {
          id: "helixhelm-attached",
          label: "HelixHelm (Attached OpenClaw)",
          skillsRootDir: path.join(attachedRoot, "skills"),
          alwaysSeed: false,
          detectPaths: [attachedRoot],
        },
      ],
    };
  }

  it("seeds and auto-updates Managed Star and attached HelixHelm extra targets", () => {
    const {
      resourcesDir,
      home,
      skillDir,
      writeManifest,
      managedSkills,
      attachedSkills,
      extraTargets,
    } = writeStarResources("0.3.5");
    const userDataDir = makeTempDir();
    // An attached HelixHelm root exists, which opts its target in.
    fs.mkdirSync(path.dirname(attachedSkills), { recursive: true });
    const base = {
      resourcesDir,
      userDataDir,
      platform: "darwin" as const,
      homeDir: home,
      env: { PATH: "/usr/bin:/bin", SHELL: "/bin/zsh" },
      applicationsDir: path.join(home, "Applications"),
      ensurePath: false,
      extraTargets,
    };
    const resultFor = (report: SeedRunReport, id: string) =>
      report.skills.find((entry) => entry.target.id === id)?.result.status;

    const first = seedBundledCliAndSkills(base);
    expect(resultFor(first, "bayclaw-star-managed")).toBe("installed");
    expect(resultFor(first, "helixhelm-attached")).toBe("installed");
    expect(fs.existsSync(path.join(managedSkills, "multica-cli", "SKILL.md"))).toBe(
      true,
    );
    expect(fs.existsSync(path.join(attachedSkills, "multica-cli", "SKILL.md"))).toBe(
      true,
    );

    // Same bundled SHA-256 for both roots is a no-op.
    const same = seedBundledCliAndSkills(base);
    expect(resultFor(same, "bayclaw-star-managed")).toBe("up_to_date");
    expect(resultFor(same, "helixhelm-attached")).toBe("up_to_date");

    // A new app version ships a new skill SHA-256, so both roots update.
    makeSkillTree(skillDir, "# Skill v2\n");
    writeManifest("0.3.6");
    const upgraded = seedBundledCliAndSkills(base);
    expect(resultFor(upgraded, "bayclaw-star-managed")).toBe("updated");
    expect(resultFor(upgraded, "helixhelm-attached")).toBe("updated");

    // The user edits one managed copy; that copy is never overwritten again.
    fs.appendFileSync(
      path.join(managedSkills, "multica-cli", "SKILL.md"),
      "\nlocal edit\n",
    );
    makeSkillTree(skillDir, "# Skill v3\n");
    writeManifest("0.3.7");
    const edited = seedBundledCliAndSkills(base);
    expect(resultFor(edited, "bayclaw-star-managed")).toBe("skipped_user_modified");
    expect(resultFor(edited, "helixhelm-attached")).toBe("updated");
  });

  it("deduplicates a Managed Star extra target that OPENCLAW_STATE_DIR already covers", () => {
    const home = makeTempDir();
    const managedRoot = path.join(home, "star-data", "openclaw");
    const managedSkills = path.join(managedRoot, "skills");
    fs.mkdirSync(managedRoot, { recursive: true });
    const targets = detectAgentSkillTargets({
      homeDir: home,
      platform: "darwin",
      env: { OPENCLAW_STATE_DIR: managedRoot },
      applicationsDir: path.join(home, "Applications"),
      extraTargets: [
        {
          id: "bayclaw-star-managed",
          label: "Star (Managed OpenClaw)",
          skillsRootDir: managedSkills,
          alwaysSeed: true,
          detectPaths: [managedRoot],
        },
      ],
    });

    expect(targets.filter((target) => target.skillsRootDir === managedSkills)).toHaveLength(
      1,
    );
    const openclaw = targets.find((target) => target.id === "openclaw");
    expect(openclaw).toBeDefined();
    expect(openclaw?.aliases).toContain("Star (Managed OpenClaw)");
    expect(targets.some((target) => target.id === "bayclaw-star-managed")).toBe(false);
  });

  it("reports previousAppVersion and appVersionChanged across an APP upgrade", () => {
    const { resourcesDir, home, writeManifest } = writeStarResources("0.3.5");
    const userDataDir = makeTempDir();
    const base = {
      resourcesDir,
      userDataDir,
      platform: "darwin" as const,
      homeDir: home,
      env: { PATH: "/usr/bin:/bin" },
      applicationsDir: path.join(home, "Applications"),
      ensurePath: false,
    };
    const readState = () =>
      JSON.parse(fs.readFileSync(path.join(userDataDir, SEED_STATE_FILENAME), "utf8")) as AgentSeedState;

    const first = seedBundledCliAndSkills(base);
    expect(first.previousAppVersion).toBeNull();
    expect(first.appVersionChanged).toBe(false);
    expect(readState().lastAppVersion).toBe("0.3.5");

    const repeat = seedBundledCliAndSkills(base);
    expect(repeat.previousAppVersion).toBe("0.3.5");
    expect(repeat.appVersionChanged).toBe(false);

    writeManifest("0.3.6");
    const upgraded = seedBundledCliAndSkills(base);
    expect(upgraded.previousAppVersion).toBe("0.3.5");
    expect(upgraded.appVersionChanged).toBe(true);
    expect(readState().lastAppVersion).toBe("0.3.6");
  });

  it("includes CLI, PATH, and skill error details in formatSeedSummary", () => {
    const summary = formatSeedSummary({
      available: true,
      appVersion: "0.3.0",
      previousAppVersion: null,
      appVersionChanged: false,
      cli: {
        status: "error",
        targetPath: "/home/u/.local/bin/multica",
        version: "v0.3.0",
        error: "Permission denied",
      },
      path: { status: "error", error: "Profile read-only" },
      skills: [
        {
          target: { ...targetAt("/home/u/.cursor/skills"), label: "Cursor" },
          result: { status: "error", targetPath: "/c", error: "EACCES" },
        },
      ],
      caCert: null,
      cliConfig: null,
      counts: {
        installed: 0,
        updated: 0,
        upToDate: 0,
        skippedSymlink: 0,
        skippedUserManaged: 0,
        skippedUserModified: 0,
        errors: 1,
      },
    });
    expect(summary.message).toMatch(/finished with errors/);
    expect(summary.detail).toContain("failed (Permission denied)");
    expect(summary.detail).toContain("PATH: failed (Profile read-only)");
    expect(summary.detail).toContain("Failed: Cursor (EACCES).");
  });
});

describe("Windows PATH prepending and prioritization", () => {
  const binDir = "C:\\Users\\tester\\AppData\\Local\\BayClaw\\bin";

  function runWindowsPathUpdate(
    env: Record<string, string>,
    prioritize?: boolean,
  ): {
    result: ReturnType<typeof ensureCliOnPath>;
    execFileSync: ReturnType<typeof vi.fn>;
  } {
    const execFileSync = vi.fn().mockReturnValue("");
    const result = ensureCliOnPath({
      binDir,
      platform: "win32",
      homeDir: makeTempDir(),
      env,
      execFileSync,
      existsSync: () => false,
      ...(prioritize === undefined ? {} : { prioritize }),
    });
    return { result, execFileSync };
  }

  function commandCall(execFileSync: ReturnType<typeof vi.fn>): {
    script: string;
    env: Record<string, string>;
  } {
    const calls = execFileSync.mock.calls as Array<
      [string, string[], { env: Record<string, string> }]
    >;
    const [file, args, options] = calls[1]!;
    expect(file).toBe("powershell.exe");
    return { script: args[3]!, env: options.env };
  }

  it("prepends a new entry and passes the bin directory through the environment", () => {
    const { result, execFileSync } = runWindowsPathUpdate({
      PATH: "C:\\Windows",
      BAYCLAW_NO_PATH_UPDATE: "0",
    });

    expect(result.status).toBe("added");
    const { script, env } = commandCall(execFileSync);
    expect(script).not.toContain(binDir);
    expect(script).toContain("BAYCLAW_PATH_ENTRY");
    expect(script).toContain("$prioritize = ($env:BAYCLAW_PATH_PRIORITIZE -eq '1')");
    expect(script).toContain("$new = $entry + ';' + ($parts -join ';')");
    expect(script).not.toContain("$current.TrimEnd(';') + ';' + $entry");
    expect(env.BAYCLAW_PATH_ENTRY).toBe(binDir);
    expect(env.BAYCLAW_PATH_PRIORITIZE).toBe("0");
  });

  it("leaves an existing non-first entry alone unless prioritizing", () => {
    const env = {
      PATH: `C:\\Windows;${binDir}`,
      BAYCLAW_NO_PATH_UPDATE: "0",
    };

    const plain = runWindowsPathUpdate(env);
    expect(plain.result.status).toBe("already_in_path");
    expect(plain.execFileSync).toHaveBeenCalledTimes(1);

    const prioritized = runWindowsPathUpdate(env, true);
    expect(prioritized.result.status).toBe("added");
    const { script, env: passedEnv } = commandCall(prioritized.execFileSync);
    expect(passedEnv.BAYCLAW_PATH_PRIORITIZE).toBe("1");
    expect(script).toContain("if ($index -gt 0 -and -not $prioritize) { exit 0 }");
    expect(script).toContain("Where-Object { $_.TrimEnd('\\') -ine $normalized }");
  });
});

describe("macOS PATH prioritization for a shadowed CLI", () => {
  it("appends the BayClaw block after earlier PATH assignments and is idempotent", () => {
    const home = makeTempDir();
    const binDir = path.join(home, ".local", "bin");
    const shadowDir = path.join(home, "homebrew-bin");
    fs.mkdirSync(shadowDir, { recursive: true });
    fs.writeFileSync(path.join(shadowDir, "multica"), "shadow");
    const zshrc = path.join(home, ".zshrc");
    fs.writeFileSync(
      zshrc,
      `export PATH="$HOME/.local/bin:$PATH"\neval "$(/opt/homebrew/bin/brew shellenv)"\n`,
    );
    const env = { PATH: `${shadowDir}:${binDir}:/usr/bin`, SHELL: "/bin/zsh" };

    expect(
      ensureCliOnPath({ binDir, platform: "darwin", homeDir: home, env }).status,
    ).toBe("already_in_path");

    const first = ensureCliOnPath({
      binDir,
      platform: "darwin",
      homeDir: home,
      env,
      force: true,
      prioritize: true,
    });
    expect(first.status).toBe("added");
    expect(first.modifiedFiles).toEqual([path.join(home, ".zprofile"), zshrc]);

    const content = fs.readFileSync(zshrc, "utf8");
    expect(
      content
        .trimEnd()
        .endsWith(
          `${PATH_BLOCK_MARKER}\nexport PATH="$HOME/.local/bin:$PATH"`,
        ),
    ).toBe(true);
    expect(content.indexOf("brew shellenv")).toBeLessThan(
      content.indexOf(PATH_BLOCK_MARKER),
    );
    expect(fs.readFileSync(path.join(home, ".zprofile"), "utf8")).toContain(
      PATH_BLOCK_MARKER,
    );

    const second = ensureCliOnPath({
      binDir,
      platform: "darwin",
      homeDir: home,
      env,
      force: true,
      prioritize: true,
    });
    expect(second.status).toBe("already_in_profile");
    const afterSecond = fs.readFileSync(zshrc, "utf8");
    expect(afterSecond).toBe(content);
    expect(afterSecond.split(PATH_BLOCK_MARKER)).toHaveLength(2);
  });
});

describe("legacy migration detection and prompts", () => {
  function makeSeedReport(overrides: Partial<SeedRunReport> = {}): SeedRunReport {
    const base: SeedRunReport = {
      available: true,
      appVersion: "0.3.1",
      previousAppVersion: null,
      appVersionChanged: false,
      cli: {
        status: "up_to_date",
        targetPath: "/home/u/.local/bin/multica",
        version: "v0.4.19-bayclaw.1",
        sha256: "current-sha",
      },
      path: { status: "already_in_path", shadowedBy: null },
      skills: [
        {
          target: targetAt("/home/u/.agents/skills", "agents-standard", "Agents Standard"),
          result: { status: "up_to_date", targetPath: "/a" },
        },
      ],
      caCert: null,
      cliConfig: null,
      counts: {
        installed: 0,
        updated: 0,
        upToDate: 1,
        skippedSymlink: 0,
        skippedUserManaged: 0,
        skippedUserModified: 0,
        errors: 0,
      },
    };
    return { ...base, ...overrides };
  }

  function customSkillReport(
    status: "skipped_user_managed" | "skipped_user_modified" | "skipped_symlink",
  ): SeedRunReport {
    return makeSeedReport({
      skills: [
        {
          target: targetAt("/home/u/.claude/skills", "claude-code", "Claude Code"),
          result: { status, targetPath: "/home/u/.claude/skills/multica-cli" },
        },
      ],
    });
  }

  function customCliReport(): SeedRunReport {
    return makeSeedReport({
      cli: {
        status: "skipped_user_managed",
        targetPath: "/home/u/.local/bin/multica",
        version: "v0.4.19-bayclaw.1",
        sha256: "old-sha",
      },
    });
  }

  it("never prompts when everything is current or only symlinks are present", () => {
    const current = makeSeedReport();
    expect(computeLegacyPromptKey(current)).toBeNull();
    expect(shouldShowLegacyMigrationPrompt(current, {})).toEqual({
      show: false,
      key: null,
    });

    const symlinked = customSkillReport("skipped_symlink");
    expect(computeLegacyPromptKey(symlinked)).toBeNull();
    expect(
      shouldShowLegacyMigrationPrompt(symlinked, { lastLegacyPromptKey: "stale" }),
    ).toEqual({ show: false, key: null });
  });

  it("returns null when the bundle is unavailable", () => {
    expect(computeLegacyPromptKey({ ...makeSeedReport(), available: false })).toBeNull();
  });

  it("keys each legacy conflict deterministically", () => {
    const customCli = customCliReport();
    const key = computeLegacyPromptKey(customCli);
    expect(key).toMatch(/^[a-f0-9]{64}$/);
    expect(computeLegacyPromptKey(customCli)).toBe(key);
    expect(shouldShowLegacyMigrationPrompt(customCli, {})).toEqual({
      show: true,
      key,
    });

    for (const status of ["skipped_user_managed", "skipped_user_modified"] as const) {
      const report = customSkillReport(status);
      expect(computeLegacyPromptKey(report)).toMatch(/^[a-f0-9]{64}$/);
      expect(shouldShowLegacyMigrationPrompt(report, {}).show).toBe(true);
    }

    const shadowed = makeSeedReport({
      path: { status: "already_in_path", shadowedBy: "/opt/homebrew/bin/multica" },
    });
    expect(shouldShowLegacyMigrationPrompt(shadowed, {}).show).toBe(true);
    expect(computeLegacyPromptKey(shadowed)).not.toBe(key);
  });

  it("stays quiet for a dismissed state until the version or a conflict changes", () => {
    const report = customCliReport();
    const key = computeLegacyPromptKey(report)!;

    expect(
      shouldShowLegacyMigrationPrompt(report, { lastLegacyPromptKey: key }),
    ).toEqual({ show: false, key });

    expect(
      shouldShowLegacyMigrationPrompt(
        { ...report, appVersion: "0.3.2" },
        { lastLegacyPromptKey: key },
      ).show,
    ).toBe(true);

    const newConflict = makeSeedReport({
      ...report,
      path: { status: "already_in_path", shadowedBy: "/opt/homebrew/bin/multica" },
    });
    expect(computeLegacyPromptKey(newConflict)).not.toBe(key);
    expect(
      shouldShowLegacyMigrationPrompt(newConflict, { lastLegacyPromptKey: key }).show,
    ).toBe(true);
  });

  it("reports PATH shadowing in formatSeedSummary with an actionable hint", () => {
    const summary = formatSeedSummary(
      makeSeedReport({
        path: { status: "already_in_path", shadowedBy: "/opt/homebrew/bin/multica" },
      }),
      "darwin",
    );
    expect(summary.hasShadowing).toBe(true);
    expect(summary.needsPathSetup).toBe(false);
    expect(summary.detail).toContain("brew uninstall multica");
  });

  it("explains Homebrew, Windows, and generic shadowing", () => {
    expect(formatShadowHint("/opt/homebrew/bin/multica", "darwin")).toContain(
      "brew uninstall multica",
    );
    expect(formatShadowHint("/usr/local/bin/multica", "darwin")).toContain(
      "brew uninstall multica",
    );
    const windows = formatShadowHint("C:\\old\\multica.exe", "win32");
    expect(windows).toContain("multica.exe");
    expect(windows).toContain('Click "Prioritize BayClaw CLI"');
    expect(formatShadowHint("/home/u/bin/multica", "linux")).toContain(
      "prioritize BayClaw's bin directory",
    );
  });

  it("describes custom-only, shadow-only, and combined legacy states", () => {
    const customOnly = formatLegacyMigrationPrompt(
      makeSeedReport({
        cli: {
          status: "skipped_user_managed",
          targetPath: "/home/u/.local/bin/multica",
          version: "v0.4.19-bayclaw.1",
          sha256: "old-sha",
        },
        skills: [
          {
            target: targetAt("/home/u/.claude/skills", "claude-code", "Claude Code"),
            result: {
              status: "skipped_user_modified",
              targetPath: "/home/u/.claude/skills/multica-cli",
              sha256: "edited",
            },
          },
        ],
      }),
      "darwin",
    );
    expect(customOnly.title).toBe("BayClaw — Upgrade Existing CLI & Skills");
    expect(customOnly.hasCustomItems).toBe(true);
    expect(customOnly.hasShadowing).toBe(false);
    expect(customOnly.message).toContain("existing multica CLI or agent skill");
    expect(customOnly.detail).toContain("/home/u/.local/bin/multica");
    expect(customOnly.detail).toContain("bundled version v0.4.19-bayclaw.1");
    expect(customOnly.detail).toContain("Claude Code");
    expect(customOnly.detail).toContain(
      "Symlink-managed skills (e.g. skills-hub) are never touched.",
    );
    expect(customOnly.detail).toContain(
      "future app updates keep them in sync automatically",
    );

    const shadowOnly = formatLegacyMigrationPrompt(
      makeSeedReport({
        path: { status: "already_in_path", shadowedBy: "/opt/homebrew/bin/multica" },
      }),
      "darwin",
    );
    expect(shadowOnly.hasCustomItems).toBe(false);
    expect(shadowOnly.hasShadowing).toBe(true);
    expect(shadowOnly.message).toContain("shadowing BayClaw's CLI");
    expect(shadowOnly.detail).toContain("brew uninstall multica");

    const combined = formatLegacyMigrationPrompt(
      makeSeedReport({
        cli: {
          status: "skipped_user_managed",
          targetPath: "/home/u/.local/bin/multica",
          sha256: "old-sha",
        },
        path: { status: "already_in_path", shadowedBy: "/opt/homebrew/bin/multica" },
      }),
      "darwin",
    );
    expect(combined.hasCustomItems).toBe(true);
    expect(combined.hasShadowing).toBe(true);
    expect(combined.message).toContain("and an older CLI on PATH");
  });

  it("round-trips lastLegacyPromptKey through the seed state file", () => {
    const dir = makeTempDir();
    saveSeedState(dir, {
      pathConfiguredOnce: true,
      lastLegacyPromptKey: "legacy-key",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(loadSeedState(dir)).toEqual({
      pathConfiguredOnce: true,
      lastLegacyPromptKey: "legacy-key",
    });
  });
});

describe("seedCaCert", () => {
  const CA_FIXTURE = path.join(__dirname, "__fixtures__", "test-root-ca.pem");
  const OTHER_CA_FIXTURE = path.join(__dirname, "__fixtures__", "test-leaf.pem");

  function sha256File(filePath: string): string {
    return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
  }

  it("installs the bundled certificate into ~/.multica/certs with 0644", () => {
    const home = makeTempDir();
    const result = seedCaCert({
      sourcePath: CA_FIXTURE,
      state: {},
      platform: "darwin",
      homeDir: home,
    });

    const target = resolveCaCertInstallPath({ homeDir: home });
    expect(target).toBe(path.join(home, ".multica", "certs", "bayclaw-ca.pem"));
    expect(result).toEqual({
      status: "installed",
      targetPath: target,
      sha256: sha256File(CA_FIXTURE),
    });
    expect(fs.readFileSync(target)).toEqual(fs.readFileSync(CA_FIXTURE));
    expect(fs.statSync(target).mode & 0o777).toBe(0o644);
  });

  it("reports up_to_date for identical content", () => {
    const home = makeTempDir();
    seedCaCert({ sourcePath: CA_FIXTURE, state: {}, platform: "darwin", homeDir: home });
    const result = seedCaCert({
      sourcePath: CA_FIXTURE,
      state: {},
      platform: "darwin",
      homeDir: home,
    });
    expect(result.status).toBe("up_to_date");
    expect(result.sha256).toBe(sha256File(CA_FIXTURE));
  });

  it("updates a certificate the seeder previously wrote", () => {
    const home = makeTempDir();
    const target = resolveCaCertInstallPath({ homeDir: home });
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(OTHER_CA_FIXTURE, target);
    const previousSha = sha256File(OTHER_CA_FIXTURE);

    const result = seedCaCert({
      sourcePath: CA_FIXTURE,
      state: { lastSeededCaCertSha256: previousSha },
      platform: "darwin",
      homeDir: home,
    });

    expect(result.status).toBe("updated");
    expect(result.sha256).toBe(sha256File(CA_FIXTURE));
    expect(fs.readFileSync(target)).toEqual(fs.readFileSync(CA_FIXTURE));
  });

  it("replaces a user-managed certificate only when forced", () => {
    const home = makeTempDir();
    const target = resolveCaCertInstallPath({ homeDir: home });
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(OTHER_CA_FIXTURE, target);

    const skipped = seedCaCert({
      sourcePath: CA_FIXTURE,
      state: {},
      platform: "darwin",
      homeDir: home,
    });
    expect(skipped.status).toBe("skipped_user_managed");
    expect(skipped.sha256).toBe(sha256File(OTHER_CA_FIXTURE));
    expect(fs.readFileSync(target)).toEqual(fs.readFileSync(OTHER_CA_FIXTURE));

    const forced = seedCaCert({
      sourcePath: CA_FIXTURE,
      state: {},
      forceReplace: true,
      platform: "darwin",
      homeDir: home,
    });
    expect(forced.status).toBe("updated");
    expect(fs.readFileSync(target)).toEqual(fs.readFileSync(CA_FIXTURE));
  });

  it("never touches a symlinked certificate path", () => {
    const home = makeTempDir();
    const target = resolveCaCertInstallPath({ homeDir: home });
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const userFile = path.join(home, "managed-root.pem");
    fs.copyFileSync(OTHER_CA_FIXTURE, userFile);
    fs.symlinkSync(userFile, target);

    const result = seedCaCert({
      sourcePath: CA_FIXTURE,
      state: {},
      forceReplace: true,
      platform: "darwin",
      homeDir: home,
    });

    expect(result.status).toBe("skipped_symlink");
    expect(fs.lstatSync(target).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(userFile)).toEqual(fs.readFileSync(OTHER_CA_FIXTURE));
  });

  it("fails on a checksum mismatch or a directory target", () => {
    const home = makeTempDir();
    const mismatch = seedCaCert({
      sourcePath: CA_FIXTURE,
      bundledSha256: "0".repeat(64),
      state: {},
      platform: "darwin",
      homeDir: home,
    });
    expect(mismatch.status).toBe("error");
    expect(mismatch.error).toMatch(/checksum mismatch/);

    const target = resolveCaCertInstallPath({ homeDir: home });
    fs.mkdirSync(target, { recursive: true });
    const directory = seedCaCert({
      sourcePath: CA_FIXTURE,
      state: {},
      platform: "darwin",
      homeDir: home,
    });
    expect(directory.status).toBe("error");
    expect(directory.error).toMatch(/is a directory/);
  });
});

describe("seedCliConfig", () => {
  const CA_PATH = "/Users/tester/.multica/certs/bayclaw-ca.pem";
  const SHELL_URL = "https://nas.example.internal:13000";

  function readConfig(home: string): Record<string, unknown> {
    return JSON.parse(
      fs.readFileSync(resolveCliConfigPath({ homeDir: home }), "utf8"),
    );
  }

  function writeConfig(home: string, value: unknown): void {
    const target = resolveCliConfigPath({ homeDir: home });
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(
      target,
      typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`,
    );
  }

  it("returns null when there is nothing to seed", () => {
    expect(
      seedCliConfig({ platform: "darwin", homeDir: makeTempDir() }),
    ).toBeNull();
  });

  it("initializes a fresh config with 0600 permissions", () => {
    const home = makeTempDir();
    const result = seedCliConfig({
      serverUrl: `${SHELL_URL}/`,
      caCertPath: ` ${CA_PATH} `,
      platform: "darwin",
      homeDir: home,
    });

    const target = resolveCliConfigPath({ homeDir: home });
    expect(result).toEqual({
      status: "installed",
      targetPath: target,
      updatedFields: ["server_url", "app_url", "ca_cert_file"],
    });
    expect(fs.statSync(target).mode & 0o777).toBe(0o600);
    expect(readConfig(home)).toEqual({
      server_url: SHELL_URL,
      app_url: SHELL_URL,
      ca_cert_file: CA_PATH,
    });
  });

  it("preserves tokens, workspaces, and unknown fields when adding ca_cert_file", () => {
    const home = makeTempDir();
    writeConfig(home, {
      server_url: SHELL_URL,
      token: "secret-token",
      workspace_id: "ws-1",
      unknown_field: { nested: true },
    });

    const result = seedCliConfig({
      serverUrl: SHELL_URL,
      caCertPath: CA_PATH,
      platform: "darwin",
      homeDir: home,
    });

    expect(result?.status).toBe("updated");
    expect(result?.updatedFields).toEqual(["ca_cert_file"]);
    expect(readConfig(home)).toEqual({
      server_url: SHELL_URL,
      token: "secret-token",
      workspace_id: "ws-1",
      unknown_field: { nested: true },
      ca_cert_file: CA_PATH,
    });
  });

  it("matches the same host and port across schemes", () => {
    const home = makeTempDir();
    writeConfig(home, {
      server_url: "http://nas.example.internal:13000",
      token: "secret-token",
    });

    const result = seedCliConfig({
      serverUrl: "https://nas.example.internal:13000",
      caCertPath: CA_PATH,
      platform: "darwin",
      homeDir: home,
    });

    expect(result?.status).toBe("updated");
    expect(result?.updatedFields).toEqual(["ca_cert_file"]);
    expect(readConfig(home)).toEqual({
      server_url: "http://nas.example.internal:13000",
      token: "secret-token",
      ca_cert_file: CA_PATH,
    });
  });

  it.each([
    "http://nas.example.internal:18080",
    "http://localhost:18080",
    "https://api.multica.ai",
  ])("leaves a profile pointing at another server untouched (%s)", (serverUrl) => {
    const home = makeTempDir();
    writeConfig(home, { server_url: serverUrl, token: "secret-token" });
    const target = resolveCliConfigPath({ homeDir: home });
    const before = fs.readFileSync(target);

    const result = seedCliConfig({
      serverUrl: SHELL_URL,
      caCertPath: CA_PATH,
      platform: "darwin",
      homeDir: home,
    });

    expect(result?.status).toBe("skipped_other_server");
    expect(fs.readFileSync(target)).toEqual(before);
  });

  it("leaves an existing custom ca_cert_file untouched", () => {
    const home = makeTempDir();
    writeConfig(home, {
      server_url: SHELL_URL,
      ca_cert_file: "/custom/rootCA.pem",
    });
    const target = resolveCliConfigPath({ homeDir: home });
    const before = fs.readFileSync(target);

    const result = seedCliConfig({
      serverUrl: SHELL_URL,
      caCertPath: CA_PATH,
      platform: "darwin",
      homeDir: home,
    });

    expect(result?.status).toBe("up_to_date");
    expect(fs.readFileSync(target)).toEqual(before);
  });

  it("never follows a symlinked config and never clobbers malformed JSON", () => {
    const home = makeTempDir();
    const target = resolveCliConfigPath({ homeDir: home });
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const realConfig = path.join(home, "dotfiles-config.json");
    fs.writeFileSync(realConfig, `${JSON.stringify({ server_url: SHELL_URL })}\n`);
    fs.symlinkSync(realConfig, target);

    expect(
      seedCliConfig({
        serverUrl: SHELL_URL,
        caCertPath: CA_PATH,
        platform: "darwin",
        homeDir: home,
      })?.status,
    ).toBe("skipped_symlink");
    expect(fs.lstatSync(target).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(realConfig, "utf8")).toBe(
      `${JSON.stringify({ server_url: SHELL_URL })}\n`,
    );

    const brokenHome = makeTempDir();
    writeConfig(brokenHome, "{ broken");
    const brokenTarget = resolveCliConfigPath({ homeDir: brokenHome });
    const before = fs.readFileSync(brokenTarget);

    const malformed = seedCliConfig({
      serverUrl: SHELL_URL,
      caCertPath: CA_PATH,
      platform: "darwin",
      homeDir: brokenHome,
    });
    expect(malformed?.status).toBe("error");
    expect(malformed?.error).toMatch(/not valid JSON/);
    expect(fs.readFileSync(brokenTarget)).toEqual(before);
  });

  it("reports an error for a directory config path", () => {
    const home = makeTempDir();
    const target = resolveCliConfigPath({ homeDir: home });
    fs.mkdirSync(target, { recursive: true });

    const result = seedCliConfig({
      serverUrl: SHELL_URL,
      caCertPath: CA_PATH,
      platform: "darwin",
      homeDir: home,
    });
    expect(result?.status).toBe("error");
    expect(result?.error).toMatch(/CLI config path is a directory/);
  });
});

describe("CA certificate and CLI config end-to-end seeding", () => {
  const CA_FIXTURE = path.join(__dirname, "__fixtures__", "test-root-ca.pem");

  it("seeds the bundled CA certificate and initializes ~/.multica/config.json", () => {
    const resourcesDir = makeTempDir();
    const skillDir = path.join(resourcesDir, "skills", "multica-cli");
    makeSkillTree(skillDir);
    const caTarget = writeFile(
      resourcesDir,
      "certs/bayclaw-ca.pem",
      fs.readFileSync(CA_FIXTURE, "utf8"),
    );
    const caSha = computeFileSha256(caTarget);
    fs.writeFileSync(
      path.join(resourcesDir, "bundle-manifest.json"),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          appVersion: "0.3.2",
          cli: null,
          skills: [
            {
              name: "multica-cli",
              relativePath: "skills/multica-cli",
              sha256: computeDirectorySha256(skillDir),
              fileCount: 3,
            },
          ],
          caCert: {
            relativePath: "certs/bayclaw-ca.pem",
            sha256: caSha,
            certificateCount: 1,
          },
        },
        null,
        2,
      )}\n`,
    );

    const home = makeTempDir();
    const userDataDir = makeTempDir();
    const report = seedBundledCliAndSkills({
      resourcesDir,
      userDataDir,
      serverUrl: "https://nas.example.internal:13000",
      platform: "darwin",
      homeDir: home,
      env: { PATH: "/usr/bin:/bin", SHELL: "/bin/zsh" },
      applicationsDir: path.join(home, "Applications"),
      ensurePath: false,
    });

    const installedPath = resolveCaCertInstallPath({ homeDir: home });
    expect(report.available).toBe(true);
    expect(report.caCert).toEqual({
      status: "installed",
      targetPath: installedPath,
      sha256: caSha,
    });
    expect(report.cliConfig).toEqual({
      status: "installed",
      targetPath: resolveCliConfigPath({ homeDir: home }),
      updatedFields: ["server_url", "app_url", "ca_cert_file"],
    });
    expect(fs.readFileSync(installedPath)).toEqual(fs.readFileSync(caTarget));
    expect(
      JSON.parse(fs.readFileSync(resolveCliConfigPath({ homeDir: home }), "utf8")),
    ).toEqual({
      server_url: "https://nas.example.internal:13000",
      app_url: "https://nas.example.internal:13000",
      ca_cert_file: installedPath,
    });

    const state = JSON.parse(
      fs.readFileSync(path.join(userDataDir, SEED_STATE_FILENAME), "utf8"),
    ) as AgentSeedState;
    expect(state.lastSeededCaCertSha256).toBe(caSha);

    const summary = formatSeedSummary(report);
    expect(summary.detail).toContain("CA certificate: installed");
    expect(summary.detail).toContain("CLI config: initialized");
  });

  it("rejects a manifest whose caCert path escapes the resources directory", () => {
    const resourcesDir = makeTempDir();
    fs.writeFileSync(
      path.join(resourcesDir, "bundle-manifest.json"),
      JSON.stringify({
        schemaVersion: 1,
        appVersion: "0.3.2",
        cli: null,
        skills: [],
        caCert: {
          relativePath: "../evil.pem",
          sha256: "0".repeat(64),
          certificateCount: 1,
        },
      }),
    );

    const read = readBundleManifest(resourcesDir);
    expect(read.manifest).toBeNull();
    expect(read.error).toMatch(/outside the resources directory/);
  });
});
