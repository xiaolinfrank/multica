// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it } from "vitest";
import { validateShellConfigPayload } from "./config";

const requireFromHere = createRequire(path.join(__dirname, "bundle-defaults.test.ts"));
const bundleDefaults = requireFromHere("../../scripts/bundle-defaults.cjs") as {
  resolveDefaultsSource: (opts?: {
    shellRoot?: string;
    env?: Record<string, string | undefined>;
  }) => { sourcePath: string; explicit: boolean } | null;
  loadAndValidateDefaultsFile: (
    filePath: string,
    validatePayload?: typeof validateShellConfigPayload,
  ) => {
    serverUrl: string;
    allowSelfSignedCert: boolean;
    collabSpaceHostOverride?: string;
  };
  resourcesDirForPack: (context: {
    electronPlatformName: string;
    appOutDir: string;
    packager: { appInfo: { productFilename: string } };
  }) => string;
};

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bayclaw-bundle-defaults-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("bundle-defaults script helpers", () => {
  it("returns null when neither env nor local shell-defaults.json exists", () => {
    const root = makeTempDir();
    expect(bundleDefaults.resolveDefaultsSource({ shellRoot: root, env: {} })).toBeNull();
  });

  it("picks up local shell-defaults.json when present", () => {
    const root = makeTempDir();
    const localFile = path.join(root, "shell-defaults.json");
    fs.writeFileSync(localFile, "{}");
    expect(bundleDefaults.resolveDefaultsSource({ shellRoot: root, env: {} })).toEqual({
      sourcePath: localFile,
      explicit: false,
    });
  });

  it("prefers explicit BAYCLAW_DEFAULTS_FILE and fails fast when missing", () => {
    const root = makeTempDir();
    const customFile = path.join(root, "corp.json");
    fs.writeFileSync(customFile, "{}");

    expect(
      bundleDefaults.resolveDefaultsSource({
        shellRoot: root,
        env: { BAYCLAW_DEFAULTS_FILE: customFile },
      }),
    ).toEqual({ sourcePath: customFile, explicit: true });

    expect(() =>
      bundleDefaults.resolveDefaultsSource({
        shellRoot: root,
        env: { BAYCLAW_DEFAULTS_FILE: path.join(root, "missing.json") },
      }),
    ).toThrow(/does not exist/);
  });

  it("validates and normalizes valid defaults JSON and rejects broken files", () => {
    const root = makeTempDir();
    const good = path.join(root, "good.json");
    fs.writeFileSync(
      good,
      JSON.stringify({
        serverUrl: "https://bayclaw.example.com/",
        allowSelfSignedCert: true,
        collabSpaceHostOverride: " 192.0.2.10 ",
        ignoredField: true,
      }),
    );

    expect(
      bundleDefaults.loadAndValidateDefaultsFile(good, validateShellConfigPayload),
    ).toEqual({
      serverUrl: "https://bayclaw.example.com",
      allowSelfSignedCert: true,
      collabSpaceHostOverride: "192.0.2.10",
    });

    const badJson = path.join(root, "bad.json");
    fs.writeFileSync(badJson, "{ broken");
    expect(() =>
      bundleDefaults.loadAndValidateDefaultsFile(badJson, validateShellConfigPayload),
    ).toThrow(/Invalid JSON/);

    const badHost = path.join(root, "bad-host.json");
    fs.writeFileSync(
      badHost,
      JSON.stringify({
        serverUrl: "https://bayclaw.example.com",
        collabSpaceHostOverride: "bad host/path",
      }),
    );
    expect(() =>
      bundleDefaults.loadAndValidateDefaultsFile(badHost, validateShellConfigPayload),
    ).toThrow(/Invalid shell defaults/);
  });

  it("computes the right Resources path for macOS vs Windows/Linux", () => {
    const appOutDir = path.join("/tmp", "out");
    expect(
      bundleDefaults.resourcesDirForPack({
        electronPlatformName: "darwin",
        appOutDir,
        packager: { appInfo: { productFilename: "BayClaw" } },
      }),
    ).toBe(path.join(appOutDir, "BayClaw.app", "Contents", "Resources"));

    expect(
      bundleDefaults.resourcesDirForPack({
        electronPlatformName: "win32",
        appOutDir,
        packager: { appInfo: { productFilename: "BayClaw" } },
      }),
    ).toBe(path.join(appOutDir, "resources"));
  });
});
