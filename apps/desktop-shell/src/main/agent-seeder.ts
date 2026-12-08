import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync as nodeExecFileSync } from "node:child_process";

export const MANAGED_SKILL_MARKER_FILE = ".bayclaw-managed.json";
export const MANAGED_BY_ID = "bayclaw-desktop-shell";
export const SEED_STATE_FILENAME = "agent-seed-state.json";
export const PATH_BLOCK_MARKER = "# Added by BayClaw Desktop";

const SKILL_NAME = "multica-cli";
const IGNORED_SKILL_ENTRIES = new Set([
  ".DS_Store",
  "Thumbs.db",
  MANAGED_SKILL_MARKER_FILE,
]);

export interface BundledCliManifest {
  relativePath: string;
  version: string;
  commit: string;
  /** Optional post-sign digest; omitted by `afterPack` because code signing mutates binaries afterward. */
  sha256?: string;
  platform: string;
  arch: string;
}

export interface BundledSkillManifest {
  name: string;
  relativePath: string;
  sha256: string;
  fileCount: number;
}

export interface BundledCaCertManifest {
  relativePath: string;
  sha256: string;
  certificateCount?: number;
}

export interface BundleManifest {
  schemaVersion: 1 | 2;
  appVersion: string;
  cli: BundledCliManifest | null;
  skills: BundledSkillManifest[];
  caCert?: BundledCaCertManifest | null;
  /** Optional bundled `hc` (herdr-core) binary; absent is valid. */
  herdrCore?: BundledCliManifest | null;
  /** Optional bundled `bayclaw-netd` sidecar binary; absent is valid. */
  netd?: BundledCliManifest | null;
}

export interface AgentSkillTarget {
  id: string;
  label: string;
  /** e.g. `/Users/foo/.claude/skills` */
  skillsRootDir: string;
  /** e.g. `/Users/foo/.claude/skills/multica-cli` */
  targetSkillDir: string;
  alwaysSeed?: boolean;
  aliases?: string[];
}

/**
 * An additional skill root seeded by the shell itself (Managed Star and an
 * attached HelixHelm), rather than discovered from a known Agent installation.
 */
export interface ExtraAgentSkillTarget {
  id: string;
  label: string;
  /** e.g. `<managedDataDir>/openclaw/skills` */
  skillsRootDir: string;
  /** Seed even when the root does not exist yet (managed Star enabled). */
  alwaysSeed?: boolean;
  /** Paths whose existence opts the target in when `alwaysSeed` is false. */
  detectPaths?: string[];
}


export type CliSeedStatus =
  | "installed"
  | "updated"
  | "up_to_date"
  | "skipped_symlink"
  | "skipped_user_managed"
  | "unavailable"
  | "error";

export type SkillSeedStatus =
  | "installed"
  | "updated"
  | "up_to_date"
  | "skipped_symlink"
  | "skipped_user_managed"
  | "skipped_user_modified"
  | "error";

export type PathConfigStatus =
  | "already_in_path"
  | "already_in_profile"
  | "added"
  | "not_configured"
  | "skipped_previously_configured"
  | "disabled"
  | "error";

export interface AgentSeedState {
  pathConfiguredOnce?: boolean;
  lastSeededCliSha256?: string;
  lastSeededHcSha256?: string;
  lastSeededCaCertSha256?: string;
  seededSkills?: Record<string, string>;
  lastLegacyPromptKey?: string;
  /** App version observed at the end of the previous seed run. */
  lastAppVersion?: string;
  /** App version when the post-upgrade Star opt-in prompt was answered. */
  starUpgradePromptedVersion?: string;
  starMemoryPrompted?: boolean;
  starMemoryPromptedAt?: string;
  updatedAt?: string;
}

export interface SeedSkillResult {
  status: SkillSeedStatus;
  targetPath: string;
  sha256?: string;
  error?: string;
}

export interface SeedCliResult {
  status: CliSeedStatus;
  targetPath: string;
  version?: string;
  sha256?: string;
  error?: string;
}

export type CaCertSeedStatus =
  | "installed"
  | "updated"
  | "up_to_date"
  | "skipped_symlink"
  | "skipped_user_managed"
  | "error";

export interface SeedCaCertResult {
  status: CaCertSeedStatus;
  targetPath: string;
  sha256?: string;
  error?: string;
}

export type CliConfigSeedStatus =
  | "installed"
  | "updated"
  | "up_to_date"
  | "skipped_symlink"
  | "skipped_other_server"
  | "error";

export interface SeedCliConfigResult {
  status: CliConfigSeedStatus;
  targetPath: string;
  updatedFields?: string[];
  error?: string;
}

export interface EnsureCliPathResult {
  status: PathConfigStatus;
  modifiedFiles?: string[];
  shadowedBy?: string | null;
  error?: string;
}

export interface CliPathInspection {
  binDir: string;
  inCurrentPath: boolean;
  inShellProfile: boolean;
  shadowedBy: string | null;
  profileFilesChecked: string[];
}

export interface SeedSkillTargetResult {
  target: AgentSkillTarget;
  result: SeedSkillResult;
}

export interface SeedCounts {
  installed: number;
  updated: number;
  upToDate: number;
  skippedSymlink: number;
  skippedUserManaged: number;
  skippedUserModified: number;
  errors: number;
}

export interface SeedRunReport {
  available: boolean;
  appVersion: string;
  /** App version recorded by the previous seed run, or null on first run. */
  previousAppVersion: string | null;
  /** True only when the app version differs from the previous seed run. */
  appVersionChanged: boolean;
  cli: SeedCliResult | null;
  path: EnsureCliPathResult | null;
  skills: SeedSkillTargetResult[];
  caCert: SeedCaCertResult | null;
  cliConfig: SeedCliConfigResult | null;
  /** Seed result for the optional bundled `hc` (herdr-core) binary. */
  herdrCore?: SeedCliResult | null;
  counts: SeedCounts;
  error?: string;
}

export interface SeedSummary {
  message: string;
  detail: string;
  hasSkippedCustom: boolean;
  needsPathSetup: boolean;
  hasShadowing: boolean;
}

type Env = Record<string, string | undefined>;
type ExecFileSyncFn = typeof nodeExecFileSync;

interface FsLike {
  existsSync?: (target: string) => boolean;
  realpathSync?: (target: string) => string;
}

function resolvedFs(options: FsLike) {
  return {
    existsSync: options.existsSync ?? fs.existsSync,
    realpathSync: options.realpathSync ?? fs.realpathSync,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException)?.code ?? "";
}

function randomSuffix(): string {
  return crypto.randomBytes(6).toString("hex");
}

