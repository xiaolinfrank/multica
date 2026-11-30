"use strict";

const fs = require("node:fs");
const path = require("node:path");

const SHELL_ROOT = path.resolve(__dirname, "..");
const DEFAULTS_FILENAME = "shell-defaults.json";

/**
 * Resolves the optional IT defaults file to bundle into the packaged app.
 * - Explicit `BAYCLAW_DEFAULTS_FILE` MUST exist (fails fast if missing).
 * - Implicit `apps/desktop-shell/shell-defaults.json` is used only when present.
 */
function resolveDefaultsSource({
  shellRoot = SHELL_ROOT,
  env = process.env,
  existsSync = fs.existsSync,
} = {}) {
  const explicit =
    typeof env.BAYCLAW_DEFAULTS_FILE === "string"
      ? env.BAYCLAW_DEFAULTS_FILE.trim()
      : "";
  if (explicit) {
    const resolved = path.resolve(explicit);
    if (!existsSync(resolved)) {
      throw new Error(
        `BAYCLAW_DEFAULTS_FILE does not exist: ${resolved}`,
      );
    }
    return { sourcePath: resolved, explicit: true };
  }

  const implicit = path.join(shellRoot, DEFAULTS_FILENAME);
  if (existsSync(implicit)) {
    return { sourcePath: implicit, explicit: false };
  }
  return null;
}

function loadConfigValidator() {
  const compiledConfigPath = path.join(SHELL_ROOT, "dist", "main", "config.js");
  if (!fs.existsSync(compiledConfigPath)) {
    throw new Error(
      `Compiled config module not found at ${compiledConfigPath}. Run \`pnpm --filter @bayclaw/desktop-shell build\` first.`,
    );
  }
  const mod = require(compiledConfigPath);
  if (typeof mod.validateShellConfigPayload !== "function") {
    throw new Error("Compiled config module is missing validateShellConfigPayload.");
  }
  return mod.validateShellConfigPayload;
}

/** Reads, parses, and strictly validates a defaults JSON file. */
function loadAndValidateDefaultsFile(
  filePath,
  validatePayload = loadConfigValidator(),
  readFileSync = fs.readFileSync,
) {
  let raw;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    throw new Error(
      `Could not read defaults file ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `Invalid JSON in defaults file ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const result = validatePayload(parsed);
  if (!result.ok) {
    throw new Error(`Invalid shell defaults in ${filePath}: ${result.error}`);
  }
  return result.config;
}

/** Computes the packaged app's Resources directory for electron-builder afterPack. */
function resourcesDirForPack(context) {
  const platform = context.electronPlatformName;
  if (platform === "darwin") {
    const productFilename = context.packager.appInfo.productFilename;
    return path.join(
      context.appOutDir,
      `${productFilename}.app`,
      "Contents",
      "Resources",
    );
  }
  return path.join(context.appOutDir, "resources");
}

/**
 * electron-builder `afterPack` hook.
 * Writes normalized `shell-defaults.json` into the packaged Resources folder
 * when a defaults file is present; leaves generic builds unconfigured.
 */
async function bundleDefaults(context) {
  const found = resolveDefaultsSource();
  if (!found) {
    console.log(
      "[desktop-shell] No shell-defaults.json found; packaging generic installer (first-run setup enabled).",
    );
    return;
  }

  const normalized = loadAndValidateDefaultsFile(found.sourcePath);
  const targetDir = resourcesDirForPack(context);
  const targetPath = path.join(targetDir, DEFAULTS_FILENAME);

  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(targetPath, `${JSON.stringify(normalized, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o644,
  });

  console.log(
    `[desktop-shell] Bundled preconfigured ${DEFAULTS_FILENAME} (${normalized.serverUrl}) into ${targetPath}`,
  );
}

bundleDefaults.default = bundleDefaults;
bundleDefaults.resolveDefaultsSource = resolveDefaultsSource;
bundleDefaults.loadAndValidateDefaultsFile = loadAndValidateDefaultsFile;
bundleDefaults.resourcesDirForPack = resourcesDirForPack;

module.exports = bundleDefaults;
