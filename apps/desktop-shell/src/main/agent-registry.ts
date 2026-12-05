import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type {
  LocalAgentDescriptor,
  LocalAgentRegistryFile,
} from "../shared/types";
import { resolveHcBinary, resolveHerdrAppBinary } from "./herdr-bridge";

export const LOCAL_AGENT_REGISTRY_SCHEMA_VERSION = 1;

export interface DiscoverLocalAgentsOptions {
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: Record<string, string | undefined>;
  appDataDir?: string;
  localAppDataDir?: string;
  resourcesPath?: string | null;
  isFile?: (path: string) => boolean;
  hcBinary?: string | null;
  herdrAppAvailable?: boolean;
  versions?: Record<string, string>;
  now?: () => Date;
}

function defaultIsFile(target: string): boolean {
  try {
    return statSync(target).isFile();
  } catch {
    return false;
  }
}

interface AgentDefinition {
  id: string;
  label: string;
  capabilities: string[];
  nonInteractiveArgs: string[];
  stripProxyEnv?: boolean;
  /** Explicit install locations; PATH is always appended. */
  candidates: (context: AgentContext) => string[];
  pathNames: (platform: NodeJS.Platform) => string[];
  hint: string;
}

interface AgentContext {
  platform: NodeJS.Platform;
  homeDir: string;
  appDataDir: string;
  localAppDataDir: string;
  env: Record<string, string | undefined>;
}

