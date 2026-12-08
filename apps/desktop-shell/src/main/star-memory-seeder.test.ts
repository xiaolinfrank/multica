// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StarMemoryAgentId } from "../shared/types";
import { loadSeedState, saveSeedState } from "./agent-seeder";
import {
  STAR_MEMORY_AGENT_IDS,
  STAR_MEMORY_BACKUP_SUFFIX,
  STAR_MEMORY_SHELL_END,
  STAR_MEMORY_SHELL_START,
  STAR_MEMORY_TOML_END,
  STAR_MEMORY_TOML_START,
  ensureStarMemoryInOpenClawConfig,
  formatStarMemoryPrompt,
  inspectStarMemoryAgents,
  inspectStarMemoryInOpenClawConfig,
  installStarMemoryForAgents,
  refreshInstalledStarMemoryTargets,
  renderStarMemoryShell,
  resolveStarMemoryRoot,
  shouldPromptStarMemorySeeding,
  uninstallStarMemoryForAgents,
  type StarMemorySeederOptions,
} from "./star-memory-seeder";

let sandbox: string;
let home: string;
let options: StarMemorySeederOptions;

function put(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function read(file: string): string {
  return fs.readFileSync(file, "utf8");
}

function status(id: StarMemoryAgentId) {
  return inspectStarMemoryAgents(options).find((agent) => agent.id === id);
}

function assertProtected(id: StarMemoryAgentId, files: Record<string, string>): void {
  installStarMemoryForAgents([id], options);
  refreshInstalledStarMemoryTargets({ ...options, hostname: "new-machine" });
  uninstallStarMemoryForAgents([id], options);
  for (const [file, original] of Object.entries(files)) {
    expect(read(file)).toBe(original);
    expect(fs.existsSync(file + STAR_MEMORY_BACKUP_SUFFIX)).toBe(false);
  }
}

beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "bayclaw-star-memory-"));
  home = path.join(sandbox, "home");
  fs.mkdirSync(home);
  const cliBinary = path.join(sandbox, "bin", "multica");
  put(cliBinary, "#!/bin/sh\nexit 0\n");
  fs.chmodSync(cliBinary, 0o700);
  options = { homeDir: home, env: {}, starDataDir: path.join(sandbox, "star"), cliBinary, starEnabled: true, hostname: "test-machine" };
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const agentFiles = [
  { id: "claude-code", config: ".claude.json", instructions: ".claude/CLAUDE.md" },
  { id: "codex", config: ".codex/config.toml", instructions: ".codex/AGENTS.md" },
  { id: "opencode", config: ".config/opencode/opencode.json", instructions: ".config/opencode/AGENTS.md" },
  { id: "antigravity", config: ".gemini/config/mcp_config.json", instructions: ".gemini/config/GEMINI.md" },
  { id: "gemini-cli", config: ".gemini/settings.json", instructions: ".gemini/GEMINI.md" },
  { id: "cursor", config: ".cursor/mcp.json", instructions: null },
  { id: "pi", config: ".pi/agent/mcp.json", instructions: ".pi/agent/AGENTS.md" },
] as const;

it("exports the complete whitelist and returns an empty list for an empty home", () => {
  expect(STAR_MEMORY_AGENT_IDS).toEqual(agentFiles.map(({ id }) => id));
  expect(inspectStarMemoryAgents(options)).toEqual([]);
  expect(resolveStarMemoryRoot(options.starDataDir)).toBe(path.join(options.starDataDir, "shared-memory"));
});

