"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync: defaultExecFileSync } = require("node:child_process");
const { Buffer } = require("node:buffer");
const bundleDefaults = require("./bundle-defaults.cjs");

const SHELL_ROOT = path.resolve(__dirname, "..");
const SKILL_NAME = "multica-cli";
const SKILL_SOURCE_DIR = path.join(SHELL_ROOT, "assets", "skills", SKILL_NAME);
const CLI_PACKAGE_DIR = path.join(SHELL_ROOT, "package.json");
const IGNORED_SKILL_ENTRIES = new Set([
  ".DS_Store",
  "Thumbs.db",
  ".bayclaw-managed.json",
]);

const PLATFORM_TO_GOOS = {
  darwin: "darwin",
  win32: "windows",
  linux: "linux",
};

/**
 * Maps an electron-builder platform/arch pair onto Go's GOOS/GOARCH. `arch` may
 * be electron-builder's numeric `Arch` enum (1 = x64, 3 = arm64) or its string
 * name, because afterPack receives the enum while tests pass strings.
 */
function resolveGoTarget(electronPlatformName, arch) {
  const goos = PLATFORM_TO_GOOS[electronPlatformName];
  if (!goos) {
    throw new Error(
      `Unsupported desktop-shell platform for CLI bundling: ${String(electronPlatformName)}`,
    );
  }

  const normalizedArch = normalizeArch(arch);
  if (!normalizedArch) {
    throw new Error(
      `Unsupported desktop-shell architecture for CLI bundling: ${String(arch)}`,
    );
  }
  return { goos, ...normalizedArch };
}

function normalizeArch(arch) {
  if (arch === 1 || arch === "1" || arch === "x64" || arch === "amd64") {
    return { archName: "x64", goarch: "amd64" };
  }
  if (arch === 3 || arch === "3" || arch === "arm64") {
    return { archName: "arm64", goarch: "arm64" };
  }
  return null;
}

function binaryNameForPlatform(platform) {
  return platform === "win32" || platform === "windows" ? "multica.exe" : "multica";
}

function hcBinaryNameForPlatform(platform) {
  return platform === "win32" || platform === "windows" ? "hc.exe" : "hc";
}

function netdBinaryNameForPlatform(platform) {
  return platform === "win32" || platform === "windows"
    ? "bayclaw-netd.exe"
    : "bayclaw-netd";
}

const NETD_BUILD_TARGETS = new Set([
  "darwin-arm64",
  "darwin-x64",
  "win32-x64",
]);

/** Compiles `apps/desktop-shell/netd/cmd/bayclaw-netd` for the target platform/arch. */
function buildNetdBinary({
  shellRoot,
  goos,
  goarch,
  outputPath,
  execFileSync = defaultExecFileSync,
  env = process.env,
}) {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  execFileSync(
    "go",
    ["build", "-trimpath", "-o", outputPath, "./cmd/bayclaw-netd"],
    {
      cwd: path.join(shellRoot, "netd"),
      stdio: "inherit",
      env: { ...env, CGO_ENABLED: "0", GOOS: goos, GOARCH: goarch },
    },
  );
  return outputPath;
}

/**
 * Finds the optional herdr-core (`hc`) binary. `BAYCLAW_HC_BINARY_PATH` wins;
 * otherwise a pre-staged `vendor/hc/<platform>-<arch>/hc[.exe]` is used. A
 * missing binary is not an error: packaging simply omits `herdrCore`.
 */
function resolveHcBinarySource({ shellRoot, env, platform, archName }) {
  const explicit =
    typeof env.BAYCLAW_HC_BINARY_PATH === "string"
      ? env.BAYCLAW_HC_BINARY_PATH.trim()
      : "";
  if (explicit) {
    return {
      sourcePath: explicit,
      version: env.BAYCLAW_HC_VERSION || "custom",
      commit: env.BAYCLAW_HC_COMMIT || "unknown",
    };
  }
  const staged = path.join(
    shellRoot,
    "vendor",
    "hc",
    `${platform}-${archName}`,
    hcBinaryNameForPlatform(platform),
  );
  if (fs.existsSync(staged)) {
    return {
      sourcePath: staged,
      version: env.BAYCLAW_HC_VERSION || "unknown",
      commit: env.BAYCLAW_HC_COMMIT || "unknown",
    };
  }
  return null;
}