function comparePaths(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Sorted POSIX-relative regular file paths; throws on symlinks in the tree. */
export function collectSkillFiles(
  skillDir: string,
  relativePrefix = "",
): string[] {
  const entries = fs.readdirSync(skillDir, { withFileTypes: true });
  const collected: string[] = [];

  for (const entry of entries) {
    if (IGNORED_SKILL_ENTRIES.has(entry.name)) continue;
    const relativePath = relativePrefix
      ? `${relativePrefix}/${entry.name}`
      : entry.name;
    const absolutePath = path.join(skillDir, entry.name);

    if (entry.isSymbolicLink()) {
      throw new Error(
        `Skill source tree must not contain symlinks: ${absolutePath}`,
      );
    }
    if (entry.isDirectory()) {
      collected.push(...collectSkillFiles(absolutePath, relativePath));
      continue;
    }
    if (!entry.isFile()) {
      throw new Error(
        `Unsupported skill entry (not a file or directory): ${absolutePath}`,
      );
    }
    collected.push(relativePath);
  }

  return collected.sort(comparePaths);
}

export function computeFileSha256(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

/**
 * Must stay byte-for-byte identical to `computeDirectorySha256` in
 * `scripts/bundle-cli-and-skills.cjs` (a parity test enforces it): each file
 * contributes `<relativePath>\0<byteLength>\0` + bytes + `\0`, in sorted order.
 */
export function computeDirectorySha256(dirPath: string): string {
  const hash = crypto.createHash("sha256");
  for (const relativePath of collectSkillFiles(dirPath)) {
    const buffer = fs.readFileSync(path.join(dirPath, ...relativePath.split("/")));
    hash.update(Buffer.from(`${relativePath}\0${buffer.length}\0`, "utf8"));
    hash.update(buffer);
    hash.update(Buffer.from("\0", "utf8"));
  }
  return hash.digest("hex");
}

function absoluteEnv(env: Env, key: string): string | undefined {
  const raw = env[key];
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || !path.isAbsolute(trimmed)) return undefined;
  return trimmed;
}

function safeExists(
  existsSync: (target: string) => boolean,
  target: string,
): boolean {
  try {
    return existsSync(target);
  } catch {
    return false;
  }
}

function canonicalSkillKey(
  skillsRootDir: string,
  skillName: string,
  platform: NodeJS.Platform,
  fsLike: ReturnType<typeof resolvedFs>,
): string {
  const resolved = path.resolve(skillsRootDir);
  const missing: string[] = [];
  let ancestor = resolved;

  while (!safeExists(fsLike.existsSync, ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    missing.unshift(path.basename(ancestor));
    ancestor = parent;
  }

  let resolvedAncestor: string;
  try {
    resolvedAncestor = fsLike.realpathSync(ancestor);
  } catch {
    resolvedAncestor = ancestor;
  }

  const key = path.join(resolvedAncestor, ...missing, skillName);
  return platform === "win32" ? key.toLowerCase() : key;
}

export interface DetectAgentSkillTargetsOptions extends FsLike {
  homeDir?: string;
  platform?: NodeJS.Platform;
  env?: Env;
  applicationsDir?: string;
  appDataDir?: string;
  localAppDataDir?: string;
  skillName?: string;
  dedupe?: boolean;
  extraTargets?: readonly ExtraAgentSkillTarget[];
}

/**
 * Resolves every Agent skill scan directory present on this machine. Targets
 * are only returned when their config root exists, except the universal
 * `~/.agents/skills` standard which is always seeded. Nothing is created here.
 */
export function detectAgentSkillTargets(
  options: DetectAgentSkillTargetsOptions = {},
): AgentSkillTarget[] {
  const homeDir = options.homeDir ?? os.homedir();
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const skillName = options.skillName ?? SKILL_NAME;
  const appsDir = options.applicationsDir ?? "/Applications";
  const appDataDir =
    options.appDataDir ??
    absoluteEnv(env, "APPDATA") ??
    path.join(homeDir, "AppData", "Roaming");
  const fsLike = resolvedFs(options);

  const home = (...segments: string[]) => path.join(homeDir, ...segments);
  const applicationSupport = (...segments: string[]) =>
    path.join(homeDir, "Library", "Application Support", ...segments);
  const exists = (target: string) => safeExists(fsLike.existsSync, target);
  const anyExists = (targets: string[]) => targets.some(exists);

  interface Definition {
    id: string;
    label: string;
    alwaysSeed?: boolean;
    detect: () => string[];
    skillsRoot: () => string;
  }

  const definitions: Definition[] = [
    {
      id: "agents-standard",
      label: "Agents Standard (~/.agents)",
      alwaysSeed: true,
      detect: () => [],
      skillsRoot: () => home(".agents", "skills"),
    },
  ];

  const envRooted = (
    id: string,
    label: string,
    envKey: string,
    defaultRoot: string,
  ) => {
    const override = absoluteEnv(env, envKey);
    const activeRoot = override && exists(override) ? override : defaultRoot;
    definitions.push({
      id,
      label,
      detect: () => [activeRoot],
      skillsRoot: () => path.join(activeRoot, "skills"),
    });
  };

  const simple = (id: string, label: string, root: string) => {
    definitions.push({
      id,
      label,
      detect: () => [root],
      skillsRoot: () => path.join(root, "skills"),
    });
  };

  envRooted("claude-code", "Claude Code", "CLAUDE_CONFIG_DIR", home(".claude"));
  envRooted("codex", "Codex", "CODEX_HOME", home(".codex"));

  definitions.push({
    id: "antigravity",
    label: "Antigravity",
    detect: () => [home(".gemini", "config"), home(".gemini", "antigravity-cli")],
    skillsRoot: () => home(".gemini", "config", "skills"),
  });

  definitions.push({
    id: "gemini-cli",
    label: "Gemini CLI",
    detect: () => [home(".gemini", "settings.json"), home(".gemini", "skills")],
    skillsRoot: () => home(".gemini", "skills"),
  });

  definitions.push({
    id: "workbuddy",
    label: "WorkBuddy",
    detect: () => [
      home(".workbuddy"),
      ...(platform === "darwin"
        ? [
            path.join(appsDir, "WorkBuddy.app"),
            applicationSupport("WorkBuddy"),
          ]
        : []),
      ...(platform === "win32" ? [path.join(appDataDir, "WorkBuddy")] : []),
    ],
    skillsRoot: () => home(".workbuddy", "skills"),
  });

  definitions.push({
    id: "qwenwork-cn",
    label: "千问办公 (QwenWork)",
    detect: () => [
      home(".qwenworkcn"),
      ...(platform === "darwin"
        ? [
            path.join(appsDir, "千问办公.app"),
            path.join(appsDir, "QwenWork.app"),
            applicationSupport("QwenWork"),
            applicationSupport("qwenworkcn"),
          ]
        : []),
      ...(platform === "win32"
        ? [
            path.join(appDataDir, "QwenWork"),
            path.join(appDataDir, "qwenworkcn"),
          ]
        : []),
    ],
    skillsRoot: () => home(".qwenworkcn", "skills"),
  });

  simple("qwenwork", "QwenWork", home(".qwenwork"));
  simple("qwen-code", "Qwen Code", home(".qwen"));

  definitions.push({
    id: "grok-build",
    label: "Grok Build / Grok Bot",
    detect: () => [
      home(".grok"),
      ...(platform === "darwin"
        ? [
            path.join(appsDir, "Grok Bot.app"),
            applicationSupport("Grok Bot"),
          ]
        : []),
    ],
    skillsRoot: () => home(".grok", "skills"),
  });

  envRooted("openclaw", "OpenClaw", "OPENCLAW_STATE_DIR", home(".openclaw"));
  envRooted("hermes", "Hermes", "HERMES_HOME", home(".hermes"));
  envRooted("kimi-code", "Kimi Code", "KIMI_CODE_HOME", home(".kimi-code"));

  definitions.push({
    id: "kimi-cli",
    label: "Kimi CLI",
    detect: () => {
      if (!exists(home(".kimi"))) return [];
      if (
        exists(home(".kimi", "skills")) ||
        (!exists(home(".kimi-code")) &&
          !exists(home(".kimi", ".migrated-to-kimi-code")))
      ) {
        return [home(".kimi")];
      }
      return [];
    },
    skillsRoot: () => home(".kimi", "skills"),
  });

  definitions.push({
    id: "pi",
    label: "Pi",
    detect: () => {
      const override = absoluteEnv(env, "PI_CODING_AGENT_DIR");
      return override && exists(override) ? [override] : [home(".pi")];
    },
    skillsRoot: () => {
      const override = absoluteEnv(env, "PI_CODING_AGENT_DIR");
      const activeRoot =
        override && exists(override) ? override : home(".pi", "agent");
      return path.join(activeRoot, "skills");
    },
  });

  simple("kilo-code", "Kilo Code", home(".kilocode"));
  simple("cursor", "Cursor", home(".cursor"));

  definitions.push({
    id: "opencode",
    label: "OpenCode",
    detect: () => {
      const override = absoluteEnv(env, "OPENCODE_CONFIG_DIR");
      const candidates: string[] = [];
      if (override && exists(override)) candidates.push(override);
      candidates.push(home(".config", "opencode"), home(".opencode"));
      return candidates;
    },
    skillsRoot: () => {
      const override = absoluteEnv(env, "OPENCODE_CONFIG_DIR");
      const activeRoot =
        override && exists(override) ? override : home(".config", "opencode");
      return path.join(activeRoot, "skills");
    },
  });

  simple("windsurf", "Windsurf", home(".codeium", "windsurf"));
  simple("codebuddy", "CodeBuddy", home(".codebuddy"));
  simple("trae", "Trae", home(".trae"));
  simple("trae-cn", "Trae CN", home(".trae-cn"));
  simple("roo-code", "Roo Code", home(".roo"));
  simple("cline", "Cline", home(".cline"));
  simple("kiro", "Kiro", home(".kiro"));
  simple("qoder", "Qoder", home(".qoder"));
  simple("github-copilot", "GitHub Copilot", home(".copilot"));

  const targets: AgentSkillTarget[] = [];
  for (const definition of definitions) {
    const detected = definition.alwaysSeed || anyExists(definition.detect());
    if (!detected) continue;
    const skillsRootDir = definition.skillsRoot();
    targets.push({
      id: definition.id,
      label: definition.label,
      skillsRootDir,
      targetSkillDir: path.join(skillsRootDir, skillName),
      ...(definition.alwaysSeed ? { alwaysSeed: true } : {}),
    });
  }

  for (const extra of options.extraTargets ?? []) {
    const detectPaths =
      extra.detectPaths ?? [
        path.dirname(extra.skillsRootDir),
        extra.skillsRootDir,
      ];
    const detected = extra.alwaysSeed || anyExists(detectPaths);
    if (!detected) continue;
    targets.push({
      id: extra.id,
      label: extra.label,
      skillsRootDir: extra.skillsRootDir,
      targetSkillDir: path.join(extra.skillsRootDir, skillName),
      ...(extra.alwaysSeed ? { alwaysSeed: true } : {}),
    });
  }

  if (options.dedupe === false) return targets;
  return dedupeAgentSkillTargets(targets, {
    platform,
    ...(options.existsSync ? { existsSync: options.existsSync } : {}),
    ...(options.realpathSync ? { realpathSync: options.realpathSync } : {}),
  });
}

export interface DedupeAgentSkillTargetsOptions extends FsLike {
  platform?: NodeJS.Platform;
}

/**
 * Collapses targets whose skill directory is the same physical location (a
 * symlinked `skills/` or an env override pointing at another Agent's root).
 */
export function dedupeAgentSkillTargets(
  targets: AgentSkillTarget[],
  options: DedupeAgentSkillTargetsOptions = {},
): AgentSkillTarget[] {
  const platform = options.platform ?? process.platform;
  const fsLike = resolvedFs(options);
  const kept = new Map<string, AgentSkillTarget>();

  for (const target of targets) {
    const skillName = path.basename(target.targetSkillDir);
    const key = canonicalSkillKey(
      target.skillsRootDir,
      skillName,
      platform,
      fsLike,
    );
    const existing = kept.get(key);
    if (!existing) {
      kept.set(key, { ...target });
      continue;
    }
    const aliases = existing.aliases ?? [];
    for (const alias of [...(target.aliases ?? []), target.label]) {
      if (alias !== existing.label && !aliases.includes(alias)) aliases.push(alias);
    }
    if (aliases.length > 0) existing.aliases = aliases;
  }

  return [...kept.values()];
}

function copySkillFiles(sourceDir: string, destinationDir: string): void {
  const files = collectSkillFiles(sourceDir);
  for (const relativePath of files) {
    const destination = path.join(destinationDir, ...relativePath.split("/"));
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(path.join(sourceDir, ...relativePath.split("/")), destination);
    fs.chmodSync(destination, 0o644);
  }
}

function readManagedMarker(
  skillDir: string,
): { sha256: string } | null {
  const markerPath = path.join(skillDir, MANAGED_SKILL_MARKER_FILE);
  try {
    const stats = fs.lstatSync(markerPath);
    if (!stats.isFile()) return null;
    const parsed = JSON.parse(fs.readFileSync(markerPath, "utf8")) as {
      managedBy?: unknown;
      sha256?: unknown;
    };
    if (
      parsed.managedBy !== MANAGED_BY_ID ||
      typeof parsed.sha256 !== "string"
    ) {
      return null;
    }
    return { sha256: parsed.sha256 };
  } catch {
    return null;
  }
}

function atomicSwapDirectory(stagingDir: string, destinationDir: string): void {
  const backupDir = `${destinationDir}.bayclaw-backup-${process.pid}-${Date.now()}-${randomSuffix()}`;
  fs.renameSync(destinationDir, backupDir);
  try {
    fs.renameSync(stagingDir, destinationDir);
  } catch (error) {
    try {
      fs.renameSync(backupDir, destinationDir);
    } catch {
      // Leave the backup in place rather than losing the user's directory.
    }
    throw error;
  }
  fs.rmSync(backupDir, { recursive: true, force: true });
}

export interface SeedSkillToTargetOptions {
  sourceDir: string;
  bundledSha256: string;
  appVersion: string;
  target: AgentSkillTarget;
  forceReplace?: boolean;
  now?: () => Date;
}

/**
 * Installs one managed skill into one Agent target without ever touching a
 * symlink, an unmanaged directory, or a managed directory the user edited.
 */
export function seedSkillToTarget(
  options: SeedSkillToTargetOptions,
): SeedSkillResult {
  const {
    sourceDir,
    bundledSha256,
    appVersion,
    target,
    forceReplace = false,
    now = () => new Date(),
  } = options;
  const destination = target.targetSkillDir;
  const skillName = path.basename(destination);

  let existing: ReturnType<typeof fs.lstatSync> | null = null;
  try {
    existing = fs.lstatSync(destination);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      return { status: "error", targetPath: destination, error: errorMessage(error) };
    }
  }

  const stageAndInstall = (
    status: "installed" | "updated",
  ): SeedSkillResult => {
    fs.mkdirSync(target.skillsRootDir, { recursive: true });
    const stagingDir = path.join(
      target.skillsRootDir,
      `.${skillName}.bayclaw-tmp-${process.pid}-${Date.now()}-${randomSuffix()}`,
    );
    try {
      fs.mkdirSync(stagingDir, { recursive: true });
      copySkillFiles(sourceDir, stagingDir);
      const marker = {
        managedBy: MANAGED_BY_ID,
        skillName,
        appVersion,
        sha256: bundledSha256,
        updatedAt: now().toISOString(),
      };
      fs.writeFileSync(
        path.join(stagingDir, MANAGED_SKILL_MARKER_FILE),
        `${JSON.stringify(marker, null, 2)}\n`,
        { encoding: "utf8", mode: 0o644 },
      );
      if (status === "installed") {
        fs.renameSync(stagingDir, destination);
      } else {
        atomicSwapDirectory(stagingDir, destination);
      }
      return { status, targetPath: destination, sha256: bundledSha256 };
    } catch (error) {
      fs.rmSync(stagingDir, { recursive: true, force: true });
      return {
        status: "error",
        targetPath: destination,
        error: errorMessage(error),
      };
    }
  };

  if (existing) {
    if (existing.isSymbolicLink()) {
      return { status: "skipped_symlink", targetPath: destination };
    }
    if (!existing.isDirectory()) {
      return {
        status: "skipped_user_managed",
        targetPath: destination,
        error: "Target path is not a directory",
      };
    }

    const marker = readManagedMarker(destination);
    if (!marker) {
      if (!forceReplace) {
        return { status: "skipped_user_managed", targetPath: destination };
      }
      return stageAndInstall("updated");
    }

    let actualSha256: string;
    try {
      actualSha256 = computeDirectorySha256(destination);
    } catch (error) {
      return {
        status: "error",
        targetPath: destination,
        error: errorMessage(error),
      };
    }

    if (actualSha256 === bundledSha256) {
      return {
        status: "up_to_date",
        targetPath: destination,
        sha256: actualSha256,
      };
    }
    if (actualSha256 !== marker.sha256 && !forceReplace) {
      return {
        status: "skipped_user_modified",
        targetPath: destination,
        sha256: actualSha256,
      };
    }
    return stageAndInstall("updated");
  }

  return stageAndInstall("installed");
}

export interface ResolveCliInstallPathOptions {
  platform?: NodeJS.Platform;
  homeDir?: string;
  localAppDataDir?: string;
  /** Executable name without the platform suffix; defaults to `multica`. */
  binaryName?: string;
}

export function resolveCliInstallPath(
  options: ResolveCliInstallPathOptions = {},
): string {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const binaryName = options.binaryName ?? "multica";
  if (platform === "win32") {
    const localAppData =
      options.localAppDataDir ?? path.join(homeDir, "AppData", "Local");
    return path.join(localAppData, "BayClaw", "bin", `${binaryName}.exe`);
  }
  return path.join(homeDir, ".local", "bin", binaryName);
}

function isBusyError(error: unknown): boolean {
  return ["EBUSY", "EPERM", "EACCES"].includes(errorCode(error));
}

function renameOverExisting(
  tempPath: string,
  destination: string,
  platform: NodeJS.Platform,
): { ok: true } | { ok: false; inUse: boolean; error: string } {
  try {
    fs.renameSync(tempPath, destination);
    return { ok: true };
  } catch (error) {
    if (platform !== "win32" && !isBusyError(error)) {
      return { ok: false, inUse: false, error: errorMessage(error) };
    }
    if (!isBusyError(error) && !fs.existsSync(destination)) {
      return { ok: false, inUse: false, error: errorMessage(error) };
    }
  }

  const backup = `${destination}.bayclaw-backup-${process.pid}-${Date.now()}-${randomSuffix()}`;
  try {
    fs.renameSync(destination, backup);
  } catch (error) {
    fs.rmSync(tempPath, { force: true });
    return { ok: false, inUse: isBusyError(error), error: errorMessage(error) };
  }
  try {
    fs.renameSync(tempPath, destination);
  } catch (error) {
    try {
      fs.renameSync(backup, destination);
    } catch {
      // Leave the backup rather than deleting the user's binary.
    }
    fs.rmSync(tempPath, { force: true });
    return { ok: false, inUse: isBusyError(error), error: errorMessage(error) };
  }
  fs.rmSync(backup, { force: true });
  return { ok: true };
}

export interface SeedCliBinaryOptions {
  sourcePath: string;
  /** Optional expected digest; when omitted, the live signed bundled binary is hashed directly. */
  bundledSha256?: string;
  state: AgentSeedState;
  forceReplace?: boolean;
  platform?: NodeJS.Platform;
  homeDir?: string;
  localAppDataDir?: string;
  /** Executable name without the platform suffix; defaults to `multica`. */
  binaryName?: string;
  /** The digest this shell wrote last time; defaults to `state.lastSeededCliSha256`. */
  previouslySeededSha256?: string;
}

/**
 * Installs a bundled binary into the user bin directory. A symlink, a foreign
 * binary, or a changed binary the shell did not write is left untouched unless
 * the caller explicitly forces a replacement.
 */
export function seedCliBinary(options: SeedCliBinaryOptions): SeedCliResult {
  const platform = options.platform ?? process.platform;
  const binaryName = options.binaryName ?? "multica";
  const destination = resolveCliInstallPath({
    platform,
    binaryName,
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    ...(options.localAppDataDir
      ? { localAppDataDir: options.localAppDataDir }
      : {}),
  });

  let sourceStat: ReturnType<typeof fs.lstatSync>;
  try {
    sourceStat = fs.lstatSync(options.sourcePath);
  } catch {
    return {
      status: "error",
      targetPath: destination,
      error: "Bundled CLI is missing",
    };
  }
  if (!sourceStat.isFile() || sourceStat.size === 0) {
    return {
      status: "error",
      targetPath: destination,
      error: "Bundled CLI is invalid or empty",
    };
  }

  let bundledSha256: string;
  try {
    bundledSha256 = computeFileSha256(options.sourcePath);
  } catch (error) {
    return { status: "error", targetPath: destination, error: errorMessage(error) };
  }
  if (options.bundledSha256 && bundledSha256 !== options.bundledSha256) {
    return {
      status: "error",
      targetPath: destination,
      error: "Bundled CLI checksum mismatch",
    };
  }

  let existing: ReturnType<typeof fs.lstatSync> | null = null;
  try {
    existing = fs.lstatSync(destination);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      return { status: "error", targetPath: destination, error: errorMessage(error) };
    }
  }

  if (existing?.isSymbolicLink()) {
    return { status: "skipped_symlink", targetPath: destination };
  }
  if (existing?.isDirectory()) {
    return {
      status: "error",
      targetPath: destination,
      error: "Target CLI path is a directory",
    };
  }

  const binDir = path.dirname(destination);
  const installCopy = (status: "installed" | "updated"): SeedCliResult => {
    fs.mkdirSync(binDir, { recursive: true });
    const tempPath = path.join(
      binDir,
      `.${binaryName}.bayclaw-tmp-${process.pid}-${Date.now()}-${randomSuffix()}`,
    );
    try {
      fs.copyFileSync(options.sourcePath, tempPath);
      if (platform !== "win32") fs.chmodSync(tempPath, 0o755);
      const renamed = renameOverExisting(tempPath, destination, platform);
      if (!renamed.ok) {
        return {
          status: "error",
          targetPath: destination,
          error: renamed.inUse
            ? `The existing ${path.basename(destination)} appears to be in use. Close running ${binaryName} processes and retry.`
            : renamed.error,
        };
      }
      return { status, targetPath: destination, sha256: bundledSha256 };
    } catch (error) {
      fs.rmSync(tempPath, { force: true });
      return { status: "error", targetPath: destination, error: errorMessage(error) };
    }
  };

  if (!existing) return installCopy("installed");

  let existingSha256: string;
  try {
    existingSha256 = computeFileSha256(destination);
  } catch (error) {
    return { status: "error", targetPath: destination, error: errorMessage(error) };
  }

  if (existingSha256 === bundledSha256) {
    if (platform !== "win32") {
      try {
        const mode = fs.statSync(destination).mode & 0o777;
        if ((mode & 0o111) === 0) fs.chmodSync(destination, 0o755);
      } catch {
        // The digest already matched; a failed chmod is not fatal.
      }
    }
    return { status: "up_to_date", targetPath: destination, sha256: bundledSha256 };
  }

  if (
    existingSha256 ===
      (options.previouslySeededSha256 ?? options.state.lastSeededCliSha256) ||
    options.forceReplace
  ) {
    return installCopy("updated");
  }

  return {
    status: "skipped_user_managed",
    targetPath: destination,
    sha256: existingSha256,
  };
}