it.each(agentFiles)("installs, refreshes, and uninstalls $id with one original backup", ({ id, config, instructions }) => {
  const file = path.join(home, config);
  const shellFile = instructions && path.join(home, instructions);
  const existingServer = { docs: { command: "docs-mcp" } };
  const originalToml = 'model = "o3"\r\n\r\n[mcp_servers.docs]\r\ncommand = "docs-mcp"\r\n\r\n';
  const originalJson = id === "opencode"
    ? { hint: "keep", mcp: { servers: existingServer, other: { command: ["other-mcp"] } } }
    : { hint: "keep", mcpServers: existingServer };
  const original = id === "codex" ? originalToml : JSON.stringify(originalJson);
  put(file, original);
  const originalShell = "# User rules\r\n\r\nKeep these.\r\n\r\n";
  if (shellFile) put(shellFile, originalShell);
  expect(status(id)).toMatchObject({ state: "not_installed", mcpConfigPath: file, shellFilePath: shellFile });
  expect(fs.existsSync(file + STAR_MEMORY_BACKUP_SUFFIX)).toBe(false);

  const installed = installStarMemoryForAgents([id], options).find((agent) => agent.id === id);
  expect(installed).toMatchObject({ state: "installed", mcpConfigured: true, shellConfigured: !!shellFile, needsAgentRestart: true });
  expect(status(id)).toMatchObject({ state: "installed", mcpConfigured: true, shellConfigured: !!shellFile, needsAgentRestart: false });
  if (shellFile) expect(read(shellFile)).toContain(originalShell);
  const args = ["memory", "mcp", "--root", resolveStarMemoryRoot(options.starDataDir), "--source", id];
  if (id === "codex") {
    expect(read(file)).toContain(`${originalToml}${STAR_MEMORY_TOML_START}\r\n[mcp_servers.star-memory]`);
    expect(read(file)).toContain(`command = ${JSON.stringify(options.cliBinary)}`);
    expect(read(file)).toContain(`args = [${args.map((arg) => JSON.stringify(arg)).join(", ")}]`);
  } else {
    const parsed = JSON.parse(read(file));
    const servers = id === "opencode" ? parsed.mcp.servers : parsed.mcpServers;
    const stdio = { command: options.cliBinary, args };
    const expected = id === "opencode" ? { type: "local", command: [options.cliBinary, ...args] }
      : id === "claude-code" ? { type: "stdio", env: {}, ...stdio } : stdio;
    expect(servers).toEqual({ ...existingServer, "star-memory": expected });
  }

  const first = read(file);
  const inode = fs.statSync(file).ino;
  expect(installStarMemoryForAgents([id], options).find((agent) => agent.id === id)?.state).toBe("installed");
  expect(read(file)).toBe(first);
  expect(fs.statSync(file).ino).toBe(inode);

  const upgradedCli = id === "codex" ? String.raw`C:\Program Files\BayClaw\multica.exe` : path.join(sandbox, "upgrade", "multica");
  const upgrade = {
    ...options,
    cliBinary: upgradedCli,
    starDataDir: id === "codex" ? String.raw`C:\Users\example\Star Data` : path.join(sandbox, "upgraded-star"),
    hostname: "new-machine",
  };
  expect(refreshInstalledStarMemoryTargets(upgrade).find((agent) => agent.id === id)?.state).toBe("installed");
  expect(read(file)).toContain(JSON.stringify(upgradedCli));
  expect(read(file)).toContain(JSON.stringify(resolveStarMemoryRoot(upgrade.starDataDir)));
  expect(read(file + STAR_MEMORY_BACKUP_SUFFIX)).toBe(original);
  if (shellFile) {
    expect(read(shellFile)).toContain("`new-machine`");
    expect(read(shellFile + STAR_MEMORY_BACKUP_SUFFIX)).toBe(originalShell);
    fs.appendFileSync(shellFile, "\r\n# User addition\r\n\r\n");
  }

  const uninstalled = uninstallStarMemoryForAgents([id], { ...upgrade, cliBinary: null }).find((agent) => agent.id === id);
  expect(uninstalled).toMatchObject({ state: "not_installed", mcpConfigured: false, shellConfigured: false });
  if (id === "codex") expect(read(file)).toBe(originalToml);
  else expect(JSON.parse(read(file))).toEqual(originalJson);
  if (shellFile) expect(read(shellFile)).toBe(`${originalShell}\r\n# User addition\r\n\r\n`);
});

