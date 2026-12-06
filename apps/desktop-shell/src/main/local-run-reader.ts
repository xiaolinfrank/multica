import { lstatSync, realpathSync, type Stats } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { LocalRunArtifactEntry, LocalRunSpecResult } from "../shared/types";

export const RUN_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
export const DEFAULT_SPEC_MAX_BYTES = 65_536;
export const MAX_RUN_ARTIFACTS = 50;

/** Strict identifier guard for `~/.bayclaw/runs/<runId>/`. */
export function isValidRunId(runId: string): boolean {
  if (typeof runId !== "string" || !runId) return false;
  if (
    runId.includes("\0") ||
    runId.includes("/") ||
    runId.includes("\\") ||
    runId.includes("..")
  ) {
    return false;
  }
  return RUN_ID_PATTERN.test(runId);
}

/** Returns the runs root directory `~/.bayclaw/runs`. */
export function resolveRunsRoot(homeDir?: string): string {
  return join(homeDir ?? homedir(), ".bayclaw", "runs");
}

/** Returns `~/.bayclaw/runs/<runId>` only when `runId` is valid and stays within the runs root. */
export function resolveRunDir(runId: string, homeDir?: string): string | null {
  if (!isValidRunId(runId)) return null;
  const runsRoot = resolve(resolveRunsRoot(homeDir));
  const candidate = resolve(runsRoot, runId);
  const rel = relative(runsRoot, candidate);
  if (!rel || rel.startsWith("..") || isAbsolute(rel) || rel.includes(sep)) {
    return null;
  }
  return join(resolveRunsRoot(homeDir), runId);
}

function safeLstat(targetPath: string): { stat: Stats | null; missing: boolean } {
  try {
    return { stat: lstatSync(targetPath), missing: false };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { stat: null, missing: true };
    }
    return { stat: null, missing: false };
  }
}

async function readBoundedUtf8File(
  filePath: string,
  maxBytes: number,
): Promise<{ content: string; truncated: boolean }> {
  const limit = Math.max(1, Math.floor(maxBytes));
  const handle = await open(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(limit + 1);
    let total = 0;
    while (total < limit + 1) {
      const { bytesRead } = await handle.read(
        buffer,
        total,
        limit + 1 - total,
        total,
      );
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    const truncated = total > limit;
    const slice = buffer.subarray(0, truncated ? limit : total);
    return { content: slice.toString("utf8"), truncated };
  } finally {
    await handle.close();
  }
}

/**
 * Safely checks whether an existing absolute path's resolved realpath stays
 * inside `~/.bayclaw/runs`. Returns `false` if the runs root does not exist or
 * if any symlink escapes the root.
 */
export function isPathWithinRunsRoot(
  targetPath: string,
  homeDir?: string,
): boolean {
  if (typeof targetPath !== "string" || !isAbsolute(targetPath)) return false;
  try {
    const rootReal = realpathSync(resolveRunsRoot(homeDir));
    const targetReal = realpathSync(targetPath);
    if (targetReal === rootReal) return true;
    const rel = relative(rootReal, targetReal);
    return Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel);
  } catch {
    return false;
  }
}

/**
 * Security-hardened reader for `~/.bayclaw/runs/<runId>/spec.md` and top-level
 * run artifacts. Refuses symlinks at every ancestor segment and never throws on
 * missing files or directories.
 */
export async function readLocalRunSpec(
  runId: string,
  options?: { homeDir?: string; maxBytes?: number },
): Promise<LocalRunSpecResult> {
  const home = options?.homeDir ?? homedir();
  const maxBytes =
    typeof options?.maxBytes === "number" &&
    Number.isFinite(options.maxBytes) &&
    options.maxBytes > 0
      ? Math.floor(options.maxBytes)
      : DEFAULT_SPEC_MAX_BYTES;

  const runDir = resolveRunDir(runId, home);
  if (!runDir) {
    return {
      ok: false,
      runId: typeof runId === "string" ? runId : "",
      runDir: "",
      specExists: false,
      specPath: "",
      specContent: "",
      artifacts: [],
      error: "Invalid runId.",
    };
  }

  const specPath = join(runDir, "spec.md");
  const segments = [
    join(home, ".bayclaw"),
    join(home, ".bayclaw", "runs"),
    runDir,
  ];

  for (const segment of segments) {
    const { stat, missing } = safeLstat(segment);
    if (missing) {
      return {
        ok: true,
        runId,
        runDir,
        specExists: false,
        specPath,
        specContent: "",
        artifacts: [],
      };
    }
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
      return {
        ok: false,
        runId,
        runDir,
        specExists: false,
        specPath,
        specContent: "",
        artifacts: [],
        error: "Refusing symlink or non-directory run path.",
      };
    }
  }

  let specExists = false;
  let specContent = "";
  let truncated: boolean | undefined;

  const specInfo = safeLstat(specPath);
  if (!specInfo.missing) {
    if (!specInfo.stat || specInfo.stat.isSymbolicLink() || !specInfo.stat.isFile()) {
      return {
        ok: false,
        runId,
        runDir,
        specExists: false,
        specPath,
        specContent: "",
        artifacts: [],
        error: "Refusing symlink or non-file spec.md.",
      };
    }
    try {
      const read = await readBoundedUtf8File(specPath, maxBytes);
      specExists = true;
      specContent = read.content;
      if (read.truncated) truncated = true;
    } catch (error) {
      return {
        ok: false,
        runId,
        runDir,
        specExists: false,
        specPath,
        specContent: "",
        artifacts: [],
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  const artifacts: LocalRunArtifactEntry[] = [];
  try {
    const names = await readdir(runDir);
    for (const name of names) {
      if (!name || name.startsWith(".")) continue;
      const entryPath = join(runDir, name);
      const entryInfo = safeLstat(entryPath);
      if (!entryInfo.stat || entryInfo.stat.isSymbolicLink()) continue;
      const isDirectory = entryInfo.stat.isDirectory();
      if (!isDirectory && !entryInfo.stat.isFile()) continue;
      artifacts.push({
        name,
        path: entryPath,
        size: isDirectory ? 0 : entryInfo.stat.size,
        isDirectory,
        updatedAt: entryInfo.stat.mtime.toISOString(),
      });
    }
  } catch {
    // Return spec content even if listing artifacts fails.
  }

  artifacts.sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  return {
    ok: true,
    runId,
    runDir,
    specExists,
    specPath,
    specContent,
    ...(truncated ? { truncated } : {}),
    artifacts: artifacts.slice(0, MAX_RUN_ARTIFACTS),
  };
}