export interface SeedCaCertOptions {
  sourcePath: string;
  bundledSha256?: string;
  state: AgentSeedState;
  forceReplace?: boolean;
  platform?: NodeJS.Platform;
  homeDir?: string;
}

export function resolveCaCertInstallPath(
  options: { homeDir?: string } = {},
): string {
  const homeDir = options.homeDir ?? os.homedir();
  return path.join(homeDir, ".multica", "certs", "bayclaw-ca.pem");
}

/**
 * Installs the bundled public CA certificate next to the CLI config. A symlink,
 * a directory, or a file the user replaces themselves is left untouched unless
 * the caller explicitly forces a replacement.
 */
export function seedCaCert(options: SeedCaCertOptions): SeedCaCertResult {
  const platform = options.platform ?? process.platform;
  const targetPath = resolveCaCertInstallPath({
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
  });

  let sourceStat: ReturnType<typeof fs.lstatSync>;
  try {
    sourceStat = fs.lstatSync(options.sourcePath);
  } catch {
    return {
      status: "error",
      targetPath,
      error: "Bundled CA certificate is missing",
    };
  }
  if (!sourceStat.isFile() || sourceStat.size === 0) {
    return {
      status: "error",
      targetPath,
      error: "Bundled CA certificate is invalid or empty",
    };
  }

  let sourceSha256: string;
  try {
    sourceSha256 = computeFileSha256(options.sourcePath);
  } catch (error) {
    return { status: "error", targetPath, error: errorMessage(error) };
  }
  if (options.bundledSha256 && sourceSha256 !== options.bundledSha256) {
    return {
      status: "error",
      targetPath,
      error: "Bundled CA certificate checksum mismatch",
    };
  }

  let existing: ReturnType<typeof fs.lstatSync> | null = null;
  try {
    existing = fs.lstatSync(targetPath);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      return { status: "error", targetPath, error: errorMessage(error) };
    }
  }

  if (existing?.isSymbolicLink()) {
    return { status: "skipped_symlink", targetPath };
  }
  if (existing?.isDirectory()) {
    return {
      status: "error",
      targetPath,
      error: "Target CA certificate path is a directory",
    };
  }
  if (existing && !existing.isFile()) {
    return {
      status: "error",
      targetPath,
      error: "Target CA certificate path is not a regular file",
    };
  }

  const certDir = path.dirname(targetPath);
  const installCopy = (status: "installed" | "updated"): SeedCaCertResult => {
    fs.mkdirSync(certDir, { recursive: true });
    const tempPath = path.join(
      certDir,
      `.bayclaw-ca.pem.bayclaw-tmp-${process.pid}-${Date.now()}-${randomSuffix()}`,
    );
    try {
      fs.writeFileSync(tempPath, fs.readFileSync(options.sourcePath), {
        mode: 0o644,
      });
      if (platform !== "win32") fs.chmodSync(tempPath, 0o644);
      const renamed = renameOverExisting(tempPath, targetPath, platform);
      if (!renamed.ok) {
        return { status: "error", targetPath, error: renamed.error };
      }
      return { status, targetPath, sha256: sourceSha256 };
    } catch (error) {
      fs.rmSync(tempPath, { force: true });
      return { status: "error", targetPath, error: errorMessage(error) };
    }
  };

  if (!existing) return installCopy("installed");

  let existingSha256: string;
  try {
    existingSha256 = computeFileSha256(targetPath);
  } catch (error) {
    return { status: "error", targetPath, error: errorMessage(error) };
  }

  if (existingSha256 === sourceSha256) {
    return { status: "up_to_date", targetPath, sha256: sourceSha256 };
  }
  if (
    existingSha256 === options.state.lastSeededCaCertSha256 ||
    options.forceReplace
  ) {
    return installCopy("updated");
  }
  return {
    status: "skipped_user_managed",
    targetPath,
    sha256: existingSha256,
  };
}