it.each([
  ["claude-code", "CLAUDE_CONFIG_DIR", ".claude.json", "CLAUDE.md"],
  ["codex", "CODEX_HOME", "config.toml", "AGENTS.md"],
  ["opencode", "OPENCODE_CONFIG_DIR", "opencode.json", "AGENTS.md"],
  ["pi", "PI_CODING_AGENT_DIR", "mcp.json", "AGENTS.md"],
] as const)("honors the absolute existing override for %s", (id, variable, config, instructions) => {
  const explicit = path.join(sandbox, "custom", id);
  fs.mkdirSync(explicit, { recursive: true });
  options.env = { [variable]: explicit };
  expect(status(id)).toMatchObject({
    state: "not_installed",
    mcpConfigPath: path.join(id === "claude-code" ? home : explicit, config),
    shellFilePath: path.join(explicit, instructions),
  });
});

it("detects alternative roots and ignores non-existent and relative overrides", () => {
  options.env = { OPENCODE_CONFIG_DIR: path.join(sandbox, "missing"), PI_CODING_AGENT_DIR: "bin" };
  for (const dir of [".opencode", ".gemini/antigravity-cli", ".gemini/skills", ".pi"]) {
    fs.mkdirSync(path.join(home, dir), { recursive: true });
  }
  expect(inspectStarMemoryAgents(options).map(({ id }) => id)).toEqual(["opencode", "antigravity", "gemini-cli", "pi"]);
  expect(status("opencode")?.mcpConfigPath).toBe(path.join(home, ".config/opencode/opencode.json"));
  expect(status("pi")?.mcpConfigPath).toBe(path.join(home, ".pi/agent/mcp.json"));
});

it.each([
  { server: "local-ensoul", entry: { command: "custom" } },
  { server: "custom-command", entry: { command: "sill-ensoul" } },
  { server: "custom-args", entry: { command: "uvx", args: ["ensoul-mcp"] } },
  { server: "custom-url", entry: { url: "https://example.test/sill-ensoul" } },
  { server: "custom-server-url", entry: { serverUrl: "https://example.test/ensoul-mcp" } },
  { server: "star-memory", entry: { command: "node", args: ["memory", "mcp"] } },
])("protects both files for an existing $server MCP server", ({ server, entry }) => {
  const config = path.join(home, ".claude.json");
  const shell = path.join(home, ".claude/CLAUDE.md");
  const original = JSON.stringify({ mcpServers: { [server]: entry } });
  put(config, original);
  put(shell, "# Notes\n");
  expect(status("claude-code")).toMatchObject({ state: "skipped_existing_memory", existingMemoryMcpNames: [server] });
  assertProtected("claude-code", { [config]: original, [shell]: "# Notes\n" });
});

it.each(["legacy", "nested"])("checks the %s OpenCode MCP map", (map) => {
  const config = path.join(home, ".config/opencode/opencode.json");
  const conflict = { existing: { type: "local", command: ["uvx", "ensoul-mcp"] } };
  const original = JSON.stringify({ mcp: map === "legacy" ? { servers: {}, ...conflict } : { servers: conflict } });
  put(config, original);
  expect(status("opencode")).toMatchObject({ state: "skipped_existing_memory", existingMemoryMcpNames: ["existing"] });
  assertProtected("opencode", { [config]: original });
});

it.each([
  "<!-- SILL-ENSOUL-SHELL-START -->",
  "<!-- SILL-ENSOUL-MACHINE -->",
  "sill-ensoul",
  "wiki_write_concept",
  'agent_index("alter-ego")',
])("protects a legacy shell with %s between managed markers and an empty MCP file", (legacy) => {
  const config = path.join(home, ".claude.json");
  const shell = path.join(home, ".claude/CLAUDE.md");
  const original = `${STAR_MEMORY_SHELL_START}\n${legacy}\n${STAR_MEMORY_SHELL_END}\n`;
  put(config, "");
  put(shell, original);
  expect(status("claude-code")).toMatchObject({ state: "skipped_existing_memory", shellConfigured: true, existingMemoryShellDetected: true });
  assertProtected("claude-code", { [config]: "", [shell]: original });
});

