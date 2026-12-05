// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import type { LocalAgentRegistryFile } from "../shared/types";
import {
  buildExplicitAgentArgv,
  discoverLocalAgents,
  resolveLocalAgentRegistryPath,
  writeLocalAgentRegistry,
  type LocalAgentRegistryIo,
} from "./agent-registry";

function isFileAmong(paths: string[]) {
  const set = new Set(paths);
  return (target: string): boolean => set.has(target);
}

describe("discoverLocalAgents", () => {
  it("detects macOS agents from explicit locations", () => {
    const homeDir = "/Users/example";
    const registry = discoverLocalAgents({
      platform: "darwin",
      homeDir,
      env: { PATH: "/usr/bin" },
      isFile: isFileAmong([
        `${homeDir}/.opencode/bin/opencode`,
        "/usr/local/bin/codex",
        `${homeDir}/.local/bin/claude`,
      ]),
      now: () => new Date("2026-12-05T00:00:00.000Z"),
      hcBinary: null,
      herdrAppAvailable: false,
    });

    expect(registry.schemaVersion).toBe(1);
    expect(registry.updatedAt).toBe("2026-12-05T00:00:00.000Z");
    expect(registry.platform).toBe("darwin");
    expect(registry.hcBinary).toBeNull();
    expect(registry.herdrAppAvailable).toBe(false);
    expect(registry.agents.map((agent) => agent.id)).toEqual([
      "opencode",
      "codex",
      "claude-code",
      "gemini-cli",
      "kimi-cli",
      "pi",
    ]);

    const [opencode, codex, claude, gemini, kimi, pi] = registry.agents;
    expect(opencode).toMatchObject({
      id: "opencode",
      label: "OpenCode",
      available: true,
      binaryPath: `${homeDir}/.opencode/bin/opencode`,
      capabilities: ["code", "research", "docs", "scripts"],
      nonInteractiveArgs: ["run", "--auto", "--title", "{{title}}", "{{prompt}}"],
    });
    expect(codex).toMatchObject({
      id: "codex",
      available: true,
      binaryPath: "/usr/local/bin/codex",
      stripProxyEnv: true,
      capabilities: ["code", "image_gen", "computer_use"],
      nonInteractiveArgs: [
        "exec",
        "--approve-for-me",
        "--skip-git-repo-check",
        "-C",
        "{{cwd}}",
        "{{prompt}}",
      ],
    });
    expect(claude).toMatchObject({
      id: "claude-code",
      available: true,
      binaryPath: `${homeDir}/.local/bin/claude`,
      nonInteractiveArgs: ["-p", "{{prompt}}"],
    });
    expect(gemini.available).toBe(false);
    expect(kimi.available).toBe(false);
    expect(pi.available).toBe(false);
    expect(gemini.hint).toMatch(/Install/);
    expect(pi.binaryPath).toBeNull();
  });

  it("detects Windows agents from seeded and npm locations", () => {
    const homeDir = "/Users/example";
    const localAppDataDir = "/Users/example/AppData/Local";
    const appDataDir = "/Users/example/AppData/Roaming";
    const registry = discoverLocalAgents({
      platform: "win32",
      homeDir,
      appDataDir,
      localAppDataDir,
      env: {},
      isFile: isFileAmong([
        `${homeDir}/.opencode/bin/opencode.exe`,
        `${localAppDataDir}/Programs/codex/codex.exe`,
        `${appDataDir}/npm/claude.cmd`,
      ]),
      hcBinary: null,
      herdrAppAvailable: false,
    });

    expect(registry.platform).toBe("win32");
    expect(registry.agents[0]).toMatchObject({
      available: true,
      binaryPath: `${homeDir}/.opencode/bin/opencode.exe`,
    });
    expect(registry.agents[1]).toMatchObject({
      available: true,
      binaryPath: `${localAppDataDir}/Programs/codex/codex.exe`,
    });
    expect(registry.agents[2]).toMatchObject({
      available: true,
      binaryPath: `${appDataDir}/npm/claude.cmd`,
    });
  });

  it("resolves agents from PATH", () => {
    const registry = discoverLocalAgents({
      platform: "darwin",
      homeDir: "/Users/example",
      env: { PATH: "/tmp/tools:/usr/bin" },
      isFile: isFileAmong(["/tmp/tools/opencode", "/tmp/tools/gemini"]),
      hcBinary: null,
      herdrAppAvailable: false,
    });
    expect(registry.agents.find((agent) => agent.id === "opencode")?.binaryPath).toBe(
      "/tmp/tools/opencode",
    );
    expect(registry.agents.find((agent) => agent.id === "gemini-cli")?.available).toBe(true);
  });

  it("records provided versions and defaults hc/herdr detection", () => {
    const registry = discoverLocalAgents({
      platform: "darwin",
      homeDir: "/Users/example",
      env: { PATH: "" },
      isFile: isFileAmong([
        "/Users/example/.local/bin/hc",
        "/Applications/Herdr.app/Contents/MacOS/Herdr",
      ]),
      versions: { opencode: "1.2.3" },
    });
    expect(registry.hcBinary).toBe("/Users/example/.local/bin/hc");
    expect(registry.herdrAppAvailable).toBe(true);
    expect(registry.agents.find((agent) => agent.id === "opencode")?.version).toBe("1.2.3");
  });
});