export interface SeedCliConfigOptions {
  serverUrl?: string | null;
  caCertPath?: string | null;
  platform?: NodeJS.Platform;
  homeDir?: string;
}

export function resolveCliConfigPath(
  options: { homeDir?: string } = {},
): string {
  const homeDir = options.homeDir ?? os.homedir();
  return path.join(homeDir, ".multica", "config.json");
}

function urlHost(raw: string): string {
  try {
    return new URL(raw).host.toLowerCase();
  } catch {
    return "";
  }
}

/**
 * Initializes `~/.multica/config.json` for a fresh user, or backfills
 * `ca_cert_file` for a profile that already targets the same server host.
 * Existing tokens, workspaces, servers, custom CA paths, and symlinks win.
 */
export function seedCliConfig(
  options: SeedCliConfigOptions,
): SeedCliConfigResult | null {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const targetPath = resolveCliConfigPath({ homeDir });
  const serverUrl = (options.serverUrl ?? "").trim().replace(/\/+$/, "");
  const caCertPath = (options.caCertPath ?? "").trim();
  if (!serverUrl && !caCertPath) return null;

  let existing: ReturnType<typeof fs.lstatSync> | null = null;
  try {
    existing = fs.lstatSync(targetPath);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      return { status: "error", targetPath, error: errorMessage(error) };
    }
  }

  if (existing?.isSymbolicLink()) {
    return { status: "skipped_symlink", targetPath };
  }
  if (existing?.isDirectory()) {
    return { status: "error", targetPath, error: "CLI config path is a directory" };
  }
  if (existing && !existing.isFile()) {
    return { status: "error", targetPath, error: "CLI config path is not a regular file" };
  }

  let parsed: unknown = {};
  if (existing) {
    try {
      parsed = JSON.parse(fs.readFileSync(targetPath, "utf8"));
    } catch {
      return {
        status: "error",
        targetPath,
        error: "Existing CLI config is not valid JSON",
      };
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      status: "error",
      targetPath,
      error: "Existing CLI config is not valid JSON",
    };
  }

  const existingConfig = parsed as Record<string, unknown>;
  const next: Record<string, unknown> = { ...existingConfig };
  const updatedFields: string[] = [];

  const existingServerUrl =
    typeof existingConfig.server_url === "string"
      ? existingConfig.server_url.trim()
      : "";
  const existingAppUrl =
    typeof existingConfig.app_url === "string"
      ? existingConfig.app_url.trim()
      : "";
  const existingCaCert =
    typeof existingConfig.ca_cert_file === "string"
      ? existingConfig.ca_cert_file.trim()
      : "";

  if (serverUrl && existingServerUrl === "" && existingAppUrl === "") {
    next.server_url = serverUrl;
    updatedFields.push("server_url");
    next.app_url = serverUrl;
    updatedFields.push("app_url");
  }

  const effectiveServerUrl =
    typeof next.server_url === "string" ? next.server_url.trim() : "";
  const matchesShellHost = Boolean(
    serverUrl &&
      effectiveServerUrl &&
      urlHost(effectiveServerUrl) !== "" &&
      urlHost(effectiveServerUrl) === urlHost(serverUrl),
  );
  if (caCertPath && existingCaCert === "" && matchesShellHost) {
    next.ca_cert_file = caCertPath;
    updatedFields.push("ca_cert_file");
  }

  if (updatedFields.length === 0) {
    if (
      existingServerUrl !== "" &&
      serverUrl &&
      urlHost(existingServerUrl) !== urlHost(serverUrl)
    ) {
      return { status: "skipped_other_server", targetPath };
    }
    return { status: "up_to_date", targetPath };
  }

  const configDir = path.dirname(targetPath);
  const tempPath = path.join(
    configDir,
    `.config.json.bayclaw-tmp-${process.pid}-${Date.now()}-${randomSuffix()}`,
  );
  try {
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(tempPath, `${JSON.stringify(next, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    if (platform !== "win32") fs.chmodSync(tempPath, 0o600);
    const renamed = renameOverExisting(tempPath, targetPath, platform);
    if (!renamed.ok) {
      return { status: "error", targetPath, error: renamed.error };
    }
  } catch (error) {
    fs.rmSync(tempPath, { force: true });
    return { status: "error", targetPath, error: errorMessage(error) };
  }

  return {
    status: existing ? "updated" : "installed",
    targetPath,
    updatedFields,
  };
}

export interface InspectCliPathOptions {
  binDir: string;
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: Env;
  execFileSync?: ExecFileSyncFn;
  existsSync?: (target: string) => boolean;
}

function pathDelimiterFor(platform: NodeJS.Platform): string {
  return platform === "win32" ? ";" : ":";
}

function normalizePathEntry(entry: string, platform: NodeJS.Platform): string {
  let normalized = entry.trim().replace(/[\\/]+$/, "");
  if (platform === "win32") normalized = normalized.toLowerCase();
  return normalized;
}

function shellProfileCandidates(
  platform: NodeJS.Platform,
  homeDir: string,
  env: Env,
): string[] {
  if (platform !== "darwin" && platform !== "linux") return [];
  const shell = (env.SHELL ?? "").toLowerCase();
  if (shell.includes("bash")) {
    return [path.join(homeDir, ".bash_profile"), path.join(homeDir, ".bashrc")];
  }
  return [path.join(homeDir, ".zprofile"), path.join(homeDir, ".zshrc")];
}

/** Inspects PATH, shell profiles, and (on Windows) the user registry Path. */
export function inspectCliPath(options: InspectCliPathOptions): CliPathInspection {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;
  const existsSync = options.existsSync ?? fs.existsSync;
  const cliName = platform === "win32" ? "multica.exe" : "multica";
  const targetBinDir = normalizePathEntry(options.binDir, platform);

  const rawPath = platform === "win32" ? (env.Path ?? env.PATH ?? "") : (env.PATH ?? "");
  const entries = rawPath
    .split(pathDelimiterFor(platform))
    .map((entry) => entry.trim())
    .filter(Boolean);

  let matchingIndex = -1;
  entries.forEach((entry, index) => {
    if (matchingIndex === -1 && normalizePathEntry(entry, platform) === targetBinDir) {
      matchingIndex = index;
    }
  });
  let inCurrentPath = matchingIndex !== -1;

  const shadowCandidates =
    matchingIndex >= 0 ? entries.slice(0, matchingIndex) : entries;
  let shadowedBy: string | null = null;
  for (const entry of shadowCandidates) {
    if (normalizePathEntry(entry, platform) === targetBinDir) continue;
    try {
      if (existsSync(path.join(entry, cliName))) {
        shadowedBy = path.join(entry, cliName);
        break;
      }
    } catch {
      // An unreadable PATH entry is skipped, not fatal.
    }
  }

  const profileFilesChecked: string[] = [];
  let inShellProfile = false;
  for (const profile of shellProfileCandidates(platform, homeDir, env)) {
    let content: string;
    try {
      if (!existsSync(profile)) continue;
      content = fs.readFileSync(profile, "utf8");
    } catch {
      continue;
    }
    profileFilesChecked.push(profile);
    if (
      content.includes(PATH_BLOCK_MARKER) ||
      content.includes(".local/bin") ||
      content.includes(options.binDir)
    ) {
      inShellProfile = true;
    }
  }

  if (platform === "win32") {
    const runner =
      options.execFileSync ??
      (process.platform === "win32" ? nodeExecFileSync : undefined);
    if (runner) {
      try {
        const userPath = String(
          runner(
            "powershell.exe",
            [
              "-NoProfile",
              "-NonInteractive",
              "-Command",
              "[Environment]::GetEnvironmentVariable('Path','User')",
            ],
            { stdio: "pipe", env: env as NodeJS.ProcessEnv },
          ) ?? "",
        );
        const registryHasBin = userPath
          .split(";")
          .map((entry) => normalizePathEntry(entry, platform))
          .some((entry) => entry === targetBinDir);
        if (registryHasBin) inCurrentPath = true;
      } catch {
        // Registry access is best-effort; PATH inspection still stands.
      }
    }
  }

  return {
    binDir: options.binDir,
    inCurrentPath,
    inShellProfile,
    shadowedBy,
    profileFilesChecked,
  };
}

export interface EnsureCliOnPathOptions {
  binDir: string;
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: Env;
  state?: AgentSeedState;
  force?: boolean;
  /** Explicit user action: move BayClaw's bin directory ahead of older binaries. */
  prioritize?: boolean;
  execFileSync?: ExecFileSyncFn;
  existsSync?: (target: string) => boolean;
}

const WINDOWS_PATH_SCRIPT = [
  "$entry = $env:BAYCLAW_PATH_ENTRY",
  "if ([string]::IsNullOrWhiteSpace($entry)) { exit 1 }",
  "$prioritize = ($env:BAYCLAW_PATH_PRIORITIZE -eq '1')",
  "$normalized = $entry.TrimEnd('\\')",
  "$current = [Environment]::GetEnvironmentVariable('Path', 'User')",
  "if ($null -eq $current) { $current = '' }",
  "$parts = @()",
  "foreach ($part in ($current -split ';')) {",
  "  $trimmed = $part.Trim()",
  "  if (-not [string]::IsNullOrWhiteSpace($trimmed)) { $parts += $trimmed }",
  "}",
  "$index = -1",
  "for ($i = 0; $i -lt $parts.Count; $i++) {",
  "  if ($parts[$i].TrimEnd('\\') -ieq $normalized) { $index = $i; break }",
  "}",
  "if ($index -eq 0) { exit 0 }",
  "if ($index -gt 0 -and -not $prioritize) { exit 0 }",
  "if ($index -gt 0) {",
  "  $parts = @($parts | Where-Object { $_.TrimEnd('\\') -ine $normalized })",
  "}",
  "if ($parts.Count -eq 0) { $new = $entry }",
  "else { $new = $entry + ';' + ($parts -join ';') }",
  "[Environment]::SetEnvironmentVariable('Path', $new, 'User')",
].join("\n");

function escapeDoubleQuotedShell(value: string): string {
  return value.replace(/(["\\$`])/g, "\\$1");
}