function pathDirectories(
  context: AgentContext,
  env: Record<string, string | undefined>,
): string[] {
  const raw =
    context.platform === "win32"
      ? (env.Path ?? env.PATH ?? "")
      : (env.PATH ?? "");
  return raw
    .split(context.platform === "win32" ? ";" : ":")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function unixCandidates(
  context: AgentContext,
  names: string[],
): string[] {
  return [
    ...names.map((name) => join(context.homeDir, ".local", "bin", name)),
    ...names.map((name) => join("/opt/homebrew/bin", name)),
    ...names.map((name) => join("/usr/local/bin", name)),
  ];
}

function windowsNames(name: string): string[] {
  return [`${name}.exe`, `${name}.cmd`, `${name}.bat`, name];
}

function pathCandidates(
  context: AgentContext,
  names: string[],
): string[] {
  const exeNames = context.platform === "win32" ? windowsNames(names[0] as string) : names;
  return pathDirectories(context, context.env).flatMap((dir) =>
    exeNames.map((name) => join(dir, name)),
  );
}

const AGENT_DEFINITIONS: AgentDefinition[] = [
  {
    id: "opencode",
    label: "OpenCode",
    capabilities: ["code", "research", "docs", "scripts"],
    nonInteractiveArgs: ["run", "--auto", "--title", "{{title}}", "{{prompt}}"],
    candidates: (context) =>
      context.platform === "win32"
        ? [
            join(context.homeDir, ".opencode", "bin", "opencode.exe"),
            join(context.localAppDataDir, "Programs", "opencode", "opencode.exe"),
            ...pathCandidates(context, ["opencode"]),
          ]
        : [
            join(context.homeDir, ".opencode", "bin", "opencode"),
            join("/opt/homebrew/bin", "opencode"),
            ...unixCandidates(context, ["opencode"]),
            ...pathCandidates(context, ["opencode"]),
          ],
    pathNames: (platform) =>
      platform === "win32" ? windowsNames("opencode") : ["opencode"],
    hint: "Install OpenCode and make sure its binary is on PATH.",
  },
  {
    id: "codex",
    label: "Codex",
    capabilities: ["code", "image_gen", "computer_use"],
    nonInteractiveArgs: [
      "exec",
      "--approve-for-me",
      "--skip-git-repo-check",
      "-C",
      "{{cwd}}",
      "{{prompt}}",
    ],
    stripProxyEnv: true,
    candidates: (context) =>
      context.platform === "win32"
        ? [
            join(context.appDataDir, "npm", "codex.cmd"),
            join(context.localAppDataDir, "Programs", "codex", "codex.exe"),
            ...pathCandidates(context, ["codex"]),
          ]
        : [
            ...unixCandidates(context, ["codex"]),
            ...pathCandidates(context, ["codex"]),
          ],
    pathNames: (platform) => (platform === "win32" ? windowsNames("codex") : ["codex"]),
    hint: "Install the Codex CLI and sign in, then refresh.",
  },
  {
    id: "claude-code",
    label: "Claude Code",
    capabilities: ["code", "architecture", "review"],
    nonInteractiveArgs: ["-p", "{{prompt}}"],
    candidates: (context) =>
      context.platform === "win32"
        ? [
            join(context.homeDir, ".local", "bin", "claude.exe"),
            join(context.appDataDir, "npm", "claude.cmd"),
            ...pathCandidates(context, ["claude"]),
          ]
        : unixCandidates(context, ["claude"]).concat(
            pathCandidates(context, ["claude"]),
          ),
    pathNames: (platform) =>
      platform === "win32" ? windowsNames("claude") : ["claude"],
    hint: "Install Claude Code and sign in, then refresh.",
  },
  {
    id: "gemini-cli",
    label: "Gemini CLI",
    capabilities: ["research", "code"],
    nonInteractiveArgs: ["-p", "{{prompt}}"],
    candidates: (context) => [
      ...unixCandidates(context, ["gemini"]),
      ...pathCandidates(context, ["gemini"]),
    ],
    pathNames: (platform) => (platform === "win32" ? windowsNames("gemini") : ["gemini"]),
    hint: "Install the Gemini CLI to enable research tasks.",
  },
  {
    id: "kimi-cli",
    label: "Kimi CLI",
    capabilities: ["code", "docs"],
    nonInteractiveArgs: ["-p", "{{prompt}}"],
    candidates: (context) => [
      ...unixCandidates(context, ["kimi"]),
      ...pathCandidates(context, ["kimi"]),
    ],
    pathNames: (platform) => (platform === "win32" ? windowsNames("kimi") : ["kimi"]),
    hint: "Install the Kimi CLI to enable document tasks.",
  },
  {
    id: "pi",
    label: "Pi",
    capabilities: ["code"],
    nonInteractiveArgs: ["-p", "{{prompt}}"],
    candidates: (context) => [
      ...unixCandidates(context, ["pi"]),
      ...pathCandidates(context, ["pi"]),
    ],
    pathNames: (platform) => (platform === "win32" ? windowsNames("pi") : ["pi"]),
    hint: "Install Pi to let Star dispatch coding tasks to it.",
  },
];

function absoluteContext(
  options: DiscoverLocalAgentsOptions,
): AgentContext {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? homedir();
  const env = options.env ?? process.env;
  const appDataDir =
    options.appDataDir ??
    env.APPDATA ??
    join(homeDir, "AppData", "Roaming");
  const localAppDataDir =
    options.localAppDataDir ??
    env.LOCALAPPDATA ??
    join(homeDir, "AppData", "Local");
  return { platform, homeDir, appDataDir, localAppDataDir, env };
}

function firstExisting(
  candidates: string[],
  isFile: (path: string) => boolean,
): string | null {
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    if (isFile(candidate)) return candidate;
  }
  return null;
}

/**
 * Detects installed local coding agents without executing anything. Only
 * filesystem existence is checked, so default tests stay hermetic.
 */
