// @vitest-environment node
import crypto from "node:crypto";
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
  resolveCaCertSource: (opts?: {
    shellRoot?: string;
    env?: Record<string, string | undefined>;
  }) => { sourcePath: string; explicit: boolean } | null;
  loadAndValidateCaCertFile: (
    filePath: string,
    readFileSync?: typeof fs.readFileSync,
  ) => {
    pem: string;
    sha256: string;
    certificateCount: number;
    subject: string;
    fingerprint256: string;
  };
  resourcesDirForPack: (context: {
    electronPlatformName: string;
    appOutDir: string;
    packager: { appInfo: { productFilename: string } };
  }) => string;
};

const CA_FIXTURES = path.join(__dirname, "__fixtures__");
const ROOT_CA_PEM = fs.readFileSync(
  path.join(CA_FIXTURES, "test-root-ca.pem"),
  "utf8",
);
const LEAF_PEM = fs.readFileSync(
  path.join(CA_FIXTURES, "test-leaf.pem"),
  "utf8",
);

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

describe("bundle-defaults CA certificate helpers", () => {
  it("returns null when no CA certificate source exists", () => {
    const root = makeTempDir();
    expect(bundleDefaults.resolveCaCertSource({ shellRoot: root, env: {} })).toBeNull();
  });

  it("picks up an implicit ca-cert.pem, and an explicit BAYCLAW_CA_CERT_FILE wins", () => {
    const root = makeTempDir();
    const implicit = path.join(root, "ca-cert.pem");
    fs.writeFileSync(implicit, ROOT_CA_PEM);
    expect(bundleDefaults.resolveCaCertSource({ shellRoot: root, env: {} })).toEqual({
      sourcePath: implicit,
      explicit: false,
    });

    const explicit = path.join(root, "corp-root.pem");
    fs.writeFileSync(explicit, ROOT_CA_PEM);
    expect(
      bundleDefaults.resolveCaCertSource({
        shellRoot: root,
        env: { BAYCLAW_CA_CERT_FILE: explicit },
      }),
    ).toEqual({ sourcePath: explicit, explicit: true });

    expect(() =>
      bundleDefaults.resolveCaCertSource({
        shellRoot: root,
        env: { BAYCLAW_CA_CERT_FILE: path.join(root, "missing.pem") },
      }),
    ).toThrow(/BAYCLAW_CA_CERT_FILE does not exist/);
  });

  it("normalizes a single valid certificate and reports its digest", () => {
    const root = makeTempDir();
    const file = path.join(root, "rootCA.pem");
    fs.writeFileSync(file, ROOT_CA_PEM);

    const validated = bundleDefaults.loadAndValidateCaCertFile(file);
    const normalized = `${ROOT_CA_PEM.trim()}\n`;
    expect(validated.pem).toBe(normalized);
    expect(validated.certificateCount).toBe(1);
    expect(validated.sha256).toBe(
      crypto.createHash("sha256").update(normalized, "utf8").digest("hex"),
    );
    expect(validated.subject).toContain("CN=BayClaw Test Root CA");
    expect(validated.fingerprint256).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
  });

  it("accepts a multi-certificate bundle", () => {
    const root = makeTempDir();
    const file = path.join(root, "bundle.pem");
    fs.writeFileSync(file, `${ROOT_CA_PEM.trim()}\n\n${LEAF_PEM.trim()}\n`);

    const validated = bundleDefaults.loadAndValidateCaCertFile(file);
    expect(validated.certificateCount).toBe(2);
    expect(validated.pem.match(/-----BEGIN CERTIFICATE-----/g)).toHaveLength(2);
  });

  it("refuses a private key even when a valid certificate is also present", () => {
    const root = makeTempDir();
    const file = path.join(root, "leaked.pem");
    fs.writeFileSync(
      file,
      `${ROOT_CA_PEM.trim()}\n-----BEGIN PRIVATE KEY-----\nMIIBVQIBADANBgkq\n-----END PRIVATE KEY-----\n`,
    );

    expect(() => bundleDefaults.loadAndValidateCaCertFile(file)).toThrow(
      /contains a PRIVATE KEY/,
    );
  });

  it("rejects non-PEM content, a corrupt certificate, and an oversized file", () => {
    const root = makeTempDir();
    const plain = path.join(root, "plain.txt");
    fs.writeFileSync(plain, "not a certificate\n");
    expect(() => bundleDefaults.loadAndValidateCaCertFile(plain)).toThrow(
      /No PEM CERTIFICATE blocks/,
    );

    const corrupt = path.join(root, "corrupt.pem");
    fs.writeFileSync(
      corrupt,
      "-----BEGIN CERTIFICATE-----\nnot-base64!!!\n-----END CERTIFICATE-----\n",
    );
    expect(() => bundleDefaults.loadAndValidateCaCertFile(corrupt)).toThrow(
      /Invalid X.509 certificate/,
    );

    const oversized = path.join(root, "oversized.pem");
    fs.writeFileSync(oversized, `${ROOT_CA_PEM}${"A".repeat(300 * 1024)}\n`);
    expect(() => bundleDefaults.loadAndValidateCaCertFile(oversized)).toThrow(
      /too large/,
    );
  });
});