/**
 * Registers the CLI bin directory on PATH exactly once. It never edits an
 * existing profile line, and a later deletion of the block is respected
 * because the seed state remembers the registration. With `prioritize`, an
 * explicit user action appends the block at the end of each profile so the
 * directory wins over older binaries earlier in `PATH`.
 */
export function ensureCliOnPath(
  options: EnsureCliOnPathOptions,
): EnsureCliPathResult {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;
  const state = options.state ?? {};
  const force = options.force ?? false;
  const prioritize = options.prioritize ?? false;
  const existsSync = options.existsSync ?? fs.existsSync;

  if (env.BAYCLAW_NO_PATH_UPDATE === "1" && !force && !prioritize) {
    return { status: "disabled" };
  }

  const inspection = inspectCliPath({
    binDir: options.binDir,
    platform,
    homeDir,
    env,
    existsSync,
    ...(options.execFileSync ? { execFileSync: options.execFileSync } : {}),
  });

  if (!prioritize) {
    if (inspection.inCurrentPath) {
      return { status: "already_in_path", shadowedBy: inspection.shadowedBy };
    }
    if (inspection.inShellProfile) {
      return { status: "already_in_profile", shadowedBy: inspection.shadowedBy };
    }
    if (state.pathConfiguredOnce === true && !force) {
      return {
        status: "skipped_previously_configured",
        shadowedBy: inspection.shadowedBy,
      };
    }
  }

  if (platform === "win32") {
    const runner =
      options.execFileSync ??
      (process.platform === "win32" ? nodeExecFileSync : undefined);
    if (!runner) {
      return { status: "not_configured", shadowedBy: inspection.shadowedBy };
    }
    try {
      runner(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_PATH_SCRIPT],
        {
          stdio: "pipe",
          env: {
            ...env,
            BAYCLAW_PATH_ENTRY: options.binDir,
            BAYCLAW_PATH_PRIORITIZE: prioritize ? "1" : "0",
          } as NodeJS.ProcessEnv,
        },
      );
      return { status: "added", shadowedBy: inspection.shadowedBy };
    } catch (error) {
      return {
        status: "error",
        error: errorMessage(error),
        shadowedBy: inspection.shadowedBy,
      };
    }
  }

  if (platform !== "darwin" && platform !== "linux") {
    return { status: "not_configured", shadowedBy: inspection.shadowedBy };
  }

  const defaultBinDir = path.join(homeDir, ".local", "bin");
  const isDefaultBinDir =
    path.resolve(options.binDir) === path.resolve(defaultBinDir);
  const exportLine = isDefaultBinDir
    ? `export PATH="$HOME/.local/bin:$PATH"`
    : `export PATH="${escapeDoubleQuotedShell(options.binDir)}:$PATH"`;
  const block = `${PATH_BLOCK_MARKER}\n${exportLine}\n`;

  const modifiedFiles: string[] = [];
  const candidates = shellProfileCandidates(platform, homeDir, env);
  const usesBash = (env.SHELL ?? "").toLowerCase().includes("bash");
  const filesToWrite = usesBash
    ? candidates.filter(
        (profile) => profile.endsWith(".bash_profile") || existsSync(profile),
      )
    : candidates;
  const blockWithoutTrailingWhitespace = block.replace(/\s+$/, "");
  const endsWithPathBlock = (content: string) =>
    content.replace(/\s+$/, "").endsWith(blockWithoutTrailingWhitespace);

  for (const profile of filesToWrite) {
    const fileExists = existsSync(profile);

    let existing = "";
    if (fileExists) {
      try {
        existing = fs.readFileSync(profile, "utf8");
      } catch {
        continue;
      }
      if (prioritize) {
        // Appending at the very end is what moves this directory ahead of a
        // `brew shellenv` or any other earlier PATH assignment. A profile that
        // already ends with our block is left alone.
        if (endsWithPathBlock(existing)) continue;
      } else if (
        existing.includes(PATH_BLOCK_MARKER) ||
        existing.includes(options.binDir) ||
        (isDefaultBinDir && existing.includes(".local/bin"))
      ) {
        continue;
      }
    }

    try {
      const separator = existing && !existing.endsWith("\n") ? "\n" : "";
      fs.appendFileSync(profile, `${separator}${block}`, {
        encoding: "utf8",
        mode: 0o644,
      });
      modifiedFiles.push(profile);
    } catch (error) {
      return {
        status: "error",
        error: errorMessage(error),
        shadowedBy: inspection.shadowedBy,
      };
    }
  }

  if (modifiedFiles.length === 0) {
    return { status: "already_in_profile", shadowedBy: inspection.shadowedBy };
  }
  return { status: "added", modifiedFiles, shadowedBy: inspection.shadowedBy };
}