describe("writeLocalAgentRegistry", () => {
  const registry: LocalAgentRegistryFile = {
    schemaVersion: 1,
    updatedAt: "2026-12-05T00:00:00.000Z",
    platform: "darwin",
    hcBinary: null,
    herdrAppAvailable: false,
    agents: [],
  };

  it("writes atomically with 0600 permissions", async () => {
    const writeFile = vi.fn(async () => undefined);
    const rename = vi.fn(async () => undefined);
    const mkdir = vi.fn(async () => undefined);
    const io: Partial<LocalAgentRegistryIo> = {
      writeFile,
      rename,
      mkdir,
      unlink: vi.fn(async () => undefined),
    };

    const path = await writeLocalAgentRegistry(
      "/Users/example/.bayclaw/local-agents.json",
      registry,
      io,
    );
    expect(path).toBe("/Users/example/.bayclaw/local-agents.json");
    expect(mkdir).toHaveBeenCalledWith("/Users/example/.bayclaw", {
      recursive: true,
      mode: 0o700,
    });
    const [tempPath, data, options] = writeFile.mock.calls[0] as unknown as [
      string,
      string,
      { mode?: number },
    ];
    expect(tempPath).toMatch(/local-agents\.json\.\d+\.\d+\.tmp$/);
    expect(options.mode).toBe(0o600);
    expect(JSON.parse(data)).toEqual(registry);
    expect(rename).toHaveBeenCalledWith(tempPath, "/Users/example/.bayclaw/local-agents.json");
  });

  it("falls back to unlink+rename when the destination exists", async () => {
    const rename = vi
      .fn()
      .mockRejectedValueOnce(new Error("EEXIST"))
      .mockResolvedValueOnce(undefined);
    const unlink = vi.fn(async () => undefined);
    await writeLocalAgentRegistry("/tmp/local-agents.json", registry, {
      mkdir: vi.fn(async () => undefined),
      writeFile: vi.fn(async () => undefined),
      rename,
      unlink,
    });
    expect(unlink).toHaveBeenCalledWith("/tmp/local-agents.json");
    expect(rename).toHaveBeenCalledTimes(2);
  });
});

describe("buildExplicitAgentArgv", () => {
  it("expands placeholders into individual argv elements", () => {
    const argv = buildExplicitAgentArgv(
      {
        nonInteractiveArgs: [
          "exec",
          "--skip-git-repo-check",
          "-C",
          "{{cwd}}",
          "{{title}}",
          "{{prompt}}",
        ],
      },
      {
        title: "Fix failing tests",
        cwd: "/Users/example/project",
        prompt: 'quote " and $HOME and ; rm -rf /',
      },
    );
    expect(argv).toEqual([
      "exec",
      "--skip-git-repo-check",
      "-C",
      "/Users/example/project",
      "Fix failing tests",
      'quote " and $HOME and ; rm -rf /',
    ]);
    expect(argv).toHaveLength(6);
  });

  it("defaults the title and leaves unknown placeholders untouched", () => {
    expect(
      buildExplicitAgentArgv(
        { nonInteractiveArgs: ["--title", "{{title}}", "{{unknown}}", "{{prompt}}"] },
        { prompt: "hello" },
      ),
    ).toEqual(["--title", "Untitled", "{{unknown}}", "hello"]);
  });

  it("requires a string prompt", () => {
    expect(() =>
      buildExplicitAgentArgv(
        { nonInteractiveArgs: ["{{prompt}}"] },
        { prompt: undefined as unknown as string },
      ),
    ).toThrow(/prompt/);
  });
});

describe("resolveLocalAgentRegistryPath", () => {
  it("targets ~/.bayclaw/local-agents.json", () => {
    expect(resolveLocalAgentRegistryPath({ homeDir: "/Users/example" })).toBe(
      "/Users/example/.bayclaw/local-agents.json",
    );
  });
});