it("preserves whitespace-only instructions through install and uninstall", () => {
  const shell = path.join(home, ".claude/CLAUDE.md");
  const whitespace = " \t\r\n\r\n";
  put(shell, whitespace);
  installStarMemoryForAgents(["claude-code"], options);
  expect(read(shell)).toBe(`${whitespace}${renderStarMemoryShell(options.hostname).replaceAll("\n", "\r\n")}\r\n`);
  uninstallStarMemoryForAgents(["claude-code"], options);
  expect(read(shell)).toBe(whitespace);
});

it.each([
  ['[mcp_servers.star-memory]\ncommand = "node"\nargs = ["memory", "mcp"]', "star-memory"],
  ['["mcp_servers" . "my-memory"]\nargs = [\n  "uvx", # comment\n  "ensoul-mcp",\n]', "my-memory"],
  ['[mcp_servers.sill-ensoul]\ncommand = "legacy"', "sill-ensoul"],
])("protects foreign Codex MCP declarations inside altered markers (%s)", (declaration, name) => {
  const config = path.join(home, ".codex/config.toml");
  const shell = path.join(home, ".codex/AGENTS.md");
  const original = `${STAR_MEMORY_TOML_START}\n${declaration}\n${STAR_MEMORY_TOML_END}\n`;
  const instructions = `${renderStarMemoryShell(options.hostname)}\n`;
  put(config, original);
  put(shell, instructions);
  expect(status("codex")).toMatchObject({ state: "skipped_existing_memory", existingMemoryMcpNames: [name] });
  assertProtected("codex", { [config]: original, [shell]: instructions });
});

it("never deletes unrelated Codex server sections sandwiched inside otherwise valid markers", () => {
  const config = path.join(home, ".codex/config.toml");
  const shell = path.join(home, ".codex/AGENTS.md");
  const original = `${STAR_MEMORY_TOML_START}\n[mcp_servers.star-memory]\ncommand = "multica"\nargs = ["memory", "mcp"]\n[mcp_servers.docs]\ncommand = "docs"\n${STAR_MEMORY_TOML_END}\n`;
  put(config, original);
  put(shell, "# Notes\n");
  expect(status("codex")?.state).toBe("error");
  assertProtected("codex", { [config]: original, [shell]: "# Notes\n" });
});

it("checks Codex fields outside the marker block and preserves multiline unrelated strings", () => {
  const config = path.join(home, ".codex/config.toml");
  const original = '[profiles.demo]\ninstructions = """\n[mcp_servers.sill-ensoul]\n"""\n';
  put(config, original);
  expect(status("codex")?.state).toBe("not_installed");
  const conflict = '[mcp_servers.other]\n"serverUrl" = "https://example.test/ensoul-mcp"\n';
  fs.appendFileSync(config, conflict);
  expect(status("codex")).toMatchObject({ state: "skipped_existing_memory", existingMemoryMcpNames: ["other"] });
  assertProtected("codex", { [config]: original + conflict });
});