function comparePaths(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Walks a skill tree, returning sorted POSIX-relative regular file paths. */
function collectSkillFiles(skillDir, relativePrefix = "") {
  const entries = fs.readdirSync(skillDir, { withFileTypes: true });
  const collected = [];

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
      throw new Error(`Unsupported skill entry (not a file or directory): ${absolutePath}`);
    }
    collected.push(relativePath);
  }

  return collected.sort(comparePaths);
}

function computeFileSha256(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

/**
 * Directory digest shared verbatim with `src/main/agent-seeder.ts`: each file
 * contributes `<relativePath>\0<byteLength>\0` + bytes + `\0`, in sorted order.
 * `.bayclaw-managed.json` and OS junk are excluded, so the marker a runtime seed
 * writes never changes the digest of the skill it describes.
 */
function computeDirectorySha256(dirPath) {
  const hash = crypto.createHash("sha256");
  for (const relativePath of collectSkillFiles(dirPath)) {
    const buffer = fs.readFileSync(
      path.join(dirPath, ...relativePath.split("/")),
    );
    hash.update(Buffer.from(`${relativePath}\0${buffer.length}\0`, "utf8"));
    hash.update(buffer);
    hash.update(Buffer.from("\0", "utf8"));
  }
  return hash.digest("hex");
}

function gitOutput(execFileSync, repoRoot, args, fallback) {
  try {
    return String(
      execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", stdio: "pipe" }),
    ).trim();
  } catch {
    return fallback;
  }
}

/** Reads the version/commit stamp for the CLI from the repository's git state. */
function deriveCliBuildMeta({ repoRoot, execFileSync = defaultExecFileSync }) {
  const version =
    gitOutput(
      execFileSync,
      repoRoot,
      ["describe", "--tags", "--match", "v[0-9]*", "--always", "--dirty"],
      "dev",
    ) || "dev";
  const commit =
    gitOutput(execFileSync, repoRoot, ["rev-parse", "--short", "HEAD"], "unknown") ||
    "unknown";
  const buildCommit =
    gitOutput(execFileSync, repoRoot, ["rev-parse", "HEAD"], "unknown") || "unknown";
  const date = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  return { version, commit, buildCommit, date };
}

/** Compiles `server/cmd/multica` for the target platform/arch with Makefile ldflags. */
function buildCliBinary({
  repoRoot,
  goos,
  goarch,
  outputPath,
  meta,
  execFileSync = defaultExecFileSync,
  env = process.env,
}) {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });

  const ldflags =
    `-X main.version=${meta.version} -X main.commit=${meta.commit} ` +
    `-X main.buildCommit=${meta.buildCommit} -X main.date=${meta.date}`;

  execFileSync(
    "go",
    ["build", "-ldflags", ldflags, "-o", outputPath, "./cmd/multica"],
    {
      cwd: path.join(repoRoot, "server"),
      stdio: "inherit",
      env: { ...env, CGO_ENABLED: "0", GOOS: goos, GOARCH: goarch },
    },
  );
  return outputPath;
}

/** Copies a canonical skill tree into `targetDir`, returning its digest. */
function bundleSkillTree({ sourceDir, targetDir }) {
  if (!fs.existsSync(path.join(sourceDir, "SKILL.md"))) {
    throw new Error(`Skill source is missing SKILL.md: ${sourceDir}`);
  }

  const files = collectSkillFiles(sourceDir);
  fs.rmSync(targetDir, { recursive: true, force: true });
  fs.mkdirSync(targetDir, { recursive: true });

  for (const relativePath of files) {
    const destination = path.join(targetDir, ...relativePath.split("/"));
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(path.join(sourceDir, ...relativePath.split("/")), destination);
    fs.chmodSync(destination, 0o644);
  }

  return {
    sha256: computeDirectorySha256(targetDir),
    fileCount: files.length,
  };
}

