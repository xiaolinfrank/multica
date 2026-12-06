// @vitest-environment node
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  isPathWithinRunsRoot,
  isValidRunId,
  readLocalRunSpec,
  resolveRunDir,
} from "./local-run-reader";

describe("isValidRunId & resolveRunDir", () => {
  it("accepts clean run IDs and rejects traversal or invalid characters", () => {
    expect(isValidRunId("run-123")).toBe(true);
    expect(isValidRunId("manual-opencode_1.2")).toBe(true);
    expect(isValidRunId("A".repeat(64))).toBe(true);

    expect(isValidRunId("")).toBe(false);
    expect(isValidRunId("A".repeat(65))).toBe(false);
    expect(isValidRunId(".hidden")).toBe(false);
    expect(isValidRunId("..")).toBe(false);
    expect(isValidRunId("a..b")).toBe(false);
    expect(isValidRunId("foo/bar")).toBe(false);
    expect(isValidRunId("foo\\bar")).toBe(false);
    expect(isValidRunId("foo\0bar")).toBe(false);
    expect(isValidRunId("bad space")).toBe(false);
  });

  it("resolves valid run directories under ~/.bayclaw/runs", () => {
    expect(resolveRunDir("run-1", "/tmp/home")).toBe(
      join("/tmp/home", ".bayclaw", "runs", "run-1"),
    );
    expect(resolveRunDir("../etc", "/tmp/home")).toBeNull();
  });
});

describe("readLocalRunSpec", () => {
  it("returns missing state without throwing when run directory does not exist", async () => {
    const home = await mkdtemp(join(tmpdir(), "bayclaw-run-missing-"));
    try {
      const result = await readLocalRunSpec("run-404", { homeDir: home });
      expect(result).toEqual({
        ok: true,
        runId: "run-404",
        runDir: join(home, ".bayclaw", "runs", "run-404"),
        specExists: false,
        specPath: join(home, ".bayclaw", "runs", "run-404", "spec.md"),
        specContent: "",
        artifacts: [],
      });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("reads spec.md, truncates large files, sorts artifacts directories-first, and skips hidden/symlink entries", async () => {
    const home = await mkdtemp(join(tmpdir(), "bayclaw-run-read-"));
    try {
      const runDir = join(home, ".bayclaw", "runs", "run-alpha");
      await mkdir(join(runDir, "z-dir"), { recursive: true });
      await mkdir(join(runDir, "a-dir"), { recursive: true });
      await writeFile(join(runDir, "spec.md"), "0123456789ABCDEF", "utf8");
      await writeFile(join(runDir, "report.md"), "hello", "utf8");
      await writeFile(join(runDir, ".secret"), "hidden", "utf8");
      await writeFile(join(home, "outside.txt"), "outside", "utf8");
      await symlink(join(home, "outside.txt"), join(runDir, "link.txt"));

      const result = await readLocalRunSpec("run-alpha", {
        homeDir: home,
        maxBytes: 10,
      });
      expect(result.ok).toBe(true);
      expect(result.specExists).toBe(true);
      expect(result.specContent).toBe("0123456789");
      expect(result.truncated).toBe(true);
      expect(result.artifacts.map((a) => `${a.isDirectory ? "d:" : "f:"}${a.name}`)).toEqual([
        "d:a-dir",
        "d:z-dir",
        "f:report.md",
        "f:spec.md",
      ]);
      expect(isPathWithinRunsRoot(join(runDir, "report.md"), home)).toBe(true);
      expect(isPathWithinRunsRoot(join(home, "outside.txt"), home)).toBe(false);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("refuses symlinked run directory and symlinked spec.md", async () => {
    const home = await mkdtemp(join(tmpdir(), "bayclaw-run-sym-"));
    try {
      const runsRoot = join(home, ".bayclaw", "runs");
      await mkdir(runsRoot, { recursive: true });
      const outside = join(home, "outside-dir");
      await mkdir(outside, { recursive: true });
      await writeFile(join(outside, "spec.md"), "secret", "utf8");
      await symlink(outside, join(runsRoot, "sym-run"));

      const resDir = await readLocalRunSpec("sym-run", { homeDir: home });
      expect(resDir.ok).toBe(false);
      expect(resDir.specContent).toBe("");

      const realRun = join(runsRoot, "real-run");
      await mkdir(realRun, { recursive: true });
      await symlink(join(outside, "spec.md"), join(realRun, "spec.md"));
      const resSpec = await readLocalRunSpec("real-run", { homeDir: home });
      expect(resSpec.ok).toBe(false);
      expect(resSpec.specContent).toBe("");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("rejects invalid runId cleanly", async () => {
    const res = await readLocalRunSpec("../escape");
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/Invalid runId/);
  });

  it("caps artifact listing at 50 entries", async () => {
    const home = await mkdtemp(join(tmpdir(), "bayclaw-run-cap-"));
    try {
      const runDir = join(home, ".bayclaw", "runs", "run-many");
      await mkdir(runDir, { recursive: true });
      await Promise.all(
        Array.from({ length: 60 }, (_, idx) =>
          writeFile(join(runDir, `file-${String(idx).padStart(2, "0")}.txt`), "x"),
        ),
      );
      const res = await readLocalRunSpec("run-many", { homeDir: home });
      expect(res.ok).toBe(true);
      expect(res.artifacts).toHaveLength(50);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