it.skipIf(process.platform === "win32")("protects symlinked config, instructions, and distant override ancestors", () => {
  const external = path.join(sandbox, "external");
  const linkedFile = path.join(external, "config.json");
  const linkedShell = path.join(external, "instructions.md");
  const piConfig = path.join(external, "nested/agents/pi/mcp.json");
  put(linkedFile, "{}\n");
  put(linkedShell, "# Details\n");
  put(piConfig, "{}\n");
  fs.mkdirSync(path.join(home, ".cursor"));
  fs.mkdirSync(path.join(home, ".codex"));
  fs.symlinkSync(linkedFile, path.join(home, ".cursor/mcp.json"));
  fs.symlinkSync(linkedShell, path.join(home, ".codex/AGENTS.md"));
  const link = path.join(sandbox, "linked");
  fs.symlinkSync(external, link);
  options.env = { PI_CODING_AGENT_DIR: path.join(link, "nested/agents/pi") };
  for (const [id, file, original] of [
    ["codex", linkedShell, "# Details\n"], ["cursor", linkedFile, "{}\n"], ["pi", piConfig, "{}\n"],
  ] as const) {
    expect(status(id)).toMatchObject({ state: "skipped_symlink", symlinkSkipped: true });
    assertProtected(id, { [file]: original });
  }
  expect(status("codex")).toMatchObject({ state: "skipped_symlink", symlinkSkipped: true });
  expect(fs.existsSync(path.join(home, ".codex/config.toml"))).toBe(false);
  expect(fs.existsSync(path.join(external, "nested/agents/pi/AGENTS.md"))).toBe(false);

  // An unrelated symlinked skills folder must not falsely mark clean Gemini CLI as skipped_symlink.
  const skillsTarget = path.join(external, "skills-store");
  fs.mkdirSync(skillsTarget, { recursive: true });
  fs.mkdirSync(path.join(home, ".gemini"), { recursive: true });
  fs.symlinkSync(skillsTarget, path.join(home, ".gemini/skills"));
  expect(status("gemini-cli")).toMatchObject({ state: "not_installed", symlinkSkipped: false });
});

it("reports discovery and inspection permission errors per target", () => {
  const codex = path.join(home, ".codex");
  const claude = path.join(home, ".claude.json");
  put(claude, "{}");
  put(path.join(codex, "config.toml"), "");
  fs.mkdirSync(path.join(home, ".cursor"));
  const lstatSync = fs.lstatSync;
  const blocked = new Set([codex, claude]);
  vi.spyOn(fs, "lstatSync").mockImplementation((file) => {
    if (blocked.has(String(file))) throw Object.assign(new Error("access denied"), { code: "EACCES" });
    return lstatSync(file);
  });
  expect(installStarMemoryForAgents(["claude-code", "codex", "cursor"], options)).toMatchObject([
    { id: "claude-code", state: "error", detail: expect.stringContaining("EACCES") },
    { id: "codex", state: "error", detail: expect.stringContaining("EACCES") },
    { id: "cursor", state: "installed" },
  ]);
  blocked.clear();
  blocked.add(path.join(codex, "config.toml"));
  expect(status("codex")).toMatchObject({ state: "error", detail: expect.stringContaining("EACCES") });
});

it("contains malformed config and failed writes and continues with the next agent", () => {
  const claude = path.join(home, ".claude.json");
  const codex = path.join(home, ".codex/config.toml");
  put(claude, "{ malformed");
  put(codex, 'model = "o3"\n');
  fs.mkdirSync(path.join(home, ".cursor"));
  const renameSync = fs.renameSync;
  vi.spyOn(fs, "renameSync").mockImplementation((oldPath, newPath) => {
    if (newPath === codex) throw Object.assign(new Error("write failed"), { code: "EACCES" });
    renameSync(oldPath, newPath);
  });
  expect(installStarMemoryForAgents(["claude-code", "codex", "cursor"], options)).toMatchObject([
    { id: "claude-code", state: "error" }, { id: "codex", state: "error" }, { id: "cursor", state: "installed" },
  ]);
  expect(read(claude)).toBe("{ malformed");
  expect(read(codex)).toBe('model = "o3"\n');
  expect(fs.existsSync(path.join(home, ".codex/AGENTS.md"))).toBe(false);
  expect(fs.readdirSync(path.dirname(codex)).sort()).toEqual(["config.toml", `config.toml${STAR_MEMORY_BACKUP_SUFFIX}`]);
});

