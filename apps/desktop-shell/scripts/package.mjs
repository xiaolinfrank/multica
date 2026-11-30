import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const {
  resolveDefaultsSource,
  loadAndValidateDefaultsFile,
} = require("./bundle-defaults.cjs");

const SHELL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const builderArgs = [];
  let defaultsFile = null;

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
    builderArgs.push(arg);
  }

  return { builderArgs, defaultsFile };
}

function main() {
  const { builderArgs, defaultsFile } = parseArgs(process.argv.slice(2));
  const env = { ...process.env };
  if (defaultsFile) {
    env.BAYCLAW_DEFAULTS_FILE = path.resolve(defaultsFile);
  }

  // Fail fast before launching electron-builder if the defaults file is missing or malformed.
  const found = resolveDefaultsSource({ shellRoot: SHELL_ROOT, env });
  if (found) {
    const validated = loadAndValidateDefaultsFile(found.sourcePath);
    console.log(
      `[desktop-shell] Validated preconfigured defaults from ${found.sourcePath} (serverUrl=${validated.serverUrl}, allowSelfSignedCert=${validated.allowSelfSignedCert})`,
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