/** Human-readable, actionable explanation of a shadowed `multica` binary. */
export function formatShadowHint(
  shadowedBy: string,
  platform: NodeJS.Platform,
): string {
  if (
    platform === "darwin" &&
    (shadowedBy.startsWith("/opt/homebrew/") ||
      shadowedBy.startsWith("/usr/local/"))
  ) {
    return `Another multica at ${shadowedBy} runs before BayClaw's CLI. Run "brew uninstall multica" or click "Prioritize BayClaw CLI" so new terminals use the bundled version.`;
  }
  if (platform === "win32") {
    return `Another multica.exe at ${shadowedBy} runs before BayClaw's CLI. Click "Prioritize BayClaw CLI" (or remove the older binary if it lives in System PATH) so new terminals use the bundled version.`;
  }
  return `Another multica at ${shadowedBy} runs before BayClaw's CLI. Remove it or prioritize BayClaw's bin directory in your shell PATH.`;
}

export interface LegacyMigrationPrompt {
  title: string;
  message: string;
  detail: string;
  hasCustomItems: boolean;
  hasShadowing: boolean;
}

function legacyConflictSkillIds(report: SeedRunReport): string[] {
  return [
    ...new Set(
      report.skills
        .filter(
          (entry) =>
            entry.result.status === "skipped_user_managed" ||
            entry.result.status === "skipped_user_modified",
        )
        .map((entry) => entry.target.id),
    ),
  ].sort(comparePaths);
}

/**
 * Stable fingerprint of the legacy conflicts worth prompting about, or `null`
 * when there is nothing to migrate. Symlink-managed finds never count.
 */
export function computeLegacyPromptKey(report: SeedRunReport): string | null {
  if (!report.available) return null;

  const hasCustomCli = report.cli?.status === "skipped_user_managed";
  const customSkillIds = legacyConflictSkillIds(report);
  const shadowedBy = report.path?.shadowedBy || null;
  if (!hasCustomCli && customSkillIds.length === 0 && !shadowedBy) return null;

  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        appVersion: report.appVersion,
        hasCustomCli,
        cliSha256: hasCustomCli ? (report.cli?.sha256 ?? "") : "",
        customSkillIds,
        shadowedBy,
      }),
    )
    .digest("hex");
}

/** Shows the prompt at most once per distinct legacy state. */
export function shouldShowLegacyMigrationPrompt(
  report: SeedRunReport,
  state: AgentSeedState,
): { show: boolean; key: string | null } {
  const key = computeLegacyPromptKey(report);
  return { show: Boolean(key && state.lastLegacyPromptKey !== key), key };
}

/** Builds the one-time startup migration prompt and its breakdown. */
export function formatLegacyMigrationPrompt(
  report: SeedRunReport,
  platform: NodeJS.Platform = process.platform,
): LegacyMigrationPrompt {
  const customSkillIds = legacyConflictSkillIds(report);
  const hasCustomCli = report.cli?.status === "skipped_user_managed";
  const hasCustomItems = Boolean(hasCustomCli || customSkillIds.length > 0);
  const shadowedBy = report.path?.shadowedBy || null;
  const hasShadowing = Boolean(shadowedBy);

  let message: string;
  if (hasCustomItems && hasShadowing) {
    message =
      "Existing multica CLI/skills and an older CLI on PATH were detected.";
  } else if (hasCustomItems) {
    message = "An existing multica CLI or agent skill was found on this computer.";
  } else {
    message = "An older multica CLI earlier in PATH is shadowing BayClaw's CLI.";
  }

  const lines: string[] = [];
  if (hasCustomCli && report.cli) {
    const version = report.cli.version ? ` (bundled version ${report.cli.version})` : "";
    lines.push(`Existing CLI: ${report.cli.targetPath}${version}`);
  }
  if (customSkillIds.length > 0) {
    const labels = [
      ...new Set(
        report.skills
          .filter((entry) => customSkillIds.includes(entry.target.id))
          .map((entry) => entry.target.label),
      ),
    ];
    lines.push(`Existing agent skills: ${labels.join(", ")}`);
    lines.push("Symlink-managed skills (e.g. skills-hub) are never touched.");
  }
  if (shadowedBy) {
    lines.push(formatShadowHint(shadowedBy, platform));
  }
  if (hasCustomItems) {
    lines.push(
      "Upgrading replaces these unmanaged CLI/skill files with BayClaw's bundled versions, so future app updates keep them in sync automatically.",
    );
  } else if (hasShadowing) {
    lines.push(
      "Prioritizing puts BayClaw's bin directory first in your PATH, so new terminals use the bundled CLI.",
    );
  }

  return {
    title: "BayClaw — Upgrade Existing CLI & Skills",
    message,
    detail: lines.join("\n"),
    hasCustomItems,
    hasShadowing,
  };
}

function resolveInside(rootDir: string, relativePath: string): string | null {
  if (typeof relativePath !== "string" || !relativePath.trim()) return null;
  if (path.isAbsolute(relativePath)) return null;
  const resolvedRoot = path.resolve(rootDir);
  const resolved = path.resolve(resolvedRoot, relativePath);
  const relative = path.relative(resolvedRoot, resolved);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    return null;
  }
  return resolved;
}

export interface ReadBundleManifestResult {
  manifest: BundleManifest | null;
  error?: string;
}

/** Reads and validates `bundle-manifest.json`, rejecting path traversal. */
export function readBundleManifest(
  resourcesDir: string,
): ReadBundleManifestResult {
  const manifestPath = path.join(resourcesDir, "bundle-manifest.json");
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return { manifest: null, error: "No bundle manifest" };
    }
    return { manifest: null, error: `Invalid bundle manifest: ${errorMessage(error)}` };
  }

  if (!parsed || typeof parsed !== "object") {
    return { manifest: null, error: "Invalid bundle manifest" };
  }
  const candidate = parsed as Partial<BundleManifest>;
  if (candidate.schemaVersion !== 1 && candidate.schemaVersion !== 2) {
    return { manifest: null, error: "Unsupported bundle manifest schema" };
  }

  const skills = Array.isArray(candidate.skills) ? candidate.skills : [];
  for (const skill of skills) {
    if (
      !skill ||
      typeof skill.name !== "string" ||
      typeof skill.relativePath !== "string" ||
      typeof skill.sha256 !== "string" ||
      !resolveInside(resourcesDir, skill.relativePath)
    ) {
      return {
        manifest: null,
        error: "Bundle manifest references a path outside the resources directory",
      };
    }
  }

  let cli: BundledCliManifest | null = null;
  if (candidate.cli !== null && candidate.cli !== undefined) {
    const raw = candidate.cli as Partial<BundledCliManifest>;
    if (
      typeof raw.relativePath !== "string" ||
      (raw.sha256 !== undefined && typeof raw.sha256 !== "string") ||
      !resolveInside(resourcesDir, raw.relativePath)
    ) {
      return {
        manifest: null,
        error: "Bundle manifest references a path outside the resources directory",
      };
    }
    cli = {
      relativePath: raw.relativePath,
      version: typeof raw.version === "string" ? raw.version : "unknown",
      commit: typeof raw.commit === "string" ? raw.commit : "unknown",
      ...(typeof raw.sha256 === "string" && raw.sha256 ? { sha256: raw.sha256 } : {}),
      platform: typeof raw.platform === "string" ? raw.platform : "",
      arch: typeof raw.arch === "string" ? raw.arch : "",
    };
  }

  let caCert: BundledCaCertManifest | null = null;
  if (candidate.caCert !== null && candidate.caCert !== undefined) {
    const raw = candidate.caCert as Partial<BundledCaCertManifest>;
    if (
      typeof raw.relativePath !== "string" ||
      typeof raw.sha256 !== "string" ||
      !resolveInside(resourcesDir, raw.relativePath)
    ) {
      return {
        manifest: null,
        error: "Bundle manifest references a path outside the resources directory",
      };
    }
    caCert = {
      relativePath: raw.relativePath,
      sha256: raw.sha256,
      ...(typeof raw.certificateCount === "number"
        ? { certificateCount: raw.certificateCount }
        : {}),
    };
  }

  let herdrCore: BundledCliManifest | null = null;
  if (candidate.herdrCore !== null && candidate.herdrCore !== undefined) {
    const raw = candidate.herdrCore as Partial<BundledCliManifest>;
    if (
      typeof raw.relativePath !== "string" ||
      (raw.sha256 !== undefined && typeof raw.sha256 !== "string") ||
      !resolveInside(resourcesDir, raw.relativePath)
    ) {
      return {
        manifest: null,
        error: "Bundle manifest references a path outside the resources directory",
      };
    }
    herdrCore = {
      relativePath: raw.relativePath,
      version: typeof raw.version === "string" ? raw.version : "unknown",
      commit: typeof raw.commit === "string" ? raw.commit : "unknown",
      ...(typeof raw.sha256 === "string" && raw.sha256 ? { sha256: raw.sha256 } : {}),
      platform: typeof raw.platform === "string" ? raw.platform : "",
      arch: typeof raw.arch === "string" ? raw.arch : "",
    };
  }

  let netd: BundledCliManifest | null = null;
  if (candidate.netd !== null && candidate.netd !== undefined) {
    const raw = candidate.netd as Partial<BundledCliManifest>;
    if (
      typeof raw.relativePath !== "string" ||
      (raw.sha256 !== undefined && typeof raw.sha256 !== "string") ||
      !resolveInside(resourcesDir, raw.relativePath)
    ) {
      return {
        manifest: null,
        error: "Bundle manifest references a path outside the resources directory",
      };
    }
    netd = {
      relativePath: raw.relativePath,
      version: typeof raw.version === "string" ? raw.version : "unknown",
      commit: typeof raw.commit === "string" ? raw.commit : "unknown",
      ...(typeof raw.sha256 === "string" && raw.sha256 ? { sha256: raw.sha256 } : {}),
      platform: typeof raw.platform === "string" ? raw.platform : "",
      arch: typeof raw.arch === "string" ? raw.arch : "",
    };
  }

  return {
    manifest: {
      schemaVersion: candidate.schemaVersion,
      appVersion: typeof candidate.appVersion === "string" ? candidate.appVersion : "",
      cli,
      skills: skills as BundledSkillManifest[],
      ...(caCert ? { caCert } : {}),
      ...(herdrCore ? { herdrCore } : {}),
      ...(netd ? { netd } : {}),
    },
  };
}