function resolveAppVersion(context) {
  const fromPackager = context && context.packager && context.packager.appInfo
    ? context.packager.appInfo.version
    : undefined;
  if (typeof fromPackager === "string" && fromPackager.trim()) {
    return fromPackager.trim();
  }
  return JSON.parse(fs.readFileSync(CLI_PACKAGE_DIR, "utf8")).version;
}

function copyFilePreservingMode(sourcePath, destinationPath) {
  fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
  fs.copyFileSync(sourcePath, destinationPath);
  return destinationPath;
}

function checkGoAvailable(execFileSync, env) {
  try {
    execFileSync("go", ["version"], { stdio: "pipe", env });
  } catch (error) {
    throw new Error(
      "The Go toolchain is required to bundle the multica CLI. Install Go, " +
        "or set BAYCLAW_CLI_BINARY_PATH to a prebuilt binary, or set " +
        "BAYCLAW_SKIP_CLI_BUNDLE=1 to skip CLI bundling. " +
        `(${error instanceof Error ? error.message : String(error)})`,
    );
  }
}

/**
 * electron-builder `afterPack` body: copies the canonical skill and the
 * target-native multica CLI into the packaged Resources directory, then writes
 * `bundle-manifest.json` for the desktop shell's runtime seeder.
 */
async function bundleCliAndSkills(context, options = {}) {
  const env = options.env || process.env;
  const execFileSync = options.execFileSync || defaultExecFileSync;
  const repoRoot = options.repoRoot || path.resolve(SHELL_ROOT, "..", "..");
  const shellRoot = options.shellRoot || SHELL_ROOT;
  const skillSourceDir =
    options.skillSourceDir || path.join(shellRoot, "assets", "skills", SKILL_NAME);

  const platform = context.electronPlatformName;
  const resourcesDir = bundleDefaults.resourcesDirForPack(context);
  const appVersion = resolveAppVersion(context);
  const { archName, goarch, goos } = resolveGoTarget(platform, context.arch);
  const binName = binaryNameForPlatform(platform);

  fs.mkdirSync(resourcesDir, { recursive: true });

  const skillTargetDir = path.join(resourcesDir, "skills", SKILL_NAME);
  const skill = bundleSkillTree({ sourceDir: skillSourceDir, targetDir: skillTargetDir });
  console.log(
    `[desktop-shell] Bundled skill ${SKILL_NAME} (${skill.fileCount} files) into ${skillTargetDir}`,
  );

  let cliManifest = null;
  if (env.BAYCLAW_SKIP_CLI_BUNDLE === "1") {
    console.warn(
      "[desktop-shell] BAYCLAW_SKIP_CLI_BUNDLE=1; packaging without the bundled multica CLI.",
    );
  } else {
    const cliDir = path.join(resourcesDir, "cli");
    const destCliPath = path.join(cliDir, binName);
    let builtPath;
    let version;
    let commit;

    const explicitBinary =
      typeof env.BAYCLAW_CLI_BINARY_PATH === "string"
        ? env.BAYCLAW_CLI_BINARY_PATH.trim()
        : "";

    if (explicitBinary) {
      if (!fs.existsSync(explicitBinary)) {
        throw new Error(`BAYCLAW_CLI_BINARY_PATH does not exist: ${explicitBinary}`);
      }
      builtPath = explicitBinary;
      version = env.BAYCLAW_CLI_VERSION || "custom";
      commit = env.BAYCLAW_CLI_COMMIT || "unknown";
    } else {
      checkGoAvailable(execFileSync, env);
      const meta = deriveCliBuildMeta({ repoRoot, execFileSync });
      const cachePath = path.join(
        repoRoot,
        "server",
        "bin",
        "desktop-shell",
        `${goos}-${goarch}`,
        binName,
      );
      builtPath = buildCliBinary({
        repoRoot,
        goos,
        goarch,
        outputPath: cachePath,
        meta,
        execFileSync,
        env,
      });
      version = meta.version;
      commit = meta.commit;
    }

    copyFilePreservingMode(builtPath, destCliPath);
    if (platform !== "win32") fs.chmodSync(destCliPath, 0o755);

    if (platform === "darwin" && process.platform === "darwin") {
      try {
        execFileSync("codesign", ["-s", "-", "--force", destCliPath], {
          stdio: "pipe",
        });
      } catch (error) {
        console.warn(
          `[desktop-shell] Could not ad-hoc sign the bundled CLI: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    // Do not pin a pre-signing SHA-256 for the CLI executable: electron-builder
    // runs macOS codesign / Windows signtool after `afterPack` and signs the
    // binary in place, which changes its digest while sealing the app bundle.
    // The runtime seeder computes the digest of the signed binary on disk.
    cliManifest = {
      relativePath: `cli/${binName}`,
      version,
      commit,
      platform,
      arch: archName,
    };
    console.log(
      `[desktop-shell] Bundled multica CLI ${version} (${platform}/${archName}) into ${destCliPath}`,
    );
  }

  let herdrCoreManifest = null;
  const hcSource = resolveHcBinarySource({ shellRoot, env, platform, archName });
  if (hcSource) {
    if (!fs.existsSync(hcSource.sourcePath)) {
      console.warn(
        `[desktop-shell] BAYCLAW_HC_BINARY_PATH does not exist; packaging without herdr-core: ${hcSource.sourcePath}`,
      );
    } else {
      const hcDir = path.join(resourcesDir, "cli");
      const hcName = hcBinaryNameForPlatform(platform);
      const destHcPath = path.join(hcDir, hcName);
      copyFilePreservingMode(hcSource.sourcePath, destHcPath);
      if (platform !== "win32") fs.chmodSync(destHcPath, 0o755);
      if (platform === "darwin" && process.platform === "darwin") {
        try {
          execFileSync("codesign", ["-s", "-", "--force", destHcPath], {
            stdio: "pipe",
          });
        } catch (error) {
          console.warn(
            `[desktop-shell] Could not ad-hoc sign the bundled hc: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
      herdrCoreManifest = {
        relativePath: `cli/${hcName}`,
        version: hcSource.version,
        commit: hcSource.commit,
        platform,
        arch: archName,
      };
      console.log(
        `[desktop-shell] Bundled herdr-core hc ${hcSource.version} (${platform}/${archName}) into ${destHcPath}`,
      );
    }
  }

  let netdManifest = null;
  if (env.BAYCLAW_SKIP_NETD_BUNDLE === "1") {
    console.warn(
      "[desktop-shell] BAYCLAW_SKIP_NETD_BUNDLE=1; packaging without bayclaw-netd.",
    );
  } else {
    const netdBinName = netdBinaryNameForPlatform(platform);
    const explicitNetd =
      typeof env.BAYCLAW_NETD_BINARY_PATH === "string"
        ? env.BAYCLAW_NETD_BINARY_PATH.trim()
        : "";
    const targetKey = `${platform}-${archName}`;
    const netdModuleDir = path.join(shellRoot, "netd");
    const hasNetdSource =
      fs.existsSync(path.join(netdModuleDir, "go.mod")) &&
      fs.existsSync(path.join(netdModuleDir, "cmd", "bayclaw-netd"));

    let netdBuiltPath = null;
    let netdVersion = env.BAYCLAW_NETD_VERSION || "custom";
    let netdCommit = env.BAYCLAW_NETD_COMMIT || "unknown";

    if (explicitNetd) {
      if (!fs.existsSync(explicitNetd)) {
        throw new Error(
          `BAYCLAW_NETD_BINARY_PATH does not exist: ${explicitNetd}`,
        );
      }
      netdBuiltPath = explicitNetd;
    } else if (NETD_BUILD_TARGETS.has(targetKey) && hasNetdSource) {
      checkGoAvailable(execFileSync, env);
      const meta = deriveCliBuildMeta({ repoRoot, execFileSync });
      const cachePath = path.join(
        netdModuleDir,
        "bin",
        `${goos}-${goarch}`,
        netdBinName,
      );
      netdBuiltPath = buildNetdBinary({
        shellRoot,
        goos,
        goarch,
        outputPath: cachePath,
        execFileSync,
        env,
      });
      netdVersion = env.BAYCLAW_NETD_VERSION || meta.version;
      netdCommit = env.BAYCLAW_NETD_COMMIT || meta.commit;
    }

    if (netdBuiltPath) {
      const binDir = path.join(resourcesDir, "bin");
      const destNetdPath = path.join(binDir, netdBinName);
      copyFilePreservingMode(netdBuiltPath, destNetdPath);
      if (platform !== "win32") fs.chmodSync(destNetdPath, 0o755);
      if (platform === "darwin" && process.platform === "darwin") {
        try {
          execFileSync(
            "codesign",
            ["-s", "-", "--force", "--options", "runtime", destNetdPath],
            {
              stdio: "pipe",
            },
          );
        } catch (error) {
          console.warn(
            `[desktop-shell] Could not ad-hoc sign the bundled bayclaw-netd: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
      netdManifest = {
        relativePath: `bin/${netdBinName}`,
        version: netdVersion,
        commit: netdCommit,
        platform,
        arch: archName,
      };
      console.log(
        `[desktop-shell] Bundled bayclaw-netd ${netdVersion} (${platform}/${archName}) into ${destNetdPath}`,
      );
    }
  }

  const caFound = bundleDefaults.resolveCaCertSource({ shellRoot, env });
  let caCertManifest = null;  if (caFound) {
    const validated = bundleDefaults.loadAndValidateCaCertFile(caFound.sourcePath);
    const destCaDir = path.join(resourcesDir, "certs");
    const destCaPath = path.join(destCaDir, "bayclaw-ca.pem");
    fs.mkdirSync(destCaDir, { recursive: true });
    fs.writeFileSync(destCaPath, validated.pem, {
      encoding: "utf8",
      mode: 0o644,
    });
    caCertManifest = {
      relativePath: "certs/bayclaw-ca.pem",
      sha256: validated.sha256,
      certificateCount: validated.certificateCount,
    };
    console.log(
      `[desktop-shell] Bundled CA certificate (${validated.certificateCount} cert(s)) into ${destCaPath}`,
    );
  }

  const manifest = {
    schemaVersion: 1,
    appVersion,
    cli: cliManifest,
    skills: [
      {
        name: SKILL_NAME,
        relativePath: `skills/${SKILL_NAME}`,
        sha256: skill.sha256,
        fileCount: skill.fileCount,
      },
    ],
    ...(caCertManifest ? { caCert: caCertManifest } : {}),
    ...(herdrCoreManifest ? { herdrCore: herdrCoreManifest } : {}),
    ...(netdManifest ? { netd: netdManifest } : {}),
  };

  const manifestPath = path.join(resourcesDir, "bundle-manifest.json");
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o644,
  });
  console.log(`[desktop-shell] Wrote ${manifestPath}`);
  return manifest;
}

bundleCliAndSkills.default = bundleCliAndSkills;
bundleCliAndSkills.bundleCliAndSkills = bundleCliAndSkills;
bundleCliAndSkills.resolveGoTarget = resolveGoTarget;
bundleCliAndSkills.binaryNameForPlatform = binaryNameForPlatform;
bundleCliAndSkills.hcBinaryNameForPlatform = hcBinaryNameForPlatform;
bundleCliAndSkills.netdBinaryNameForPlatform = netdBinaryNameForPlatform;
bundleCliAndSkills.buildNetdBinary = buildNetdBinary;
bundleCliAndSkills.resolveHcBinarySource = resolveHcBinarySource;
bundleCliAndSkills.collectSkillFiles = collectSkillFiles;
bundleCliAndSkills.computeDirectorySha256 = computeDirectorySha256;
bundleCliAndSkills.computeFileSha256 = computeFileSha256;
bundleCliAndSkills.deriveCliBuildMeta = deriveCliBuildMeta;
bundleCliAndSkills.buildCliBinary = buildCliBinary;
bundleCliAndSkills.bundleSkillTree = bundleSkillTree;

module.exports = bundleCliAndSkills;