it.skipIf(process.platform === "win32")("preserves existing modes and applies new defaults despite umask", () => {
  const config = path.join(home, ".claude.json");
  const shell = path.join(home, ".claude/CLAUDE.md");
  put(config, "{}");
  fs.chmodSync(config, 0o640);
  const old = process.umask(0o077);
  try {
    expect(installStarMemoryForAgents(["claude-code"], options)[0].state).toBe("installed");
    expect(fs.statSync(config).mode & 0o777).toBe(0o640);
    expect(fs.statSync(config + STAR_MEMORY_BACKUP_SUFFIX).mode & 0o777).toBe(0o640);
    expect(fs.statSync(shell).mode & 0o777).toBe(0o644);
  } finally {
    process.umask(old);
  }
});

it("refreshes only installed agents and lets an explicit install complete a partial agent", () => {
  const shell = path.join(home, ".codex/AGENTS.md");
  put(shell, `${renderStarMemoryShell("old-machine")}\n`);
  fs.mkdirSync(path.join(home, ".cursor"));
  expect(refreshInstalledStarMemoryTargets(options)).toMatchObject([
    { id: "codex", state: "partial", mcpConfigured: false, shellConfigured: true },
    { id: "cursor", state: "not_installed" },
  ]);
  expect(read(shell)).toContain("old-machine");
  expect(fs.existsSync(path.join(home, ".codex/config.toml"))).toBe(false);
  expect(fs.existsSync(path.join(home, ".cursor/mcp.json"))).toBe(false);
  expect(installStarMemoryForAgents(["codex"], options)[0].state).toBe("installed");
});

describe("OpenClaw", () => {
  const configPath = () => path.join(options.starDataDir, "openclaw/openclaw.json");
  const shellPath = () => path.join(options.starDataDir, "openclaw/workspace/AGENTS.md");

  it("creates the exact clean config on fresh startup and leaves the optional workspace absent", () => {
    expect(fs.existsSync(configPath())).toBe(false);
    expect(inspectStarMemoryInOpenClawConfig(options)).toMatchObject({ enabled: true, state: "not_configured" });
    expect(ensureStarMemoryInOpenClawConfig(options)).toMatchObject({ state: "configured", changed: true, shellChanged: false });
    expect(JSON.parse(read(configPath()))).toEqual({ mcp: { servers: { "star-memory": {
      enabled: true, transport: "stdio", command: options.cliBinary,
      args: ["memory", "mcp", "--root", resolveStarMemoryRoot(options.starDataDir), "--source", "star"],
    } } } });
    expect(fs.existsSync(shellPath())).toBe(false);
  });

  it("adds the MCP entry and optional workspace instructions idempotently", () => {
    const original = '{"models":{"default":"keep"},"mcp":{"servers":{"other":{"enabled":true}}}}\n';
    put(configPath(), original);
    put(shellPath(), "# Workspace rules\n");
    expect(ensureStarMemoryInOpenClawConfig(options)).toMatchObject({ state: "configured", changed: true, shellChanged: true });
    expect(JSON.parse(read(configPath()))).toMatchObject(JSON.parse(original));
    expect(read(configPath() + STAR_MEMORY_BACKUP_SUFFIX)).toBe(original);
    expect(read(shellPath())).toContain(STAR_MEMORY_SHELL_START);
    expect(ensureStarMemoryInOpenClawConfig(options)).toMatchObject({ state: "configured", changed: false, shellChanged: false });
    expect(ensureStarMemoryInOpenClawConfig({ ...options, hostname: "new-machine" })).toMatchObject({ changed: false, shellChanged: true });
  });

  it.each(["server", "shell", "custom-server"])("preserves both files for an existing %s conflict", (conflict) => {
    const original = conflict === "server" ? '{"mcp":{"servers":{"sill-ensoul":{}}}}'
      : conflict === "custom-server" ? '{"mcp":{"servers":{"star-memory":{"command":"user-mcp"}}}}' : "{}";
    const originalShell = conflict === "shell" ? `${STAR_MEMORY_SHELL_START}\nsill-ensoul\n${STAR_MEMORY_SHELL_END}\n` : "# Rules\n";
    put(configPath(), original);
    put(shellPath(), originalShell);
    expect(inspectStarMemoryInOpenClawConfig(options).state).toBe("skipped_existing_memory");
    expect(ensureStarMemoryInOpenClawConfig(options)).toMatchObject({ state: "skipped_existing_memory", changed: false, shellChanged: false });
    expect(read(configPath())).toBe(original);
    expect(read(shellPath())).toBe(originalShell);
  });

  it("returns an unavailable or error status without modifying Star", () => {
    expect(ensureStarMemoryInOpenClawConfig({ ...options, starEnabled: false })).toMatchObject({ enabled: false, state: "unavailable", changed: false });
    expect(ensureStarMemoryInOpenClawConfig({ ...options, cliBinary: null })).toMatchObject({ enabled: true, state: "unavailable", changed: false });
    expect(fs.existsSync(configPath())).toBe(false);
    put(configPath(), "malformed");
    expect(ensureStarMemoryInOpenClawConfig(options)).toMatchObject({ state: "error", changed: false, shellChanged: false });
    expect(read(configPath())).toBe("malformed");
  });
});

