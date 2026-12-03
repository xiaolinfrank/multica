import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const {
  resolveDefaultsSource,
  loadAndValidateDefaultsFile,
  resolveCaCertSource,
  loadAndValidateCaCertFile,
} = require("./bundle-defaults.cjs");

const SHELL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const builderArgs = [];
  let defaultsFile = null;
  let caCertFile = null;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    // pnpm forwards a standalone "--" when callers pass extra flags to scripts;
    // drop it so electron-builder still parses subsequent flags.
    if (arg === "--") continue;
    if (arg.startsWith("--defaults=")) {
      defaultsFile = arg.slice("--defaults=".length).trim();
      continue;
    }
    if (arg === "--defaults") {
      const next = argv[index + 1];
      if (!next) {
        throw new Error("--defaults requires a file path.");
      }
      defaultsFile = next.trim();
      index += 1;
      continue;
    }
    if (arg.startsWith("--ca-cert=")) {
      caCertFile = arg.slice("--ca-cert=".length).trim();
      continue;
    }
    if (arg === "--ca-cert") {
      const next = argv[index + 1];
      if (!next) {
        throw new Error("--ca-cert requires a file path.");
      }
      caCertFile = next.trim();
      index += 1;
      continue;
    }
    builderArgs.push(arg);
  }

  return { builderArgs, defaultsFile, caCertFile };
}

function main() {
  const { builderArgs, defaultsFile, caCertFile } = parseArgs(
    process.argv.slice(2),
  );
  const env = { ...process.env };
  if (defaultsFile) {
    env.BAYCLAW_DEFAULTS_FILE = path.resolve(defaultsFile);
  }
  if (caCertFile) {
    env.BAYCLAW_CA_CERT_FILE = path.resolve(caCertFile);
  }

  // Fail fast before launching electron-builder if the defaults file is missing or malformed.
  const found = resolveDefaultsSource({ shellRoot: SHELL_ROOT, env });
  if (found) {
    const validated = loadAndValidateDefaultsFile(found.sourcePath);
    console.log(
      `[desktop-shell] Validated preconfigured defaults from ${found.sourcePath} (serverUrl=${validated.serverUrl}, allowSelfSignedCert=${validated.allowSelfSignedCert})`,
    );
  }

  const foundCaCert = resolveCaCertSource({ shellRoot: SHELL_ROOT, env });
  if (foundCaCert) {
    const validated = loadAndValidateCaCertFile(foundCaCert.sourcePath);
    console.log(
      `[desktop-shell] Validated preconfigured CA certificate from ${foundCaCert.sourcePath} (certs=${validated.certificateCount}, sha256=${validated.sha256.slice(0, 12)}...)`,
    );
  }

  const builderBin = path.join(
    SHELL_ROOT,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "electron-builder.cmd" : "electron-builder",
  );

  const args = [
    ...builderArgs,
    "--config",
    "electron-builder.yml",
    "--publish",
    "never",
  ];

  const result = spawnSync(builderBin, args, {
    cwd: SHELL_ROOT,
    env,
    stdio: "inherit",
  });

  if (result.error) {
    console.error(result.error);
    process.exit(1);
  }
  process.exit(result.status ?? 1);
}

main();
