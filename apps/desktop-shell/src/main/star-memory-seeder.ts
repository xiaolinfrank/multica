import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { StarMemoryAgentId, StarMemoryAgentStatus, StarMemoryStarStatus } from "../shared/types";
import type { AgentSeedState } from "./agent-seeder";

export const STAR_MEMORY_SERVER_NAME = "star-memory";
export const STAR_MEMORY_SHELL_START = "<!-- BAYCLAW-STAR-MEMORY-START -->";
export const STAR_MEMORY_SHELL_END = "<!-- BAYCLAW-STAR-MEMORY-END -->";
export const STAR_MEMORY_TOML_START = "# BAYCLAW-STAR-MEMORY-START";
export const STAR_MEMORY_TOML_END = "# BAYCLAW-STAR-MEMORY-END";
export const STAR_MEMORY_BACKUP_SUFFIX = ".bayclaw-star-memory.bak";

export interface StarMemorySeederOptions {
  starDataDir: string;
  cliBinary?: string | null;
  starEnabled: boolean;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  hostname?: string;
}

export interface EnsureStarMemoryOpenClawResult extends StarMemoryStarStatus {
  changed: boolean;
  shellChanged: boolean;
}

interface AgentConfig {
  label: string;
  root: string;
  mcp: string;
  shell?: string;
  envRoot?: string;
  detect?: string[];
  homeMcp?: boolean;
}

const AGENTS: Record<StarMemoryAgentId, AgentConfig> = {
  "claude-code": { label: "Claude Code", root: ".claude", mcp: ".claude.json", shell: "CLAUDE.md", envRoot: "CLAUDE_CONFIG_DIR", detect: [".claude", ".claude.json"], homeMcp: true },
  codex: { label: "Codex", root: ".codex", mcp: "config.toml", shell: "AGENTS.md", envRoot: "CODEX_HOME" },
  opencode: { label: "OpenCode", root: ".config/opencode", mcp: "opencode.json", shell: "AGENTS.md", envRoot: "OPENCODE_CONFIG_DIR", detect: [".config/opencode", ".opencode"] },
  antigravity: { label: "Antigravity", root: ".gemini/config", mcp: "mcp_config.json", shell: "GEMINI.md", detect: [".gemini/config", ".gemini/antigravity-cli"] },
  "gemini-cli": { label: "Gemini CLI", root: ".gemini", mcp: "settings.json", shell: "GEMINI.md", detect: [".gemini/settings.json", ".gemini/skills"] },
  cursor: { label: "Cursor", root: ".cursor", mcp: "mcp.json" },
  pi: { label: "Pi", root: ".pi/agent", mcp: "mcp.json", shell: "AGENTS.md", envRoot: "PI_CODING_AGENT_DIR", detect: [".pi"] },
};

export const STAR_MEMORY_AGENT_IDS = Object.freeze(Object.keys(AGENTS) as StarMemoryAgentId[]);

export function resolveStarMemoryRoot(starDataDir: string): string {
  return path.join(starDataDir, "shared-memory");
}