export function loadSeedState(userDataDir: string): AgentSeedState {
  try {
    const parsed = JSON.parse(
      fs.readFileSync(path.join(userDataDir, SEED_STATE_FILENAME), "utf8"),
    );
    if (!parsed || typeof parsed !== "object") return {};
    const state = parsed as AgentSeedState;
    return {
      ...(state.pathConfiguredOnce === true ? { pathConfiguredOnce: true } : {}),
      ...(typeof state.lastSeededCliSha256 === "string"
        ? { lastSeededCliSha256: state.lastSeededCliSha256 }
        : {}),
      ...(typeof state.lastSeededHcSha256 === "string"
        ? { lastSeededHcSha256: state.lastSeededHcSha256 }
        : {}),
      ...(typeof state.lastSeededCaCertSha256 === "string"
        ? { lastSeededCaCertSha256: state.lastSeededCaCertSha256 }
        : {}),
      ...(state.seededSkills && typeof state.seededSkills === "object"
        ? { seededSkills: state.seededSkills }
        : {}),
      ...(typeof state.lastLegacyPromptKey === "string" && state.lastLegacyPromptKey
        ? { lastLegacyPromptKey: state.lastLegacyPromptKey }
        : {}),
      ...(typeof state.lastAppVersion === "string" && state.lastAppVersion
        ? { lastAppVersion: state.lastAppVersion }
        : {}),
      ...(typeof state.starUpgradePromptedVersion === "string" &&
      state.starUpgradePromptedVersion
        ? { starUpgradePromptedVersion: state.starUpgradePromptedVersion }
        : {}),
      ...(state.starMemoryPrompted === true ? { starMemoryPrompted: true } : {}),
      ...(typeof state.starMemoryPromptedAt === "string"
        ? { starMemoryPromptedAt: state.starMemoryPromptedAt }
        : {}),
    };
  } catch {
    return {};
  }
}

export function saveSeedState(
  userDataDir: string,
  state: AgentSeedState,
  platform: NodeJS.Platform = process.platform,
): void {
  fs.mkdirSync(userDataDir, { recursive: true });
  const targetPath = path.join(userDataDir, SEED_STATE_FILENAME);
  const tempPath = path.join(
    userDataDir,
    `.${SEED_STATE_FILENAME}.${process.pid}-${Date.now()}-${randomSuffix()}.tmp`,
  );
  const payload = `${JSON.stringify(state, null, 2)}\n`;
  try {
    fs.writeFileSync(tempPath, payload, { encoding: "utf8", mode: 0o600 });
    if (platform !== "win32") fs.chmodSync(tempPath, 0o600);
    const renamed = renameOverExisting(tempPath, targetPath, platform);
    if (!renamed.ok) throw new Error(renamed.error);
  } catch (error) {
    fs.rmSync(tempPath, { force: true });
    throw error;
  }
}

export interface SeedBundledCliAndSkillsOptions extends FsLike {
  resourcesDir: string;
  userDataDir: string;
  ensurePath?: boolean;
  forceReplaceCli?: boolean;
  forceReplaceSkills?: boolean;
  forceReplaceCaCert?: boolean;
  serverUrl?: string | null;
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: Env;
  applicationsDir?: string;
  appDataDir?: string;
  localAppDataDir?: string;
  execFileSync?: ExecFileSyncFn;
  /** Shell-owned skill roots such as Managed Star and an attached HelixHelm. */
  extraTargets?: readonly ExtraAgentSkillTarget[];
}

function emptyCounts(): SeedCounts {
  return {
    installed: 0,
    updated: 0,
    upToDate: 0,
    skippedSymlink: 0,
    skippedUserManaged: 0,
    skippedUserModified: 0,
    errors: 0,
  };
}

function tally(counts: SeedCounts, result: SeedSkillResult): void {
  switch (result.status) {
    case "installed":
      counts.installed += 1;
      break;
    case "updated":
      counts.updated += 1;
      break;
    case "up_to_date":
      counts.upToDate += 1;
      break;
    case "skipped_symlink":
      counts.skippedSymlink += 1;
      break;
    case "skipped_user_managed":
      counts.skippedUserManaged += 1;
      break;
    case "skipped_user_modified":
      counts.skippedUserModified += 1;
      break;
    default:
      counts.errors += 1;
      break;
  }
}

/**
 * Seeds every bundled CLI/skill into the current machine and persists what it
 * did. Never throws for an ordinary filesystem condition; callers get a
 * structured report they can format into a dialog.
 */
export function seedBundledCliAndSkills(
  options: SeedBundledCliAndSkillsOptions,
): SeedRunReport {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const ensurePath = options.ensurePath ?? true;

  const unavailable = (error?: string): SeedRunReport => ({
    available: false,
    appVersion: "",
    previousAppVersion: null,
    appVersionChanged: false,
    cli: null,
    path: null,
    skills: [],
    caCert: null,
    cliConfig: null,
    herdrCore: null,
    counts: emptyCounts(),
    ...(error ? { error } : {}),
  });

  const read = readBundleManifest(options.resourcesDir);
  const manifest = read.manifest;
  if (!manifest) return unavailable(read.error);

  const state = loadSeedState(options.userDataDir);
  const previousAppVersion =
    typeof state.lastAppVersion === "string" && state.lastAppVersion
      ? state.lastAppVersion
      : null;
  const appVersionChanged =
    previousAppVersion !== null && previousAppVersion !== manifest.appVersion;

  let cli: SeedCliResult | null = null;
  if (manifest.cli) {
    const cliSource = resolveInside(options.resourcesDir, manifest.cli.relativePath);
    if (!cliSource) {
      return unavailable("Bundle manifest references a path outside the resources directory");
    }
    cli = seedCliBinary({
      sourcePath: cliSource,
      ...(manifest.cli.sha256 ? { bundledSha256: manifest.cli.sha256 } : {}),
      state,
      forceReplace: options.forceReplaceCli ?? false,
      platform,
      homeDir,
      ...(options.localAppDataDir
        ? { localAppDataDir: options.localAppDataDir }
        : {}),
    });
    cli.version = manifest.cli.version;
    if (
      cli.sha256 &&
      (cli.status === "installed" ||
        cli.status === "updated" ||
        cli.status === "up_to_date")
    ) {
      state.lastSeededCliSha256 = cli.sha256;
    }
  }

  let herdrCore: SeedCliResult | null = null;
  if (manifest.herdrCore) {
    const hcSource = resolveInside(options.resourcesDir, manifest.herdrCore.relativePath);
    if (!hcSource) {
      return unavailable("Bundle manifest references a path outside the resources directory");
    }
    herdrCore = seedCliBinary({
      sourcePath: hcSource,
      ...(manifest.herdrCore.sha256 ? { bundledSha256: manifest.herdrCore.sha256 } : {}),
      state,
      binaryName: "hc",
      previouslySeededSha256: state.lastSeededHcSha256,
      forceReplace: options.forceReplaceCli ?? false,
      platform,
      homeDir,
      ...(options.localAppDataDir
        ? { localAppDataDir: options.localAppDataDir }
        : {}),
    });
    herdrCore.version = manifest.herdrCore.version;
    if (
      herdrCore.sha256 &&
      (herdrCore.status === "installed" ||
        herdrCore.status === "updated" ||
        herdrCore.status === "up_to_date")
    ) {
      state.lastSeededHcSha256 = herdrCore.sha256;
    }
  }

  let pathResult: EnsureCliPathResult | null = null;
  if (cli) {
    if (ensurePath) {
      pathResult = ensureCliOnPath({
        binDir: path.dirname(cli.targetPath),
        platform,
        homeDir,
        env,
        state,
        ...(options.existsSync ? { existsSync: options.existsSync } : {}),
        ...(options.execFileSync ? { execFileSync: options.execFileSync } : {}),
      });
      if (pathResult.status === "added") state.pathConfiguredOnce = true;
    } else {
      const inspection = inspectCliPath({
        binDir: path.dirname(cli.targetPath),
        platform,
        homeDir,
        env,
        ...(options.existsSync ? { existsSync: options.existsSync } : {}),
        ...(options.execFileSync ? { execFileSync: options.execFileSync } : {}),
      });
      pathResult = {
        status: inspection.inCurrentPath
          ? "already_in_path"
          : inspection.inShellProfile
            ? "already_in_profile"
            : "not_configured",
        shadowedBy: inspection.shadowedBy,
      };
    }
  }

  const counts = emptyCounts();
  const skillResults: SeedSkillTargetResult[] = [];

  for (const skill of manifest.skills) {
    const sourceDir = resolveInside(options.resourcesDir, skill.relativePath);
    if (!sourceDir) continue;

    const targets = detectAgentSkillTargets({
      homeDir,
      platform,
      env,
      skillName: skill.name,
      ...(options.applicationsDir
        ? { applicationsDir: options.applicationsDir }
        : {}),
      ...(options.appDataDir ? { appDataDir: options.appDataDir } : {}),
      ...(options.localAppDataDir
        ? { localAppDataDir: options.localAppDataDir }
        : {}),
      ...(options.existsSync ? { existsSync: options.existsSync } : {}),
      ...(options.realpathSync ? { realpathSync: options.realpathSync } : {}),
      ...(options.extraTargets ? { extraTargets: options.extraTargets } : {}),
    });

    for (const target of targets) {
      const result = seedSkillToTarget({
        sourceDir,
        bundledSha256: skill.sha256,
        appVersion: manifest.appVersion,
        target,
        forceReplace: options.forceReplaceSkills ?? false,
      });
      tally(counts, result);
      skillResults.push({ target, result });
      if (result.status === "installed" || result.status === "updated") {
        state.seededSkills = {
          ...(state.seededSkills ?? {}),
          [target.id]: skill.sha256,
        };
      }
    }
  }

  let caCert: SeedCaCertResult | null = null;
  if (manifest.caCert) {
    const caSource = resolveInside(options.resourcesDir, manifest.caCert.relativePath);
    if (!caSource) {
      return unavailable("Bundle manifest references a path outside the resources directory");
    }
    caCert = seedCaCert({
      sourcePath: caSource,
      bundledSha256: manifest.caCert.sha256,
      state,
      forceReplace: options.forceReplaceCaCert ?? false,
      platform,
      homeDir,
    });
    if (
      caCert.sha256 &&
      (caCert.status === "installed" ||
        caCert.status === "updated" ||
        caCert.status === "up_to_date")
    ) {
      state.lastSeededCaCertSha256 = caCert.sha256;
    }
  }

  const usableCaCertPath =
    caCert &&
    (caCert.status === "installed" ||
      caCert.status === "updated" ||
      caCert.status === "up_to_date")
      ? caCert.targetPath
      : null;

  let cliConfig: SeedCliConfigResult | null = null;
  if ((options.serverUrl ?? "").trim() || usableCaCertPath) {
    cliConfig = seedCliConfig({
      serverUrl: options.serverUrl,
      caCertPath: usableCaCertPath,
      platform,
      homeDir,
    });
  }

  state.updatedAt = new Date().toISOString();
  state.lastAppVersion = manifest.appVersion;
  try {
    saveSeedState(options.userDataDir, state, platform);
  } catch {
    // A read-only user-data directory must not fail the whole seed run.
  }

  return {
    available: true,
    appVersion: manifest.appVersion,
    previousAppVersion,
    appVersionChanged,
    cli,
    path: pathResult,
    skills: skillResults,
    caCert,
    cliConfig,
    herdrCore,
    counts,
  };
}

