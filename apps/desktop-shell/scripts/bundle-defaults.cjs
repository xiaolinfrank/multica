"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { Buffer } = require("node:buffer");

const SHELL_ROOT = path.resolve(__dirname, "..");
const DEFAULTS_FILENAME = "shell-defaults.json";
const CA_CERT_FILENAME = "ca-cert.pem";
const MAX_CA_CERT_BYTES = 256 * 1024;
const PRIVATE_KEY_PATTERN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i;
const PEM_CERTIFICATE_PATTERN =
  /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;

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

/**
 * Resolves the optional public CA certificate bundled into an enterprise build.
 * - Explicit `BAYCLAW_CA_CERT_FILE` MUST exist (fails fast if missing).
 * - Implicit `apps/desktop-shell/ca-cert.pem` is used only when present.
 */
function resolveCaCertSource({
  shellRoot = SHELL_ROOT,
  env = process.env,
  existsSync = fs.existsSync,
} = {}) {
  const explicit =
    typeof env.BAYCLAW_CA_CERT_FILE === "string"
      ? env.BAYCLAW_CA_CERT_FILE.trim()
      : "";
  if (explicit) {
    const resolved = path.resolve(explicit);
    if (!existsSync(resolved)) {
      throw new Error(
        `BAYCLAW_CA_CERT_FILE does not exist: ${resolved}`,
      );
    }
    return { sourcePath: resolved, explicit: true };
  }

  const implicit = path.join(shellRoot, CA_CERT_FILENAME);
  if (existsSync(implicit)) {
    return { sourcePath: implicit, explicit: false };
  }
  return null;
}

/**
 * Reads and strictly validates a public CA certificate PEM before bundling.
 * Only `CERTIFICATE` blocks are accepted: a private key is refused outright so
 * an enterprise build can never ship a signing secret by accident.
 */
function loadAndValidateCaCertFile(filePath, readFileSync = fs.readFileSync) {
  let raw;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    throw new Error(
      `Could not read CA certificate file ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (Buffer.byteLength(raw, "utf8") > MAX_CA_CERT_BYTES) {
    throw new Error(
      `CA certificate file ${filePath} is too large (limit ${MAX_CA_CERT_BYTES} bytes)`,
    );
  }

  if (PRIVATE_KEY_PATTERN.test(raw)) {
    throw new Error(
      `Refusing to bundle ${filePath}: file contains a PRIVATE KEY. Bundle only the public root CA certificate (e.g. rootCA.pem).`,
    );
  }

  const blocks = raw.match(PEM_CERTIFICATE_PATTERN);
  if (!blocks || blocks.length === 0) {
    throw new Error(`No PEM CERTIFICATE blocks found in ${filePath}`);
  }

  const certificates = [];
  for (const block of blocks) {
    try {
      certificates.push(new crypto.X509Certificate(block));
    } catch (error) {
      throw new Error(
        `Invalid X.509 certificate in ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  const pem = `${blocks.map((block) => block.trim()).join("\n")}\n`;
  const sha256 = crypto.createHash("sha256").update(pem, "utf8").digest("hex");

  return {
    pem,
    sha256,
    certificateCount: certificates.length,
    subject: certificates[0].subject,
    fingerprint256: certificates[0].fingerprint256,
  };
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
bundleDefaults.resolveCaCertSource = resolveCaCertSource;
bundleDefaults.loadAndValidateCaCertFile = loadAndValidateCaCertFile;
bundleDefaults.CA_CERT_FILENAME = CA_CERT_FILENAME;
bundleDefaults.resourcesDirForPack = resourcesDirForPack;

module.exports = bundleDefaults;