export function renderStarMemoryShell(hostname?: string): string {
  const machine = (hostname?.trim() || os.hostname()).replace(/[^a-zA-Z0-9_.-]/g, "_");
  return [
    STAR_MEMORY_SHELL_START,
    "<!-- BAYCLAW-STAR-MEMORY-MACHINE -->",
    `**Current machine**: \`${machine}\` — memory entries record the machine and source that wrote them. Verify those fields before relying on paths or tools described in an older entry.`,
    "<!-- /BAYCLAW-STAR-MEMORY-MACHINE -->",
    "",
    "# Star Memory",
    "",
    "The local `star-memory` MCP server shares long-term memory between Star and connected agents.",
    "",
    "1. **Open the profile.** At the start of substantive work, call `memory_open_profile` with `profile_id: \"self\"` to load the default persona and knowledge index. Use a different profile when the user has selected one.",
    "2. **Recall before acting.** Use `memory_search` with task keywords and `memory_read` on relevant results before making decisions or repeating past investigations. Cite the concept IDs you used and report when there is no relevant prior memory.",
    "3. **Distill reusable findings.** When you uncover a significant pitfall, durable decision, or reusable procedure, search for an existing entry first. Record the concise takeaway with `memory_write` and log the update with `memory_append_log`. Briefly tell the user the concept ID, title, and what you recorded.",
    "4. **Choose the right location.** Use `projects/<name>` for project-specific findings, `expertise/<topic>` for cross-project methods, and `playbook.md` for operational procedures and checklists. Record conclusions and rationale without copying raw transcripts.",
    "5. **Protect secrets.** Never store passwords, tokens, API keys, cookies, private keys, or other credentials in memory.",
    "6. **Confirm destructive operations.** Obtain explicit user confirmation before calling `memory_delete_profile`.",
    STAR_MEMORY_SHELL_END,
  ].join("\n");
}

class SymlinkError extends Error {}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException)?.code;
}

function lstat(file: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(file);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
    return undefined;
  }
}

function checkedStat(file: string): fs.Stats | undefined {
  const absolute = path.resolve(file);
  const parent = path.dirname(absolute);
  if (parent !== absolute) {
    const parentStat = checkedStat(parent);
    if (!parentStat) return undefined;
    if (!parentStat.isDirectory() && !parentStat.isSymbolicLink()) {
      throw new Error(`${path.basename(parent)} 不是目录。`);
    }
  }
  const stat = lstat(absolute);
  if (stat?.isSymbolicLink()) {
    // macOS exposes its system temporary paths through these fixed aliases.
    const systemAlias = process.platform === "darwin" &&
      (absolute === "/var" || absolute === "/tmp") && fs.readlinkSync(absolute) === `private${absolute}`;
    if (!systemAlias) throw new SymlinkError("检测到共享记忆配置路径包含符号链接。");
  }
  return stat;
}

interface FileSnapshot {
  file: string;
  mode?: number;
  text: string;
}

function readFile(file: string): FileSnapshot {
  const stat = checkedStat(file);
  if (!stat) return { file, text: "" };
  if (!stat.isFile()) throw new Error(`${path.basename(file)} 不是普通文件。`);
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(file));
  return { file, mode: stat.mode & 0o7777, text };
}

interface FileChange {
  original: FileSnapshot;
  text: string;
  defaultMode: number;
}

function checkChange({ original }: FileChange): void {
  const actual = readFile(original.file);
  if (actual.mode !== original.mode || actual.text !== original.text) {
    throw new Error(`${path.basename(original.file)} 已变更，请重试。`);
  }
  const backup = checkedStat(`${original.file}${STAR_MEMORY_BACKUP_SUFFIX}`);
  if (backup && !backup.isFile()) throw new Error("共享记忆备份路径不是普通文件。");
}