function cliStatusLabel(status: CliSeedStatus): string {
  switch (status) {
    case "installed":
      return "installed";
    case "updated":
      return "updated";
    case "up_to_date":
      return "up to date";
    case "skipped_symlink":
      return "skipped (managed by a symlink)";
    case "skipped_user_managed":
      return "skipped (custom install)";
    case "unavailable":
      return "not bundled";
    default:
      return "failed";
  }
}

function pathStatusLabel(status: PathConfigStatus): string {
  switch (status) {
    case "already_in_path":
      return "already on PATH";
    case "already_in_profile":
      return "already in your shell profile";
    case "added":
      return "added to your shell profile";
    case "not_configured":
      return "not on PATH";
    case "skipped_previously_configured":
      return "previously configured";
    case "disabled":
      return "disabled by BAYCLAW_NO_PATH_UPDATE";
    default:
      return "failed";
  }
}

function caCertStatusLabel(status: CaCertSeedStatus): string {
  switch (status) {
    case "installed":
      return "installed";
    case "updated":
      return "updated";
    case "up_to_date":
      return "up to date";
    case "skipped_symlink":
      return "skipped (managed by a symlink)";
    case "skipped_user_managed":
      return "skipped (custom file)";
    default:
      return "failed";
  }
}

function cliConfigStatusLabel(status: CliConfigSeedStatus): string {
  switch (status) {
    case "installed":
      return "initialized";
    case "updated":
      return "updated";
    case "up_to_date":
      return "up to date";
    case "skipped_symlink":
      return "skipped (managed by a symlink)";
    case "skipped_other_server":
      return "skipped (other server)";
    default:
      return "failed";
  }
}

/** Builds a compact, scannable dialog summary from a seed report. */
export function formatSeedSummary(
  report: SeedRunReport,
  platform: NodeJS.Platform = process.platform,
): SeedSummary {
  if (!report.available) {
    return {
      message: "No bundled CLI or agent skills were found.",
      detail:
        report.error && report.error !== "No bundle manifest"
          ? report.error
          : "This development build does not contain the bundled multica CLI or multica-cli skill. Package the app to test distribution.",
      hasSkippedCustom: false,
      needsPathSetup: false,
      hasShadowing: false,
    };
  }

  const hasSkippedCustom =
    report.cli?.status === "skipped_user_managed" ||
    report.caCert?.status === "skipped_user_managed" ||
    report.skills.some(
      (entry) =>
        entry.result.status === "skipped_user_managed" ||
        entry.result.status === "skipped_user_modified",
    );

  const needsPathSetup =
    report.path?.status === "not_configured" ||
    report.path?.status === "skipped_previously_configured";

  const lines: string[] = [];
  if (report.cli) {
    const version = report.cli.version ? ` ${report.cli.version}` : "";
    const cliErr =
      report.cli.status === "error" && report.cli.error
        ? ` (${report.cli.error})`
        : "";
    lines.push(
      `CLI: multica${version} — ${cliStatusLabel(report.cli.status)}${cliErr}`,
    );
    if (report.cli.targetPath) {
      lines.push(`Location: ${report.cli.targetPath}`);
    }
  } else {
    lines.push("CLI: not bundled in this build.");
  }

  if (report.path) {
    const shadow = report.path.shadowedBy
      ? ` (shadowed by ${report.path.shadowedBy})`
      : "";
    const pathErr =
      report.path.status === "error" && report.path.error
        ? ` (${report.path.error})`
        : "";
    lines.push(`PATH: ${pathStatusLabel(report.path.status)}${pathErr}${shadow}`);
    if (report.path.shadowedBy) {
      lines.push(formatShadowHint(report.path.shadowedBy, platform));
    }
  }

  if (report.caCert) {
    const caErr =
      report.caCert.status === "error" && report.caCert.error
        ? ` (${report.caCert.error})`
        : "";
    lines.push(
      `CA certificate: ${caCertStatusLabel(report.caCert.status)}${caErr}`,
    );
    lines.push(`Location: ${report.caCert.targetPath}`);
  }

  if (report.cliConfig) {
    const fields = report.cliConfig.updatedFields?.length
      ? ` (${report.cliConfig.updatedFields.join(", ")})`
      : "";
    const configErr =
      report.cliConfig.status === "error" && report.cliConfig.error
        ? ` (${report.cliConfig.error})`
        : "";
    lines.push(
      `CLI config: ${cliConfigStatusLabel(report.cliConfig.status)}${fields}${configErr}`,
    );
    lines.push(`Location: ${report.cliConfig.targetPath}`);
  }

  const { counts } = report;
  const total = report.skills.length;
  const changed = counts.installed + counts.updated;
  const skipped =
    counts.skippedSymlink + counts.skippedUserManaged + counts.skippedUserModified;
  lines.push(
    `Agent skills: ${changed} changed, ${counts.upToDate} up to date, ${skipped} skipped${
      counts.errors > 0 ? `, ${counts.errors} failed` : ""
    } across ${total} target${total === 1 ? "" : "s"}.`,
  );

  const group = (status: SkillSeedStatus) =>
    report.skills
      .filter((entry) => entry.result.status === status)
      .map((entry) => entry.target.label);

  const changedAgents = [...group("installed"), ...group("updated")];
  if (changedAgents.length > 0) {
    lines.push(`Changed: ${changedAgents.join(", ")}.`);
  }
  const customAgents = [...group("skipped_user_managed"), ...group("skipped_user_modified")];
  if (customAgents.length > 0) {
    lines.push(`Left untouched: ${customAgents.join(", ")}.`);
  }
  const symlinkAgents = group("skipped_symlink");
  if (symlinkAgents.length > 0) {
    lines.push(`Symlink-managed (not touched): ${symlinkAgents.join(", ")}.`);
  }
  const failedAgents = report.skills
    .filter((entry) => entry.result.status === "error")
    .map((entry) =>
      entry.result.error
        ? `${entry.target.label} (${entry.result.error})`
        : entry.target.label,
    );
  if (failedAgents.length > 0) {
    lines.push(`Failed: ${failedAgents.join(", ")}.`);
  }

  const caOrConfigChanged =
    report.caCert?.status === "installed" ||
    report.caCert?.status === "updated" ||
    report.cliConfig?.status === "installed" ||
    report.cliConfig?.status === "updated";

  let message: string;
  if (hasSkippedCustom) {
    message = "BayClaw CLI & agent skills synced; custom items were left untouched.";
  } else if (
    counts.errors > 0 ||
    report.cli?.status === "error" ||
    report.caCert?.status === "error" ||
    report.cliConfig?.status === "error"
  ) {
    message = "BayClaw CLI & agent skills sync finished with errors.";
  } else if (changed === 0 && !caOrConfigChanged && counts.skippedSymlink === 0) {
    message = "BayClaw CLI & agent skills are up to date.";
  } else {
    message = "BayClaw CLI & agent skills are ready.";
  }

  return {
    message,
    detail: lines.join("\n"),
    hasSkippedCustom,
    needsPathSetup,
    hasShadowing: Boolean(report.path?.shadowedBy),
  };
}