it("renders the marked shell and prompt copy", () => {
  const shell = renderStarMemoryShell("test-machine");
  expect(shell.startsWith(STAR_MEMORY_SHELL_START)).toBe(true);
  expect(shell.endsWith(STAR_MEMORY_SHELL_END)).toBe(true);
  for (const text of ["BAYCLAW-STAR-MEMORY-MACHINE", "test-machine", 'profile_id: "self"', "memory_open_profile", "memory_search", "memory_read", "memory_write", "memory_append_log", "memory_delete_profile", "projects/<name>", "expertise/<topic>", "playbook.md", "passwords"]) {
    expect(shell).toContain(text);
  }
  expect(Buffer.byteLength(shell)).toBeGreaterThan(1500);
  expect(Buffer.byteLength(shell)).toBeLessThan(2100);
  expect(formatStarMemoryPrompt({ appName: "BayClaw", eligibleAgents: [{ label: "Codex" }, { label: "OpenCode" }] })).toMatchObject({
    title: expect.stringContaining("BayClaw"), message: expect.stringContaining("Codex、OpenCode"),
    detail: expect.stringContaining("star-memory"), buttons: ["开启共享记忆接入", "暂不接入"], defaultId: 0, cancelId: 1,
  });
});

it("prompts once for clean targets and persists the answer and timestamp through load and save", () => {
  put(path.join(home, ".claude/CLAUDE.md"), "sill-ensoul");
  const input = { starEnabled: true, cliBinary: options.cliBinary, agents: inspectStarMemoryAgents(options), seedState: {} };
  expect(shouldPromptStarMemorySeeding(input)).toBe(false);
  fs.mkdirSync(path.join(home, ".cursor"));
  input.agents = inspectStarMemoryAgents(options);
  expect(shouldPromptStarMemorySeeding(input)).toBe(true);
  expect(shouldPromptStarMemorySeeding({ ...input, star: { state: "configured" } })).toBe(true);
  expect(shouldPromptStarMemorySeeding({ ...input, star: { state: "skipped_existing_memory" } })).toBe(false);
  expect(shouldPromptStarMemorySeeding({ ...input, starEnabled: false })).toBe(false);
  expect(shouldPromptStarMemorySeeding({ ...input, cliBinary: null })).toBe(false);
  expect(shouldPromptStarMemorySeeding({ ...input, env: { BAYCLAW_NO_STAR_MEMORY_PROMPT: "1" } })).toBe(false);
  const userData = path.join(sandbox, "user-data");
  const answered = { starMemoryPrompted: true, starMemoryPromptedAt: "2026-12-08T12:00:00.000Z" };
  saveSeedState(userData, answered);
  saveSeedState(userData, { ...loadSeedState(userData), lastAppVersion: "1.2.3" });
  const seedState = loadSeedState(userData);
  expect(seedState).toMatchObject({ ...answered, lastAppVersion: "1.2.3" });
  expect(shouldPromptStarMemorySeeding({ ...input, seedState })).toBe(false);
});