function writeChange(change: FileChange): void {
  checkChange(change);
  const { original, text, defaultMode } = change;
  const parent = path.dirname(original.file);
  fs.mkdirSync(parent, { recursive: true });
  const staging = fs.mkdtempSync(path.join(parent, ".bayclaw-star-memory-"));
  const mode = original.mode ?? defaultMode;
  try {
    const temp = path.join(staging, "next");
    fs.writeFileSync(temp, text, { mode: 0o600, flag: "wx" });
    if (process.platform !== "win32") fs.chmodSync(temp, mode);
    if (original.mode !== undefined) {
      const backup = `${original.file}${STAR_MEMORY_BACKUP_SUFFIX}`;
      if (!checkedStat(backup)) {
        const backupTemp = path.join(staging, "original");
        fs.copyFileSync(original.file, backupTemp);
        if (process.platform !== "win32") fs.chmodSync(backupTemp, original.mode);
        try {
          // Publish the complete backup without replacing an earlier original.
          fs.linkSync(backupTemp, backup);
        } catch (error) {
          if (errorCode(error) !== "EEXIST" || !checkedStat(backup)?.isFile()) throw error;
        }
      }
    }
    checkChange(change);
    fs.renameSync(temp, original.file);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

interface MarkedBlock {
  start: number;
  end: number;
}

function findBlock(text: string, start: string, end: string): MarkedBlock | undefined {
  const startAt = text.indexOf(start);
  const endAt = text.indexOf(end);
  if (startAt < 0 && endAt < 0) return undefined;
  const endOfMarker = endAt + end.length;
  const startsOnLine = startAt === 0 || text[startAt - 1] === "\n" || (startAt === 1 && text[0] === "\ufeff");
  const nextLine = /^(?:\r?\n|$)/.exec(text.slice(endOfMarker));
  if (!startsOnLine || endAt <= startAt || text[endAt - 1] !== "\n" || !nextLine ||
      !/^\r?\n/.test(text.slice(startAt + start.length)) ||
      text.indexOf(start, startAt + start.length) >= 0 || text.indexOf(end, endOfMarker) >= 0) {
    throw new Error("共享记忆标记不完整或重复。");
  }
  return { start: startAt, end: endOfMarker + nextLine[0].length };
}

function updateBlock(text: string, block: MarkedBlock | undefined, replacement: string | null): string {
  const lineEnding = text.includes("\r\n") ? "\r\n" : "\n";
  let rendered = replacement === null ? "" : replacement.replaceAll("\n", lineEnding) + lineEnding;
  if (block) return text.slice(0, block.start) + rendered + text.slice(block.end);
  if (rendered && text && text !== "\ufeff" && !text.endsWith("\n")) rendered = lineEnding + rendered;
  return text + rendered;
}

const LEGACY_SHELL = /SILL-ENSOUL-SHELL-START|SILL-ENSOUL-MACHINE|sill-ensoul|\bwiki_write_concept\b|\bagent_index\s*\(\s*["']alter-ego["']\s*\)/i;
const LEGACY_MCP = /sill-ensoul|ensoul-mcp/i;
const SYMLINK_DETAIL = "检测到配置路径包含符号链接。";
const MISSING_CLI = "未找到 multica CLI。";

type JsonObject = Record<string, unknown>;
type McpSource = StarMemoryAgentId | "star";

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalObject(value: unknown, field: string): JsonObject {
  if (value === undefined) return {};
  if (!isObject(value)) throw new Error(`${field} 须为 JSON 对象。`);
  return value;
}

function isMultica(command: unknown): command is string {
  return typeof command === "string" && /^multica(?:\.exe)?$/i.test(command.split(/[\\/]/).at(-1) ?? "");
}

function isManaged(entry: JsonObject): boolean {
  const [command, ...args]: unknown[] = Array.isArray(entry.command)
    ? entry.command : [entry.command, ...(Array.isArray(entry.args) ? entry.args : [])];
  return isMultica(command) && args[0] === "memory" && args[1] === "mcp";
}

function mentionsLegacy(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(mentionsLegacy);
  return typeof value === "string" && LEGACY_MCP.test(value);
}

function isConflict(name: string, entry: unknown): boolean {
  if (/ensoul/i.test(name)) return true;
  if (!isObject(entry)) return name === STAR_MEMORY_SERVER_NAME;
  return (name === STAR_MEMORY_SERVER_NAME && !isManaged(entry)) ||
    [entry.command, entry.args, entry.url, entry.serverUrl].some(mentionsLegacy);
}

interface McpConfig {
  configured: boolean;
  conflicts: string[];
  update: (entry: JsonObject | null) => string;
}

function readJsonMcp(text: string, source: McpSource): McpConfig {
  const raw = text.replace(/^\ufeff/, "");
  let parsed: unknown;
  try {
    parsed = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    throw new Error("无法解析 MCP 配置（JSON 格式无效）。");
  }
  const config = optionalObject(parsed, "MCP 配置");
  const nested = source === "opencode" || source === "star";
  const parent = nested ? optionalObject(config.mcp, "mcp") : config;
  const key = nested ? "servers" : "mcpServers";
  const servers = optionalObject(parent[key], nested ? "mcp.servers" : key);
  const candidates = Object.entries(servers);
  if (source === "opencode") candidates.push(...Object.entries(parent).filter(([name]) => name !== key));
  const conflicts = [...new Set(candidates.filter(([name, value]) => isConflict(name, value)).map(([name]) => name))];
  const canonical = servers[STAR_MEMORY_SERVER_NAME];
  const legacy = source === "opencode" && Object.hasOwn(parent, STAR_MEMORY_SERVER_NAME);
  const configured = (isObject(canonical) && isManaged(canonical) && (source !== "star" || canonical.enabled === true)) ||
    (legacy && isObject(parent[STAR_MEMORY_SERVER_NAME]) && isManaged(parent[STAR_MEMORY_SERVER_NAME]));
  return {
    configured,
    conflicts,
    update(entry) {
      if (!legacy && isDeepStrictEqual(canonical, entry ?? undefined)) return text;
      const nextServers = { ...servers };
      if (entry) nextServers[STAR_MEMORY_SERVER_NAME] = entry;
      else delete nextServers[STAR_MEMORY_SERVER_NAME];
      const nextParent = { ...parent };
      if (entry || Object.hasOwn(parent, key)) nextParent[key] = nextServers;
      if (legacy) delete nextParent[STAR_MEMORY_SERVER_NAME];
      const next = nested ? { ...config, mcp: nextParent } : nextParent;
      return `${JSON.stringify(next, null, 2)}\n`;
    },
  };
}

// Read TOML statements without treating comments, quoted keys, multiline strings,
// or lines inside arrays as table headers. The original text is used for writes.
function* tomlStatements(text: string) {
  const tokens = /"""(?:\\[\s\S]|"{1,2}(?!")|[^"\\])*"{3,5}|'''[\s\S]*?'{3,5}|"(?:\\[^\r\n]|[^"\\\r\n])*"|'[^'\r\n]*'|#[^\r\n]*|\r?\n|[[\]{}=.,]|[^\s"'#[\]{}=.,]+|["']/g;
  let parts: string[] = [];
  let start = 0;
  const delimiters: string[] = [];
  for (const match of text.matchAll(tokens)) {
    const token = match[0];
    if (token.startsWith("#")) continue;
    if (token.endsWith("\n")) {
      if (delimiters.length === 0 && parts.length) {
        yield { parts, start };
        parts = [];
      }
      continue;
    }
    if (token === '"' || token === "'") throw new Error("config.toml 包含无效字符串。");
    if (token === "[" || token === "{") delimiters.push(token === "[" ? "]" : "}");
    if ((token === "]" || token === "}") && delimiters.pop() !== token) {
      throw new Error("config.toml 的括号不匹配。");
    }
    if (!parts.length) start = match.index;
    parts.push(token);
  }
  if (delimiters.length) throw new Error("config.toml 的括号未闭合。");
  if (parts.length) yield { parts, start };
}

function tomlString(token: string): string {
  if (token.startsWith("'")) return token.startsWith("'''") ? token.slice(3, -3) : token.slice(1, -1);
  if (!token.startsWith('"')) return token;
  const multiline = token.startsWith('"""');
  const value = multiline ? token.slice(3, -3).replace(/\\[ \t]*\r?\n\s*/g, "") : token.slice(1, -1);
  return value.replace(/\\(U[\da-fA-F]{8}|u[\da-fA-F]{4}|[^\r\n])/g, (escaped, code: string) => {
    if (code.startsWith("U") || code.startsWith("u")) return String.fromCodePoint(parseInt(code.slice(1), 16));
    return JSON.parse(`"${escaped}"`) as string;
  });
}

function tomlKey(tokens: string[]): string[] {
  if (!tokens.length || tokens.length % 2 === 0) throw new Error("config.toml 包含无效字段名。");
  return tokens.flatMap((token, index) => {
    if (index % 2 === 0 && /^(?:[\w-]+|".*"|'.*')$/.test(token)) return [tomlString(token)];
    if (index % 2 === 1 && token === ".") return [];
    throw new Error("config.toml 包含无效字段名。");
  });
}

function readCodexMcp(text: string): McpConfig {
  const markers = attempt(() => findBlock(text, STAR_MEMORY_TOML_START, STAR_MEMORY_TOML_END));
  const block = markers.value;
  const conflicts = new Set<string>();
  const commandFields: JsonObject = {};
  let table: string[] = [];
  let managedTable = false;
  let alteredBlock = false;
  for (const { parts, start } of tomlStatements(text)) {
    const inside = block !== undefined && start > block.start && start < block.end;
    const isTable = parts[0] === "[";
    const isArrayTable = isTable && parts[1] === "[";
    const equals = parts.indexOf("=");
    let keys: string[];
    let value: string[] = [];
    if (isTable) {
      const brackets = isArrayTable ? 2 : 1;
      if (parts.at(-1) !== "]") throw new Error("config.toml 包含无效表名。");
      table = tomlKey(parts.slice(brackets, -brackets));
      keys = table;
    } else {
      if (equals < 1 || equals === parts.length - 1) throw new Error("config.toml 包含无效赋值。");
      keys = [...table, ...tomlKey(parts.slice(0, equals))];
      value = parts.slice(equals + 1);
    }
    const [section, name, field] = keys;
    if (section === "mcp_servers" && !name && (!isTable || isArrayTable)) {
      throw new Error("无法安全更新当前 mcp_servers 配置格式。");
    }
    const mcp = section === "mcp_servers" && name !== undefined;
    const mentions = mcp && (!field || ["command", "args", "url", "serverUrl"].includes(field)) &&
      value.filter((token) => /^["']/.test(token)).map(tomlString).some(mentionsLegacy);
    if (mcp && (/ensoul/i.test(name) || mentions)) conflicts.add(name);

    if (isTable && mcp && name === STAR_MEMORY_SERVER_NAME && !field && inside && !isArrayTable && !managedTable) {
      managedTable = true;
      continue;
    }
    if (!isTable && inside && managedTable && mcp && name === STAR_MEMORY_SERVER_NAME && keys.length === 3 &&
        (field === "command" || field === "args") && !Object.hasOwn(commandFields, field)) {
      if (field === "command" && value.length === 1 && /^["']/.test(value[0])) {
        commandFields.command = tomlString(value[0]);
      }
      if (field === "args" && value[0] === "[" && value.at(-1) === "]") {
        const items = value.slice(1, -1);
        if (items.every((token, i) => i % 2 === 0 ? /^["']/.test(token) : token === ",")) {
          commandFields.args = items.filter((_token, i) => i % 2 === 0).map(tomlString);
        }
      }
      continue;
    }
    if (mcp && name === STAR_MEMORY_SERVER_NAME) conflicts.add(name);
    if (inside) alteredBlock = true;
  }
  const configured = managedTable && isManaged(commandFields);
  if (managedTable && !configured) conflicts.add(STAR_MEMORY_SERVER_NAME);
  if (!conflicts.size) {
    if (markers.error) throw markers.error;
    if (block && (alteredBlock || !configured)) {
      throw new Error("config.toml 的共享记忆标记内含无法安全更新的配置。");
    }
  }
  return {
    configured,
    conflicts: [...conflicts],
    update(entry) {
      const replacement = entry && [
        STAR_MEMORY_TOML_START,
        `[mcp_servers.${STAR_MEMORY_SERVER_NAME}]`,
        `command = ${JSON.stringify(entry.command)}`,
        `args = [${(entry.args as string[]).map((item) => JSON.stringify(item)).join(", ")}]`,
        STAR_MEMORY_TOML_END,
      ].join("\n");
      return updateBlock(text, block, replacement);
    },
  };
}

function mcpEntry(source: McpSource, cli: string, options: StarMemorySeederOptions): JsonObject {
  const args = ["memory", "mcp", "--root", resolveStarMemoryRoot(options.starDataDir), "--source", source];
  switch (source) {
    case "opencode": return { type: "local", command: [cli, ...args] };
    case "claude-code": return { type: "stdio", command: cli, args, env: {} };
    case "star": return { enabled: true, transport: "stdio", command: cli, args };
    default: return { command: cli, args };
  }
}

function errorDetail(error: unknown): string {
  const code = errorCode(error);
  if (code) return `无法读写共享记忆配置（${code}）。`;
  return error instanceof Error ? error.message : "无法读写共享记忆配置。";
}

function attempt<T>(read: () => T): { value: T; error?: never } | { value?: never; error: Error } {
  try {
    return { value: read() };
  } catch (error) {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }
}

function readTarget(mcpPath: string, shellPath: string | null, source: McpSource) {
  const config = attempt(() => {
    const file = readFile(mcpPath);
    const mcp = source === "codex" ? readCodexMcp(file.text) : readJsonMcp(file.text, source);
    return { file, mcp };
  });
  const shell = attempt(() => {
    if (!shellPath) return null;
    const file = readFile(shellPath);
    const conflict = LEGACY_SHELL.test(file.text);
    const block = attempt(() => findBlock(file.text, STAR_MEMORY_SHELL_START, STAR_MEMORY_SHELL_END));
    return { file, conflict, block: block.value, error: block.error };
  });
  const symlink = config.error instanceof SymlinkError || shell.error instanceof SymlinkError;
  return {
    config: config.value,
    shell: shell.value,
    symlink,
    error: config.error ?? shell.error ?? shell.value?.error,
    conflicts: config.value?.mcp.conflicts ?? [],
  };
}

function agentStatus(
  status: StarMemoryAgentStatus,
  target: ReturnType<typeof readTarget>,
  mutated = false,
): StarMemoryAgentStatus {
  const shellConfigured = !!target.shell?.block;
  const existingMemoryShellDetected = target.shell?.conflict ?? false;
  const mcpConfigured = target.config?.mcp.configured ?? false;
  const statusFields = {
    ...status, shellConfigured, existingMemoryShellDetected, mcpConfigured,
    existingMemoryMcpNames: target.conflicts, symlinkSkipped: target.symlink,
  };
  if (target.symlink) return { ...statusFields, state: "skipped_symlink", detail: SYMLINK_DETAIL };
  if (existingMemoryShellDetected || target.conflicts.length) {
    return { ...statusFields, state: "skipped_existing_memory", detail: "检测到已有记忆配置。" };
  }
  if (target.error) return { ...statusFields, state: "error", detail: errorDetail(target.error) };
  if (mcpConfigured && (!status.shellFilePath || shellConfigured)) {
    return { ...statusFields, state: "installed", needsAgentRestart: mutated };
  }
  if (mcpConfigured || shellConfigured) {
    return { ...statusFields, state: "partial", detail: mcpConfigured ? "尚未写入共享记忆指令。" : "尚未注册 MCP 服务。" };
  }
  return statusFields;
}

type AgentAction = "inspect" | "install" | "refresh" | "uninstall";

function processAgents(options: StarMemorySeederOptions, action: AgentAction, ids = STAR_MEMORY_AGENT_IDS): StarMemoryAgentStatus[] {
  const home = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;
  const cli = options.cliBinary;
  const results: StarMemoryAgentStatus[] = [];
  for (const id of STAR_MEMORY_AGENT_IDS) {
    const spec = AGENTS[id];
    const override = spec.envRoot ? env[spec.envRoot] : undefined;
    const absoluteOverride = override && path.isAbsolute(override) ? override : undefined;
    let root = path.join(home, spec.root);
    const makeStatus = (): StarMemoryAgentStatus => ({
      id, label: spec.label, detected: true, state: "not_installed",
      mcpConfigPath: path.join(spec.homeMcp ? home : root, spec.mcp),
      shellFilePath: spec.shell ? path.join(root, spec.shell) : null,
      mcpConfigured: false, shellConfigured: false, existingMemoryMcpNames: [],
      existingMemoryShellDetected: false, symlinkSkipped: false, needsAgentRestart: false, detail: "",
    });
    let status = makeStatus();
    let discovering = true;
    try {
      if (absoluteOverride) {
        const defaultRoot = root;
        root = absoluteOverride;
        status = makeStatus();
        const explicit = checkedStat(root);
        if (explicit && !explicit.isDirectory()) throw new Error(`${spec.envRoot} 须指向目录。`);
        if (!explicit) root = defaultRoot;
      }
      status = makeStatus();
      if (root !== absoluteOverride && !(spec.detect ?? [spec.root]).some((candidate) => lstat(path.join(home, candidate)))) continue;
      discovering = false;

      const target = readTarget(status.mcpConfigPath, status.shellFilePath, id);
      const current = agentStatus(status, target);
      if (action === "inspect" || !ids.includes(id) || current.state === "skipped_existing_memory" ||
          current.state === "skipped_symlink" || current.state === "error" ||
          (action === "refresh" && current.state !== "installed")) {
        results.push(current);
        continue;
      }
      if (action !== "uninstall" && !cli?.trim()) {
        results.push(action === "install" ? { ...current, state: "error", detail: MISSING_CLI } : current);
        continue;
      }
      const entry = action === "uninstall" ? null : mcpEntry(id, cli!, options);
      const nextShell = entry ? renderStarMemoryShell(options.hostname ?? env.STAR_MEMORY_MACHINE) : null;
      if (!target.config) throw new Error("无法读取 MCP 配置。");
      const changes = targetChanges(target.config, target.shell, entry, nextShell);
      changes.forEach(checkChange);
      changes.forEach(writeChange);
      results.push(
        agentStatus(
          status,
          readTarget(status.mcpConfigPath, status.shellFilePath, id),
          action === "install" || changes.length > 0,
        ),
      );
    } catch (error) {
      if (discovering && error instanceof SymlinkError) {
        results.push({ ...status, state: "skipped_symlink", symlinkSkipped: true, detail: SYMLINK_DETAIL });
      } else {
        const observed = discovering ? status : agentStatus(status, readTarget(status.mcpConfigPath, status.shellFilePath, id));
        results.push({ ...observed, state: "error", needsAgentRestart: false, detail: errorDetail(error) });
      }
    }
  }
  return results;
}

function targetChanges(
  config: NonNullable<ReturnType<typeof readTarget>["config"]>,
  shell: ReturnType<typeof readTarget>["shell"],
  entry: JsonObject | null,
  replacement: string | null,
): FileChange[] {
  const changes = [{ original: config.file, text: config.mcp.update(entry), defaultMode: 0o600 }];
  if (shell) changes.push({ original: shell.file, text: updateBlock(shell.file.text, shell.block, replacement), defaultMode: 0o644 });
  return changes.filter(({ original, text }) => original.text !== text);
}

export function inspectStarMemoryAgents(options: StarMemorySeederOptions): StarMemoryAgentStatus[] {
  return processAgents(options, "inspect");
}

export function installStarMemoryForAgents(ids: readonly StarMemoryAgentId[], options: StarMemorySeederOptions): StarMemoryAgentStatus[] {
  return processAgents(options, "install", ids);
}

export function refreshInstalledStarMemoryTargets(options: StarMemorySeederOptions): StarMemoryAgentStatus[] {
  return processAgents(options, "refresh");
}

export function uninstallStarMemoryForAgents(ids: readonly StarMemoryAgentId[], options: StarMemorySeederOptions): StarMemoryAgentStatus[] {
  return processAgents(options, "uninstall", ids);
}

function inspectStar(options: StarMemorySeederOptions, ensure: boolean): EnsureStarMemoryOpenClawResult {
  const status: EnsureStarMemoryOpenClawResult = {
    enabled: options.starEnabled, state: "unavailable", existingMemoryMcpNames: [],
    detail: "星舵尚未开启。", changed: false, shellChanged: false,
  };
  if (!options.starEnabled) return status;
  const root = path.join(options.starDataDir, "openclaw");
  const target = readTarget(path.join(root, "openclaw.json"), path.join(root, "workspace", "AGENTS.md"), "star");
  status.existingMemoryMcpNames = target.conflicts;
  if (target.conflicts.length || target.shell?.conflict) {
    status.state = "skipped_existing_memory";
    status.detail = target.conflicts.length ? "检测到星舵已配置现有记忆 MCP，保持原样未修改" : "检测到星舵已有记忆指令配置。";
    return status;
  }
  if (!target.config || target.error) {
    return { ...status, state: "error", detail: target.symlink ? SYMLINK_DETAIL : errorDetail(target.error) };
  }
  const cli = options.cliBinary;
  if (!cli?.trim()) return { ...status, detail: MISSING_CLI };
  status.state = target.config.mcp.configured ? "configured" : "not_configured";
  status.detail = "";
  if (!ensure) return status;
  try {
    const shell = target.shell?.file.mode === undefined ? null : target.shell;
    const replacement = renderStarMemoryShell(options.hostname ?? (options.env ?? process.env).STAR_MEMORY_MACHINE);
    const changes = targetChanges(target.config, shell, mcpEntry("star", cli, options), replacement);
    changes.forEach(checkChange);
    for (const change of changes) {
      writeChange(change);
      if (change.original === target.config.file) status.changed = true;
      else status.shellChanged = true;
    }
    return { ...status, state: "configured" };
  } catch (error) {
    return { ...status, state: "error", detail: errorDetail(error) };
  }
}

export function inspectStarMemoryInOpenClawConfig(options: StarMemorySeederOptions): StarMemoryStarStatus {
  const { enabled, state, existingMemoryMcpNames, detail } = inspectStar(options, false);
  return { enabled, state, existingMemoryMcpNames, detail };
}

export function ensureStarMemoryInOpenClawConfig(options: StarMemorySeederOptions): EnsureStarMemoryOpenClawResult {
  return inspectStar(options, true);
}

export function shouldPromptStarMemorySeeding(input: {
  starEnabled: boolean;
  cliBinary?: string | null;
  star?: Pick<StarMemoryStarStatus, "state">;
  agents: readonly StarMemoryAgentStatus[];
  seedState: AgentSeedState;
  env?: NodeJS.ProcessEnv;
}): boolean {
  return input.env?.BAYCLAW_NO_STAR_MEMORY_PROMPT !== "1" && input.starEnabled && !!input.cliBinary?.trim() &&
    input.star?.state !== "skipped_existing_memory" &&
    input.seedState.starMemoryPrompted !== true && input.agents.some(({ detected, state }) => detected && state === "not_installed");
}

export function formatStarMemoryPrompt(options: {
  appName?: string;
  eligibleAgents: readonly Pick<StarMemoryAgentStatus, "label">[];
}) {
  const name = options.appName?.trim() || "BayClaw";
  const agents = options.eligibleAgents.map(({ label }) => label).join("、") || "本机智能体";
  return {
    title: `${name} — 星舵共享记忆`,
    message: `是否让 ${agents} 与星舵共享长期记忆？`,
    detail: "接入后将注册本地 star-memory MCP 服务，并在支持全局指令的智能体中追加带标记的说明。原有指令与已有记忆插件将保留。可在「设置」中管理或撤回接入。",
    buttons: ["开启共享记忆接入", "暂不接入"],
    defaultId: 0,
    cancelId: 1,
  };
}
