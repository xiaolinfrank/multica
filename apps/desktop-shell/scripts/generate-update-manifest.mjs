import { createHash } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEFAULT_BASE_PATH = "/downloads/shell";

const ARTIFACTS = [
  {
    targetKey: "darwin-arm64",
    file: (version) => `bayclaw-shell-${version}-mac-arm64.zip`,
    fallback: (version) => `bayclaw-shell-${version}-mac-arm64.dmg`,
    kind: "macos-zip",
  },
  {
    targetKey: "darwin-x64",
    file: (version) => `bayclaw-shell-${version}-mac-x64.zip`,
    fallback: (version) => `bayclaw-shell-${version}-mac-x64.dmg`,
    kind: "macos-zip",
  },
  {
    targetKey: "win32-x64",
    file: (version) => `bayclaw-shell-${version}-win-x64-setup.exe`,
    fallback: null,
    kind: "windows-nsis",
  },
];

function normalizeBasePath(basePath) {
  const value = String(basePath ?? "").trim();
  if (!value) return DEFAULT_BASE_PATH;
  const withLeading = value.startsWith("/") ? value : `/${value}`;
  return withLeading.replace(/\/+$/, "");
}

function isFile(filePath) {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function hashFile(filePath) {
  const data = readFileSync(filePath);
  return {
    sha256: createHash("sha256").update(data).digest("hex"),
    size: data.length,
  };
}

/**
 * Builds the self-hosted update manifest from a directory of packaged
 * artifacts. Exported so the contract can be tested without spawning the CLI.
 */
export function buildUpdateManifestFromDir({
  dir,
  version,
  basePath = DEFAULT_BASE_PATH,
  notes = "",
  publishedAt,
} = {}) {
  if (!dir) throw new Error("A directory of packaged artifacts is required");
  if (!version) throw new Error("A version is required");

  const normalizedBase = normalizeBasePath(basePath);
  const targets = {};

  for (const artifact of ARTIFACTS) {
    const fileName = artifact.file(version);
    const filePath = path.join(dir, fileName);
    if (!isFile(filePath)) continue;

    const { sha256, size } = hashFile(filePath);
    const target = {
      url: `${normalizedBase}/${fileName}`,
      sha256,
      size,
      kind: artifact.kind,
    };

    if (artifact.fallback) {
      const fallbackName = artifact.fallback(version);
      if (isFile(path.join(dir, fallbackName))) {
        target.fallbackUrl = `${normalizedBase}/${fallbackName}`;
      }
    }

    targets[artifact.targetKey] = target;
  }

  if (Object.keys(targets).length === 0) {
    throw new Error(`No supported update artifacts were found in ${dir}`);
  }

  return {
    version,
    ...(publishedAt ? { publishedAt } : {}),
    ...(notes ? { notes } : {}),
    targets,
  };
}

function parseArguments(argv) {
  const options = {};
  for (const arg of argv) {
    if (!arg.startsWith("--")) continue;
    const separator = arg.indexOf("=");
    if (separator === -1) continue;
    options[arg.slice(2, separator)] = arg.slice(separator + 1);
  }
  return options;
}

function main() {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const packageRoot = path.join(scriptDir, "..");
  const packageJson = JSON.parse(
    readFileSync(path.join(packageRoot, "package.json"), "utf8"),
  );
  const options = parseArguments(process.argv.slice(2));

  const dir = path.resolve(
    options.dir ?? path.join(packageRoot, "release", "enterprise-preconfigured"),
  );
  const version = options.version ?? packageJson.version;
  const out = path.resolve(options.out ?? path.join(dir, "latest.json"));

  const manifest = buildUpdateManifestFromDir({
    dir,
    version,
    basePath: options["base-path"] ?? DEFAULT_BASE_PATH,
    notes: options.notes ?? "",
    publishedAt: options["published-at"] ?? new Date().toISOString(),
  });

  writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  const keys = Object.keys(manifest.targets);
  console.log(`Wrote ${out}`);
  console.log(`  version: ${manifest.version}`);
  console.log(`  targets: ${keys.join(", ")}`);
}

const invokedDirectly =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (invokedDirectly) {
  main();
}
