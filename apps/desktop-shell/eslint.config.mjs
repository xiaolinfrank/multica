import base from "@multica/eslint-config/base";

// Security invariants enforced per module. Each rule below is scoped to the
// files that must not call the guarded API, so the one canonical wrapper for
// each capability stays the only exemption: `window-security.ts` owns
// `shell.openExternal`, `downloads.ts` owns `webContents.downloadURL`.
const denyShellOpenExternal = {
  selector:
    "CallExpression[callee.object.name='shell'][callee.property.name='openExternal']",
  message:
    "Do not call shell.openExternal directly. Use openExternalSafely from './window-security' so the http/https allowlist stays enforced.",
};

const denyDownloadUrl = {
  selector:
    "CallExpression[callee.property.name='downloadURL']",
  message:
    "Do not call webContents.downloadURL directly. Use downloadUrlSafely from './downloads' so the URL allowlist stays enforced.",
};

export default [
  ...base,
  { ignores: ["dist/", "release/"] },
  {
    files: ["src/main/**/*.ts"],
    rules: { "no-restricted-syntax": ["error", denyShellOpenExternal, denyDownloadUrl] },
  },
  // The canonical wrappers, one exemption each.
  {
    files: ["src/main/window-security.ts"],
    rules: { "no-restricted-syntax": ["error", denyDownloadUrl] },
  },
  {
    files: ["src/main/downloads.ts"],
    rules: { "no-restricted-syntax": ["error", denyShellOpenExternal] },
  },
  {
    files: ["scripts/**/*.cjs"],
    languageOptions: {
      sourceType: "commonjs",
      globals: {
        __dirname: "readonly",
        console: "readonly",
        module: "readonly",
        process: "readonly",
        require: "readonly",
      },
    },
    rules: { "@typescript-eslint/no-require-imports": "off" },
  },
  {
    files: ["scripts/**/*.mjs"],
    languageOptions: {
      sourceType: "module",
      globals: {
        console: "readonly",
        process: "readonly",
      },
    },
  },
];
