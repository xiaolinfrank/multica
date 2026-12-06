// @vitest-environment node
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computeDirectorySha256 as runtimeDirectorySha256,
  readBundleManifest,
} from "./agent-seeder";

const requireFromHere = createRequire(
  path.join(__dirname, "bundle-cli-and-skills.test.ts"),
);
const bundler = requireFromHere("../../scripts/bundle-cli-and-skills.cjs") as {
  resolveGoTarget: (
    platform: string,
    arch: string | number,
  ) => { goos: string; archName: string; goarch: string };
  binaryNameForPlatform: (platform: string) => string;
  collectSkillFiles: (skillDir: string) => string[];
  computeDirectorySha256: (dirPath: string) => string;
  computeFileSha256: (filePath: string) => string;
  deriveCliBuildMeta: (options: {
    repoRoot: string;
    execFileSync?: unknown;
  }) => { version: string; commit: string; buildCommit: string; date: string };
  buildCliBinary: (options: Record<string, unknown>) => string;
  hcBinaryNameForPlatform: (platform: string) => string;
  resolveHcBinarySource: (options: {
    shellRoot: string;
    env: Record<string, string | undefined>;
    platform: string;
    archName: string;
  }) => { sourcePath: string; version: string; commit: string } | null;
  bundleSkillTree: (options: {
    sourceDir: string;
    targetDir: string;
  }) => { sha256: string; fileCount: number };
  bundleCliAndSkills: (
    context: unknown,
    options?: Record<string, unknown>,
  ) => Promise<{
    schemaVersion: 1;
    appVersion: string;
    cli: {
      relativePath: string;
      version: string;
      commit: string;
      sha256: string;
      platform: string;
      arch: string;
    } | null;
    skills: Array<{
      name: string;
      relativePath: string;
      sha256: string;
      fileCount: number;
    }>;
    caCert?: {
      relativePath: string;
      sha256: string;
      certificateCount: number;
    } | null;
    herdrCore?: {
      relativePath: string;
      version: string;
      commit: string;
      platform: string;
      arch: string;
    };
    netd?: {
      relativePath: string;
      version: string;
      commit: string;
      platform: string;
      arch: string;
    };
  }>;
  netdBinaryNameForPlatform: (platform: string) => string;
  buildNetdBinary: (options: Record<string, unknown>) => string;
};

const PACKAGE_ROOT = path.resolve(__dirname, "..", "..");
const REAL_SKILL_DIR = path.join(PACKAGE_ROOT, "assets", "skills", "multica-cli");