export function discoverLocalAgents(
  options: DiscoverLocalAgentsOptions = {},
): LocalAgentRegistryFile {
  const context = absoluteContext(options);
  const isFile = options.isFile ?? defaultIsFile;
  const now = options.now ?? (() => new Date());

  const agents: LocalAgentDescriptor[] = AGENT_DEFINITIONS.map((definition) => {
    const binaryPath = firstExisting(definition.candidates(context), isFile);
    const descriptor: LocalAgentDescriptor = {
      id: definition.id,
      label: definition.label,
      available: binaryPath !== null,
      binaryPath,
      capabilities: [...definition.capabilities],
      nonInteractiveArgs: [...definition.nonInteractiveArgs],
    };
    if (definition.stripProxyEnv) descriptor.stripProxyEnv = true;
    const version = options.versions?.[definition.id];
    if (version) descriptor.version = version;
    if (!binaryPath) descriptor.hint = definition.hint;
    return descriptor;
  });

  const hcBinary =
    options.hcBinary !== undefined
      ? options.hcBinary
      : resolveHcBinary({
          platform: context.platform,
          homeDir: context.homeDir,
          localAppDataDir: context.localAppDataDir,
          env: context.env,
          isFile,
          ...(options.resourcesPath ? { resourcesPath: options.resourcesPath } : {}),
        });
  const herdrAppAvailable =
    options.herdrAppAvailable !== undefined
      ? options.herdrAppAvailable
      : resolveHerdrAppBinary({
          platform: context.platform,
          homeDir: context.homeDir,
          localAppDataDir: context.localAppDataDir,
          env: context.env,
          isFile,
        }) !== null;

  return {
    schemaVersion: LOCAL_AGENT_REGISTRY_SCHEMA_VERSION,
    updatedAt: now().toISOString(),
    platform: context.platform,
    hcBinary,
    herdrAppAvailable,
    agents,
  };
}

export interface LocalAgentRegistryIo {
  mkdir(path: string, options: { recursive: boolean; mode?: number }): Promise<unknown>;
  writeFile(path: string, data: string, options: { mode?: number }): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  unlink(path: string): Promise<void>;
}

export function resolveLocalAgentRegistryPath(options: {
  homeDir?: string;
} = {}): string {
  return join(options.homeDir ?? homedir(), ".bayclaw", "local-agents.json");
}

/** Writes `local-agents.json` atomically with 0600 permissions. */
export async function writeLocalAgentRegistry(
  registryPath: string,
  registry: LocalAgentRegistryFile,
  ioOverride?: Partial<LocalAgentRegistryIo>,
): Promise<string> {
  const io: LocalAgentRegistryIo = {
    mkdir,
    writeFile: (path, data, options) => writeFile(path, data, options),
    rename,
    unlink,
    ...ioOverride,
  };

  await io.mkdir(dirname(registryPath), { recursive: true, mode: 0o700 });
  const tempPath = `${registryPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await io.writeFile(tempPath, `${JSON.stringify(registry, null, 2)}\n`, {
      mode: 0o600,
    });
    try {
      await io.rename(tempPath, registryPath);
    } catch (error) {
      try {
        await io.unlink(registryPath);
        await io.rename(tempPath, registryPath);
      } catch {
        await io.unlink(tempPath).catch(() => undefined);
        throw error;
      }
    }
  } catch (error) {
    await io.unlink(tempPath).catch(() => undefined);
    throw error;
  }
  return registryPath;
}

export interface AgentArgvVars {
  title?: string;
  cwd?: string;
  prompt: string;
}

/**
 * Expands documented placeholders into one argv array. The prompt is always a
 * single element even when it contains quotes, spaces, or shell metacharacters.
 */
export function buildExplicitAgentArgv(
  agent: Pick<LocalAgentDescriptor, "nonInteractiveArgs">,
  vars: AgentArgvVars,
): string[] {
  if (typeof vars.prompt !== "string") {
    throw new Error("An explicit prompt is required");
  }
  const title = typeof vars.title === "string" && vars.title ? vars.title : "Untitled";
  const cwd = typeof vars.cwd === "string" ? vars.cwd : "";
  return agent.nonInteractiveArgs.map((arg) => {
    if (typeof arg !== "string") return "";
    let value = arg;
    if (value.includes("{{title}}")) value = value.split("{{title}}").join(title);
    if (value.includes("{{cwd}}")) value = value.split("{{cwd}}").join(cwd);
    if (value.includes("{{prompt}}")) value = value.split("{{prompt}}").join(vars.prompt);
    return value;
  });
}