const tempDirs: string[] = [];
function makeTempDir(prefix = "bayclaw-bundle-cli-"): string {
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

function makeSkillTree(root: string): void {
  writeFile(root, "SKILL.md", "# Skill\n");
  writeFile(root, "agents/openai.yaml", "name: multica-cli\n");
  writeFile(root, "references/one.md", "# One\n");
}

describe("resolveGoTarget", () => {
  it("maps darwin arm64 and x64", () => {
    expect(bundler.resolveGoTarget("darwin", 3)).toEqual({
      goos: "darwin",
      archName: "arm64",
      goarch: "arm64",
    });
    expect(bundler.resolveGoTarget("darwin", "x64")).toEqual({
      goos: "darwin",
      archName: "x64",
      goarch: "amd64",
    });
    expect(bundler.resolveGoTarget("darwin", 1)).toEqual({
      goos: "darwin",
      archName: "x64",
      goarch: "amd64",
    });
  });

  it("maps win32 and linux", () => {
    expect(bundler.resolveGoTarget("win32", 1)).toEqual({
      goos: "windows",
      archName: "x64",
      goarch: "amd64",
    });
    expect(bundler.resolveGoTarget("linux", "arm64")).toEqual({
      goos: "linux",
      archName: "arm64",
      goarch: "arm64",
    });
  });

  it("throws for unsupported platforms and architectures", () => {
    expect(() => bundler.resolveGoTarget("freebsd", "x64")).toThrow(
      /Unsupported desktop-shell platform/,
    );
    expect(() => bundler.resolveGoTarget("darwin", "mips")).toThrow(
      /Unsupported desktop-shell architecture/,
    );
  });
});

describe("binaryNameForPlatform", () => {
  it("uses multica.exe only on Windows", () => {
    expect(bundler.binaryNameForPlatform("win32")).toBe("multica.exe");
    expect(bundler.binaryNameForPlatform("darwin")).toBe("multica");
    expect(bundler.binaryNameForPlatform("linux")).toBe("multica");
  });
});

describe("collectSkillFiles and computeDirectorySha256", () => {
  it("returns sorted POSIX relative paths and ignores junk files", () => {
    const root = makeTempDir();
    writeFile(root, "SKILL.md", "# Skill\n");
    writeFile(root, "z/last.md", "last\n");
    writeFile(root, "a/first.md", "first\n");
    writeFile(root, ".DS_Store", "junk");
    writeFile(root, "Thumbs.db", "junk");
    writeFile(root, ".bayclaw-managed.json", "{}");

    expect(bundler.collectSkillFiles(root)).toEqual([
      "SKILL.md",
      "a/first.md",
      "z/last.md",
    ]);
  });

  it("is deterministic, ignores junk, and changes with content or names", () => {
    const root = makeTempDir();
    makeSkillTree(root);
    const first = bundler.computeDirectorySha256(root);

    writeFile(root, ".DS_Store", "junk");
    writeFile(root, ".bayclaw-managed.json", '{"managedBy":"x"}');
    expect(bundler.computeDirectorySha256(root)).toBe(first);

    writeFile(root, "references/one.md", "# One changed\n");
    const changed = bundler.computeDirectorySha256(root);
    expect(changed).not.toBe(first);

    fs.renameSync(
      path.join(root, "references", "one.md"),
      path.join(root, "references", "renamed.md"),
    );
    expect(bundler.computeDirectorySha256(root)).not.toBe(changed);
  });

  it("rejects symlinks in the source tree", () => {
    const root = makeTempDir();
    makeSkillTree(root);
    fs.symlinkSync(
      path.join(root, "SKILL.md"),
      path.join(root, "references", "linked.md"),
    );
    expect(() => bundler.collectSkillFiles(root)).toThrow(/symlink/);
  });

  it("matches the runtime seeder's directory digest", () => {
    const root = makeTempDir();
    makeSkillTree(root);
    writeFile(root, "nested/deep/file.md", "deep\n");

    expect(bundler.computeDirectorySha256(root)).toBe(
      runtimeDirectorySha256(root),
    );

    const realSkill = bundler.computeDirectorySha256(REAL_SKILL_DIR);
    expect(realSkill).toBe(runtimeDirectorySha256(REAL_SKILL_DIR));
    expect(realSkill).toMatch(/^[0-9a-f]{64}$/);
  });

  it("computes the file digest the runtime CLI installer compares", () => {
    const root = makeTempDir();
    const file = writeFile(root, "multica", "binary-bytes");
    expect(bundler.computeFileSha256(file)).toBe(
      crypto.createHash("sha256").update("binary-bytes").digest("hex"),
    );
  });
});

describe("bundleSkillTree", () => {
  it("copies nested files and reports the resulting digest", () => {
    const source = makeTempDir();
    const target = makeTempDir();
    makeSkillTree(source);

    const result = bundler.bundleSkillTree({ sourceDir: source, targetDir: target });
    expect(result.fileCount).toBe(3);
    expect(result.sha256).toBe(bundler.computeDirectorySha256(source));
    expect(
      fs.readFileSync(path.join(target, "references", "one.md"), "utf8"),
    ).toBe("# One\n");
  });

  it("fails when SKILL.md is missing", () => {
    const source = makeTempDir();
    writeFile(source, "references/one.md", "# One\n");
    expect(() =>
      bundler.bundleSkillTree({ sourceDir: source, targetDir: makeTempDir() }),
    ).toThrow(/SKILL.md/);
  });
});

describe("deriveCliBuildMeta and buildCliBinary", () => {
  it("trims git output and falls back when commands fail", () => {
    const execFileSync = vi.fn((_file: string, args: string[]) => {
      if (args.includes("describe")) return " v0.4.19-bayclaw.1 \n";
      if (args.includes("--short")) return "abc1234\n";
      if (args.includes("HEAD")) return "abcdef0123456789\n";
      return "";
    });
    const meta = bundler.deriveCliBuildMeta({
      repoRoot: "/repo",
      execFileSync,
    });
    expect(meta.version).toBe("v0.4.19-bayclaw.1");
    expect(meta.commit).toBe("abc1234");
    expect(meta.buildCommit).toBe("abcdef0123456789");
    expect(meta.date).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  });

  it("falls back to dev/unknown when git is unavailable", () => {
    const meta = bundler.deriveCliBuildMeta({
      repoRoot: "/repo",
      execFileSync: () => {
        throw new Error("git missing");
      },
    });
    expect(meta.version).toBe("dev");
    expect(meta.commit).toBe("unknown");
    expect(meta.buildCommit).toBe("unknown");
  });

  it("passes Makefile ldflags and a cross-compile environment to go build", () => {
    const root = makeTempDir();
    const outputPath = path.join(root, "bin", "multica");
    const execFileSync = vi.fn();
    const meta = {
      version: "v1.0.0",
      commit: "abc1234",
      buildCommit: "abcdef",
      date: "2026-01-01T00:00:00Z",
    };

    bundler.buildCliBinary({
      repoRoot: root,
      goos: "darwin",
      goarch: "arm64",
      outputPath,
      meta,
      execFileSync,
      env: { PATH: "/usr/bin" },
    });

    expect(fs.existsSync(path.dirname(outputPath))).toBe(true);
    const [file, args, options] = execFileSync.mock.calls[0] as [
      string,
      string[],
      { cwd: string; env: Record<string, string> },
    ];
    expect(file).toBe("go");
    expect(args).toContain("./cmd/multica");
    expect(args.join(" ")).toContain("-X main.version=v1.0.0");
    expect(options.cwd).toBe(path.join(root, "server"));
    expect(options.env).toMatchObject({
      CGO_ENABLED: "0",
      GOOS: "darwin",
      GOARCH: "arm64",
      PATH: "/usr/bin",
    });
  });
});

interface PackContext {
  electronPlatformName: string;
  arch: string | number;
  appOutDir: string;
  packager: { appInfo: { version: string; productFilename: string } };
}

function makeContext(dir: string, platform = "linux", arch: string | number = "x64"): PackContext {
  return {
    electronPlatformName: platform,
    arch,
    appOutDir: dir,
    packager: { appInfo: { version: "0.3.0", productFilename: "BayClaw" } },
  };
}

describe("bundleCliAndSkills", () => {
  it("bundles the skill and an explicit prebuilt CLI into a manifest", async () => {
    const appOutDir = makeTempDir();
    const cliSource = writeFile(makeTempDir(), "multica", "#!/bin/sh\necho multica\n");
    const context = makeContext(appOutDir);

    const manifest = await bundler.bundleCliAndSkills(context, {
      env: {
        BAYCLAW_CLI_BINARY_PATH: cliSource,
        BAYCLAW_CLI_VERSION: "v9.9.9-test",
        BAYCLAW_CLI_COMMIT: "deadbee",
      },
      skillSourceDir: REAL_SKILL_DIR,
    });

    const resourcesDir = path.join(appOutDir, "resources");
    const expectedSkillCount = bundler.collectSkillFiles(REAL_SKILL_DIR).length;

    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.appVersion).toBe("0.3.0");
    expect(manifest.cli).toEqual({
      relativePath: "cli/multica",
      version: "v9.9.9-test",
      commit: "deadbee",
      platform: "linux",
      arch: "x64",
    });
    expect(
      bundler.computeFileSha256(path.join(resourcesDir, "cli", "multica")),
    ).toBe(bundler.computeFileSha256(cliSource));
    expect(manifest.skills).toEqual([
      {
        name: "multica-cli",
        relativePath: "skills/multica-cli",
        sha256: runtimeDirectorySha256(path.join(resourcesDir, "skills", "multica-cli")),
        fileCount: expectedSkillCount,
      },
    ]);

    const written = JSON.parse(
      fs.readFileSync(path.join(resourcesDir, "bundle-manifest.json"), "utf8"),
    );
    expect(written).toEqual(manifest);
    expect(fs.statSync(path.join(resourcesDir, "cli", "multica")).mode & 0o777).toBe(
      0o755,
    );
  });

  it("honors BAYCLAW_SKIP_CLI_BUNDLE and still writes the manifest", async () => {
    const appOutDir = makeTempDir();
    const manifest = await bundler.bundleCliAndSkills(makeContext(appOutDir), {
      env: { BAYCLAW_SKIP_CLI_BUNDLE: "1" },
      skillSourceDir: REAL_SKILL_DIR,
    });

    expect(manifest.cli).toBeNull();
    expect(manifest.skills).toHaveLength(1);
    expect(
      fs.existsSync(path.join(appOutDir, "resources", "bundle-manifest.json")),
    ).toBe(true);
  });

  it("fails fast when Go is missing and no binary override is provided", async () => {
    const appOutDir = makeTempDir();
    await expect(
      bundler.bundleCliAndSkills(makeContext(appOutDir), {
        env: {},
        skillSourceDir: REAL_SKILL_DIR,
        execFileSync: () => {
          throw new Error("ENOENT go");
        },
      }),
    ).rejects.toThrow(/Go toolchain/);
  });

  it("bundles a CA certificate and records it in the manifest", async () => {
    const appOutDir = makeTempDir();
    const caFile = path.join(
      path.resolve(__dirname, "..", ".."),
      "src",
      "main",
      "__fixtures__",
      "test-root-ca.pem",
    );
    const normalized = `${fs.readFileSync(caFile, "utf8").trim()}\n`;

    const manifest = await bundler.bundleCliAndSkills(
      makeContext(appOutDir),
      {
        env: {
          BAYCLAW_SKIP_CLI_BUNDLE: "1",
          BAYCLAW_CA_CERT_FILE: caFile,
        },
        skillSourceDir: REAL_SKILL_DIR,
        shellRoot: makeTempDir(),
      },
    );

    const resourcesDir = path.join(appOutDir, "resources");
    const destCaPath = path.join(resourcesDir, "certs", "bayclaw-ca.pem");
    expect(fs.readFileSync(destCaPath, "utf8")).toBe(normalized);
    expect(fs.statSync(destCaPath).mode & 0o777).toBe(0o644);
    expect(manifest.caCert).toEqual({
      relativePath: "certs/bayclaw-ca.pem",
      sha256: crypto.createHash("sha256").update(normalized, "utf8").digest("hex"),
      certificateCount: 1,
    });

    const written = JSON.parse(
      fs.readFileSync(path.join(resourcesDir, "bundle-manifest.json"), "utf8"),
    );
    expect(written.caCert).toEqual(manifest.caCert);
  });

  it("omits caCert from the manifest for a generic build", async () => {
    const appOutDir = makeTempDir();
    const manifest = await bundler.bundleCliAndSkills(makeContext(appOutDir), {
      env: { BAYCLAW_SKIP_CLI_BUNDLE: "1" },
      skillSourceDir: REAL_SKILL_DIR,
      shellRoot: makeTempDir(),
    });

    expect(manifest.caCert).toBeUndefined();
    expect(fs.existsSync(path.join(appOutDir, "resources", "certs"))).toBe(false);
    const written = JSON.parse(
      fs.readFileSync(
        path.join(appOutDir, "resources", "bundle-manifest.json"),
        "utf8",
      ),
    );
    expect(written.caCert).toBeUndefined();
  });

  it("bundles an explicit herdr-core hc binary and records it", async () => {
    const appOutDir = makeTempDir();
    const hcSource = writeFile(makeTempDir(), "hc", "#!/bin/sh\necho hc\n");
    const manifest = await bundler.bundleCliAndSkills(makeContext(appOutDir), {
      env: {
        BAYCLAW_SKIP_CLI_BUNDLE: "1",
        BAYCLAW_HC_BINARY_PATH: hcSource,
        BAYCLAW_HC_VERSION: "0.1.23",
        BAYCLAW_HC_COMMIT: "hcc0ffee",
      },
      skillSourceDir: REAL_SKILL_DIR,
      shellRoot: makeTempDir(),
    });

    const resourcesDir = path.join(appOutDir, "resources");
    const destHc = path.join(resourcesDir, "cli", "hc");
    expect(manifest.herdrCore).toEqual({
      relativePath: "cli/hc",
      version: "0.1.23",
      commit: "hcc0ffee",
      platform: "linux",
      arch: "x64",
    });
    expect(fs.readFileSync(destHc, "utf8")).toBe("#!/bin/sh\necho hc\n");
    expect(fs.statSync(destHc).mode & 0o777).toBe(0o755);
    expect(
      JSON.parse(
        fs.readFileSync(path.join(resourcesDir, "bundle-manifest.json"), "utf8"),
      ).herdrCore,
    ).toEqual(manifest.herdrCore);
  });

  it("bundles a pre-staged vendor hc binary", async () => {
    const appOutDir = makeTempDir();
    const shellRoot = makeTempDir();
    writeFile(shellRoot, "vendor/hc/linux-x64/hc", "staged-hc");
    const manifest = await bundler.bundleCliAndSkills(makeContext(appOutDir), {
      env: { BAYCLAW_SKIP_CLI_BUNDLE: "1" },
      skillSourceDir: REAL_SKILL_DIR,
      shellRoot,
    });
    expect(manifest.herdrCore).toMatchObject({
      relativePath: "cli/hc",
      version: "unknown",
      commit: "unknown",
      platform: "linux",
      arch: "x64",
    });
  });

  it("packages successfully without an hc binary", async () => {
    const appOutDir = makeTempDir();
    const manifest = await bundler.bundleCliAndSkills(makeContext(appOutDir), {
      env: { BAYCLAW_SKIP_CLI_BUNDLE: "1" },
      skillSourceDir: REAL_SKILL_DIR,
      shellRoot: makeTempDir(),
    });
    expect(manifest.herdrCore).toBeUndefined();
    expect(fs.existsSync(path.join(appOutDir, "resources", "cli"))).toBe(false);
  });

  it("omits herdrCore when the explicit path is missing", async () => {
    const appOutDir = makeTempDir();
    const manifest = await bundler.bundleCliAndSkills(makeContext(appOutDir), {
      env: {
        BAYCLAW_SKIP_CLI_BUNDLE: "1",
        BAYCLAW_HC_BINARY_PATH: path.join(appOutDir, "missing-hc"),
      },
      skillSourceDir: REAL_SKILL_DIR,
      shellRoot: makeTempDir(),
    });
    expect(manifest.herdrCore).toBeUndefined();
  });

  it("bundles an explicit bayclaw-netd binary into Resources/bin and records it", async () => {
    const appOutDir = makeTempDir();
    const netdSource = writeFile(
      makeTempDir(),
      "bayclaw-netd",
      "#!/bin/sh\necho netd\n",
    );
    const manifest = await bundler.bundleCliAndSkills(
      makeContext(appOutDir, "darwin", "arm64"),
      {
        env: {
          BAYCLAW_SKIP_CLI_BUNDLE: "1",
          BAYCLAW_NETD_BINARY_PATH: netdSource,
          BAYCLAW_NETD_VERSION: "0.2.0",
          BAYCLAW_NETD_COMMIT: "netdcafe",
        },
        skillSourceDir: REAL_SKILL_DIR,
        shellRoot: makeTempDir(),
        execFileSync: vi.fn(),
      },
    );

    const resourcesDir = path.join(
      appOutDir,
      "BayClaw.app",
      "Contents",
      "Resources",
    );
    const destNetd = path.join(resourcesDir, "bin", "bayclaw-netd");
    expect(manifest.netd).toEqual({
      relativePath: "bin/bayclaw-netd",
      version: "0.2.0",
      commit: "netdcafe",
      platform: "darwin",
      arch: "arm64",
    });
    expect(fs.readFileSync(destNetd, "utf8")).toBe("#!/bin/sh\necho netd\n");
    expect(fs.statSync(destNetd).mode & 0o777).toBe(0o755);

    const readBack = readBundleManifest(resourcesDir);
    expect(readBack.error).toBeUndefined();
    expect(readBack.manifest?.netd).toEqual(manifest.netd);
  });

  it("compiles apps/desktop-shell/netd/cmd/bayclaw-netd for supported targets and honors BAYCLAW_SKIP_NETD_BUNDLE=1", async () => {
    const shellRoot = makeTempDir();
    writeFile(shellRoot, "netd/go.mod", "module example.com/netd\n");
    writeFile(shellRoot, "netd/cmd/bayclaw-netd/main.go", "package main\n");

    const appOutDir = makeTempDir();
    const execFileSync = vi.fn((cmd: string, args: string[]) => {
      if (cmd === "go" && args[0] === "build") {
        const outIdx = args.indexOf("-o");
        const outPath = args[outIdx + 1];
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, "compiled-netd-exe");
      }
      if (cmd === "git") return "abc1234\n";
      return "";
    });

    const manifest = await bundler.bundleCliAndSkills(
      makeContext(appOutDir, "win32", "x64"),
      {
        env: { BAYCLAW_SKIP_CLI_BUNDLE: "1" },
        skillSourceDir: REAL_SKILL_DIR,
        shellRoot,
        execFileSync,
      },
    );

    expect(manifest.netd).toMatchObject({
      relativePath: "bin/bayclaw-netd.exe",
      platform: "win32",
      arch: "x64",
    });
    expect(
      fs.readFileSync(
        path.join(appOutDir, "resources", "bin", "bayclaw-netd.exe"),
        "utf8",
      ),
    ).toBe("compiled-netd-exe");

    const skippedDir = makeTempDir();
    const skippedManifest = await bundler.bundleCliAndSkills(
      makeContext(skippedDir, "win32", "x64"),
      {
        env: {
          BAYCLAW_SKIP_CLI_BUNDLE: "1",
          BAYCLAW_SKIP_NETD_BUNDLE: "1",
        },
        skillSourceDir: REAL_SKILL_DIR,
        shellRoot,
        execFileSync,
      },
    );
    expect(skippedManifest.netd).toBeUndefined();
    expect(fs.existsSync(path.join(skippedDir, "resources", "bin"))).toBe(false);
  });

  it("accepts schemaVersion 2 manifests with netd in readBundleManifest", () => {
    const resourcesDir = makeTempDir();
    writeFile(
      resourcesDir,
      "bundle-manifest.json",
      JSON.stringify({
        schemaVersion: 2,
        appVersion: "0.4.2",
        cli: null,
        skills: [],
        netd: {
          relativePath: "bin/bayclaw-netd",
          version: "0.2.0",
          commit: "deadbeef",
          platform: "darwin",
          arch: "arm64",
        },
      }),
    );

    const result = readBundleManifest(resourcesDir);
    expect(result.error).toBeUndefined();
    expect(result.manifest?.schemaVersion).toBe(2);
    expect(result.manifest?.netd?.relativePath).toBe("bin/bayclaw-netd");
  });
});
