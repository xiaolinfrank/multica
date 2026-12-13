// @vitest-environment node
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import {
  copyFile,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  UpdateHttpResponse,
  UpdateStreamOpenResult,
  UpdateStreamOpener,
} from "./updater";
import {
  MAX_STAR_RUNTIME_ARCHIVE_BYTES,
  canRollbackStarRuntime,
  checkStarRuntimeUpdate,
  downloadAndVerifyStarRuntime,
  extractStarRuntimeArchive,
  inspectArchiveEntries,
  inspectOverlayArchiveEntries,
  installStarRuntime,
  parseStarRuntimeManifest,
  readStarRuntimeCurrent,
  resolveStarRuntimeTargetKey,
  rollbackStarRuntime,
  shouldAutoUpdateStarRuntime,
  validateStarRuntimeManifestFile,
  verifyEd25519Signature,
  type StarInstallerExecFile,
  type StarRuntimeCheckResult,
  type StarRuntimeOverlayTarget,
} from "./star-runtime-installer";

const SERVER = "https://bayclaw.example.com";
const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "star-installer-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

function manifestRaw(overrides: Record<string, unknown> = {}): unknown {
  return {
    schemaVersion: 1,
    version: "1.2.3",
    publishedAt: "2026-12-01T00:00:00Z",
    notes: "Initial runtime",
    minShellVersion: "0.3.0",
    targets: {
      "darwin-arm64": {
        url: "/downloads/star-runtime/1.2.3-darwin-arm64.tar.gz",
        sha256: SHA_A,
        size: 1024,
        kind: "tar.gz",
      },
      "darwin-x64": {
        url: "https://bayclaw.example.com/downloads/star-runtime/1.2.3-darwin-x64.tar.gz",
        sha256: SHA_B,
        size: 2048,
      },
    },
    ...overrides,
  };
}

function fetchJson(body: unknown, status = 200): Parameters<typeof checkStarRuntimeUpdate>[0]["fetchImpl"] {
  return vi.fn(async (): Promise<UpdateHttpResponse> => ({
    status,
    body: JSON.stringify(body),
  }));
}

const overlayTarget: StarRuntimeOverlayTarget = {
  url: "/star-app.tar.gz",
  sha256: SHA_B,
  size: 100,
  baseKey: SHA_A,
  baseComponents: ["node", "openclaw"],
};

function parseTargetWithOverlay(overlay: unknown) {
  return parseStarRuntimeManifest(manifestRaw({
    targets: { "darwin-arm64": { url: "/star.tar.gz", size: 1024, sha256: SHA_A, overlay } },
  }), SERVER)?.targets["darwin-arm64"];
}

describe("parseStarRuntimeManifest", () => {
  it("carries version requirements into the install and drops contradictory or malformed targets", () => {
    const common = { url: "/star.tar.gz", size: 1024, sha256: SHA_A };
    const parsed = parseStarRuntimeManifest(manifestRaw({
      openclawVersion: "2026.12.10", nodeVersion: "24.24.0",
      targets: {
        "darwin-arm64": common,
        "darwin-x64": { ...common, nodeVersion: "22.13.0" },
        "win32-x64": { ...common, openclawVersion: "2026.11.1" },
      },
    }), SERVER);
    expect(parsed?.targets).toEqual({
      "darwin-arm64": { ...common, url: SERVER + common.url, openclawVersion: "2026.12.10", nodeVersion: "24.24.0" },
    });
    const malformed = parseStarRuntimeManifest(manifestRaw({
      openclawVersion: "2026.12.10", nodeVersion: "24.24.0",
      targets: {
        "darwin-arm64": { ...common, nodeVersion: "" },
        "darwin-x64": { ...common, openclawVersion: 123 },
      },
    }), SERVER);
    expect(malformed?.targets).toEqual({});
  });

  it("refuses invalid or inconsistent minimum shell versions", () => {
    expect(parseStarRuntimeManifest(manifestRaw({ minShellVersion: "current" }), SERVER)).toBeNull();
    const received = manifestRaw({
      minShellVersion: "0.5.29",
      targets: { "darwin-arm64": { url: "/star.tar.gz", size: 100, sha256: SHA_A, minShellVersion: "0.4.0" } },
    });
    expect(parseStarRuntimeManifest(received, SERVER)?.targets).toEqual({});
  });

  it("normalizes a valid overlay with optional kind and signature", () => {
    const signature = Buffer.alloc(64, 1).toString("base64");
    const overlay = parseTargetWithOverlay({
      ...overlayTarget,
      sha256: SHA_B.toUpperCase(),
      baseKey: SHA_A.toUpperCase(),
      baseComponents: ["tools", "openclaw", "node", "channels"],
      kind: "tar.gz",
      signature,
    })?.overlay;
    expect(overlay).toEqual({
      ...overlayTarget,
      url: `${SERVER}${overlayTarget.url}`,
      baseComponents: ["channels", "node", "openclaw", "tools"],
      kind: "tar.gz",
      signature,
    });
  });

  it.each([
    { baseKey: "bad" },
    { baseComponents: ["openclaw"] },
    { baseComponents: ["node", "openclaw", "node"] },
    { baseComponents: ["node", "openclaw", "application"] },
    { url: "https://example.org/star-app.tar.gz" },
    { sha256: "bad" },
    { size: MAX_STAR_RUNTIME_ARCHIVE_BYTES + 1 },
    { size: 0.5 },
    { kind: "dmg" },
    { signature: Buffer.alloc(63).toString("base64") },
    { signature: "!" },
  ])("keeps the full target with malformed overlay fields %j", (fields) => {
    expect(parseTargetWithOverlay({ ...overlayTarget, ...fields })).toEqual({
      url: `${SERVER}/star.tar.gz`, size: 1024, sha256: SHA_A,
    });
  });
  it("accepts a same-origin manifest and resolves relative target URLs", () => {
    const manifest = parseStarRuntimeManifest(manifestRaw(), SERVER);
    expect(manifest).not.toBeNull();
    expect(manifest?.version).toBe("1.2.3");
    expect(manifest?.minShellVersion).toBe("0.3.0");
    expect(manifest?.targets["darwin-arm64"]).toEqual({
      url: `${SERVER}/downloads/star-runtime/1.2.3-darwin-arm64.tar.gz`,
      sha256: SHA_A,
      size: 1024,
      kind: "tar.gz",
    });
    expect(manifest?.targets["darwin-x64"]?.kind).toBeUndefined();
  });

  it("drops a cross-origin target instead of trusting it", () => {
    const manifest = parseStarRuntimeManifest(
      manifestRaw({
        targets: {
          "darwin-arm64": {
            url: "https://evil.example.com/star.tar.gz",
            sha256: SHA_A,
            size: 1024,
          },
        },
      }),
      SERVER,
    );
    expect(manifest).not.toBeNull();
    expect(manifest?.targets["darwin-arm64"]).toBeUndefined();
  });

  it("drops protocol-relative and unsafe target URLs", () => {
    for (const url of ["//evil.example.com/star.tgz", "file:///etc/passwd", "javascript:alert(1)"]) {
      const manifest = parseStarRuntimeManifest(
        manifestRaw({ targets: { "darwin-arm64": { url, sha256: SHA_A, size: 10 } } }),
        SERVER,
      );
      expect(manifest?.targets["darwin-arm64"]).toBeUndefined();
    }
  });

  it("rejects a bad checksum, size, kind, or semver", () => {
    const badSha = parseStarRuntimeManifest(
      manifestRaw({ targets: { "darwin-arm64": { url: "/star.tgz", sha256: "xyz", size: 10 } } }),
      SERVER,
    );
    expect(badSha?.targets["darwin-arm64"]).toBeUndefined();

    const tooLarge = parseStarRuntimeManifest(
      manifestRaw({
        targets: {
          "darwin-arm64": { url: "/star.tgz", sha256: SHA_A, size: MAX_STAR_RUNTIME_ARCHIVE_BYTES + 1 },
        },
      }),
      SERVER,
    );
    expect(tooLarge?.targets["darwin-arm64"]).toBeUndefined();

    const badKind = parseStarRuntimeManifest(
      manifestRaw({
        targets: { "darwin-arm64": { url: "/star.tgz", sha256: SHA_A, size: 10, kind: "dmg" } },
      }),
      SERVER,
    );
    expect(badKind?.targets["darwin-arm64"]).toBeUndefined();

    expect(parseStarRuntimeManifest(manifestRaw({ version: "1.2" }), SERVER)).toBeNull();
    expect(parseStarRuntimeManifest(manifestRaw({ version: "01.2.3" }), SERVER)).toBeNull();
    expect(parseStarRuntimeManifest("not json", SERVER)).toBeNull();
    expect(parseStarRuntimeManifest(null, SERVER)).toBeNull();
  });
});

describe("resolveStarRuntimeTargetKey", () => {
  it("maps supported platform/arch pairs only", () => {
    expect(resolveStarRuntimeTargetKey("darwin", "arm64")).toBe("darwin-arm64");
    expect(resolveStarRuntimeTargetKey("darwin", "x64")).toBe("darwin-x64");
    expect(resolveStarRuntimeTargetKey("win32", "x64")).toBe("win32-x64");
    expect(resolveStarRuntimeTargetKey("linux", "x64")).toBeNull();
    expect(resolveStarRuntimeTargetKey("win32", "arm64")).toBeNull();
  });
});

describe("checkStarRuntimeUpdate", () => {
  async function run(
    raw: unknown,
    options: { shellVersion?: string; runtimeRoot?: string; repairMissingRuntime?: boolean } = {},
  ) {
    const runtimeRoot = options.runtimeRoot ?? (await makeTempDir());
    return checkStarRuntimeUpdate({
      serverUrl: SERVER,
      allowSelfSignedCert: false,
      runtimeRoot,
      shellVersion: options.shellVersion ?? "0.3.5",
      repairMissingRuntime: options.repairMissingRuntime ?? false,
      platform: "darwin",
      arch: "arm64",
      fetchImpl: fetchJson(raw),
    });
  }

  it("reports install-available when no pointer exists", async () => {
    const result = await run(manifestRaw());
    expect(result).toMatchObject({
      status: "install-available",
      currentVersion: null,
      version: "1.2.3",
      targetKey: "darwin-arm64",
    });
  });

  it("reports update-available and up-to-date against the pointer", async () => {
    const runtimeRoot = await makeTempDir();
    await writeFile(
      join(runtimeRoot, "current.json"),
      JSON.stringify({
        schemaVersion: 1,
        version: "1.0.0",
        runtimeDir: join(runtimeRoot, "releases", "1.0.0"),
        sha256: SHA_A,
        installedAt: "2026-11-01T00:00:00Z",
      }),
    );
    expect(await run(manifestRaw(), { runtimeRoot })).toMatchObject({
      status: "update-available",
      currentVersion: "1.0.0",
      version: "1.2.3",
    });
    expect(await run(manifestRaw({ version: "1.0.0" }), { runtimeRoot })).toMatchObject({
      status: "up-to-date",
      currentVersion: "1.0.0",
      latestVersion: "1.0.0",
    });
    expect(await run(manifestRaw({ version: "1.0.0" }), {
      runtimeRoot,
      repairMissingRuntime: true,
    })).toMatchObject({
      status: "update-available",
      currentVersion: "1.0.0",
      version: "1.0.0",
    });
  });

  it("refuses a shell older than minShellVersion", async () => {
    const result = await run(manifestRaw({ minShellVersion: "9.0.0" }));
    expect(result).toMatchObject({
      status: "incompatible-shell",
      minShellVersion: "9.0.0",
      shellVersion: "0.3.5",
    });
  });

  it("reports unsupported-platform for a platform with no target", async () => {
    const runtimeRoot = await makeTempDir();
    const result = await checkStarRuntimeUpdate({
      serverUrl: SERVER,
      allowSelfSignedCert: false,
      runtimeRoot,
      shellVersion: "0.3.5",
      platform: "linux",
      arch: "x64",
      fetchImpl: fetchJson(manifestRaw()),
    });
    expect(result.status).toBe("unsupported-platform");
  });

  it("surfaces HTTP errors and a missing feed", async () => {
    const runtimeRoot = await makeTempDir();
    const base = {
      serverUrl: SERVER,
      allowSelfSignedCert: false,
      runtimeRoot,
      shellVersion: "0.3.5",
      platform: "darwin" as const,
      arch: "arm64",
    };
    expect((await checkStarRuntimeUpdate({ ...base, fetchImpl: fetchJson({}, 404) })).status).toBe(
      "error",
    );
    expect((await checkStarRuntimeUpdate({ ...base, fetchImpl: fetchJson({}, 500) })).status).toBe(
      "error",
    );
  });

  it("follows same-origin redirects and refuses cross-origin ones", async () => {
    const runtimeRoot = await makeTempDir();
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (url: string): Promise<UpdateHttpResponse> => {
      calls.push(url);
      if (calls.length === 1) {
        return { status: 302, body: "", location: "/downloads/star-runtime/moved.json" };
      }
      return { status: 200, body: JSON.stringify(manifestRaw()) };
    });
    const result = await checkStarRuntimeUpdate({
      serverUrl: SERVER,
      allowSelfSignedCert: false,
      runtimeRoot,
      shellVersion: "0.3.5",
      platform: "darwin",
      arch: "arm64",
      fetchImpl,
    });
    expect(result.status).toBe("install-available");
    expect(calls[1]).toBe(`${SERVER}/downloads/star-runtime/moved.json`);

    const crossOrigin = vi.fn(
      async (): Promise<UpdateHttpResponse> => ({
        status: 302,
        body: "",
        location: "https://evil.example.com/latest.json",
      }),
    );
    expect(
      (
        await checkStarRuntimeUpdate({
          serverUrl: SERVER,
          allowSelfSignedCert: false,
          runtimeRoot,
          shellVersion: "0.3.5",
          platform: "darwin",
          arch: "arm64",
          fetchImpl: crossOrigin,
        })
      ).status,
    ).toBe("error");
  });
});

function streamFromBuffer(
  chunks: Buffer[],
  headers: Record<string, string | string[]> = {},
): UpdateStreamOpenResult {
  return {
    stream: {
      headers,
      start(handlers) {
        for (const chunk of chunks) handlers.onData(chunk);
        handlers.onEnd();
      },
      destroy() {
        // No-op: the fake stream is already finished.
      },
    },
  };
}

describe("downloadAndVerifyStarRuntime", () => {
  it("streams the archive and verifies the SHA-256", async () => {
    const dir = await makeTempDir();
    const payload = Buffer.from("star-runtime-archive");
    const sha256 = createHash("sha256").update(payload).digest("hex");
    const destinationPath = join(dir, "runtime.tar.gz");
    const onProgress = vi.fn();

    const result = await downloadAndVerifyStarRuntime({
      url: "/downloads/star-runtime/1.2.3.tar.gz",
      serverUrl: SERVER,
      allowSelfSignedCert: false,
      expectedSha256: sha256,
      expectedSize: payload.length,
      destinationPath,
      openStreamImpl: vi.fn(async () => streamFromBuffer([payload])),
      onProgress,
    });

    expect(result.sha256).toBe(sha256);
    expect((await readFile(destinationPath)).equals(payload)).toBe(true);
    expect(onProgress).toHaveBeenCalled();
  });

  it("deletes the partial file on a checksum mismatch", async () => {
    const dir = await makeTempDir();
    const destinationPath = join(dir, "runtime.tar.gz");
    await expect(
      downloadAndVerifyStarRuntime({
        url: "/downloads/star-runtime/1.2.3.tar.gz",
        serverUrl: SERVER,
        allowSelfSignedCert: false,
        expectedSha256: SHA_A,
        destinationPath,
        openStreamImpl: vi.fn(async () => streamFromBuffer([Buffer.from("tampered")])),
      }),
    ).rejects.toThrow(/SHA-256/);
    await expect(lstat(destinationPath)).rejects.toThrow();
  });

  it("rejects a cross-origin redirect", async () => {
    const dir = await makeTempDir();
    const destinationPath = join(dir, "runtime.tar.gz");
    const openStreamImpl: UpdateStreamOpener = vi.fn(async () => ({
      redirect: "https://evil.example.com/star.tar.gz",
    }));
    await expect(
      downloadAndVerifyStarRuntime({
        url: "/downloads/star-runtime/1.2.3.tar.gz",
        serverUrl: SERVER,
        allowSelfSignedCert: false,
        expectedSha256: SHA_A,
        destinationPath,
        openStreamImpl,
      }),
    ).rejects.toThrow(/another origin/);
    await expect(lstat(destinationPath)).rejects.toThrow();
  });

  it("verifies a real Ed25519 signature and rejects a tampered one", async () => {
    const dir = await makeTempDir();
    const payload = Buffer.from("signed star runtime");
    const sha256 = createHash("sha256").update(payload).digest("hex");
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const signature = sign(null, payload, privateKey).toString("base64");

    expect(verifyEd25519Signature(payload, signature, publicKeyPem)).toBe(true);
    expect(
      verifyEd25519Signature(Buffer.from("tampered"), signature, publicKeyPem),
    ).toBe(false);
    expect(verifyEd25519Signature(payload, "not base64!!!", publicKeyPem)).toBe(false);
    expect(verifyEd25519Signature(payload, signature, "not a key")).toBe(false);

    const destinationPath = join(dir, "signed.tar.gz");
    const result = await downloadAndVerifyStarRuntime({
      url: "/downloads/star-runtime/1.2.3.tar.gz",
      serverUrl: SERVER,
      allowSelfSignedCert: false,
      expectedSha256: sha256,
      destinationPath,
      signatureBase64: signature,
      publicKeyPem,
      openStreamImpl: vi.fn(async () => streamFromBuffer([payload])),
    });
    expect(result.sha256).toBe(sha256);

    const badDestination = join(dir, "bad.tar.gz");
    await expect(
      downloadAndVerifyStarRuntime({
        url: "/downloads/star-runtime/1.2.3.tar.gz",
        serverUrl: SERVER,
        allowSelfSignedCert: false,
        expectedSha256: sha256,
        destinationPath: badDestination,
        signatureBase64: Buffer.from("wrong-signature").toString("base64"),
        publicKeyPem,
        openStreamImpl: vi.fn(async () => streamFromBuffer([payload])),
      }),
    ).rejects.toThrow(/signature/);
    await expect(lstat(badDestination)).rejects.toThrow();
  });
});

describe("archive inspection", () => {
  it("rejects absolute paths and path traversal entries", () => {
    expect(inspectArchiveEntries("release/runtime-manifest.json\nrelease/bin/x\n")).toEqual({
      ok: true,
    });
    expect(inspectArchiveEntries("/etc/passwd\n").ok).toBe(false);
    expect(inspectArchiveEntries("release/../../escape\n").ok).toBe(false);
    expect(inspectArchiveEntries("C:/Windows/system32\n").ok).toBe(false);
  });

  it("allows overlay components and rejects base or escaping entries", () => {
    expect(inspectOverlayArchiveEntries([
      "./application/app.mjs", "bin/workbench.mjs", "native-skills/skill",
      "bundled-skills/skill", "runtime-manifest.json",
    ].join("\n"))).toEqual({ ok: true });
    for (const entry of ["node/bin/node", "./openclaw/a", "././channels/a", "tools\\a", "../escape", "/absolute"]) {
      expect(inspectOverlayArchiveEntries(entry).ok, entry).toBe(false);
    }
  });

  it("preserves valid base metadata and omits both fields when either is invalid", () => {
    const manifest = {
      version: "1.2.3",
      entry: { node: "node/node", gateway: "bin/gw.mjs", workbench: "bin/wb.mjs" },
      baseKey: SHA_A.toUpperCase(),
      baseComponents: ["tools", "openclaw", "node"],
    };
    const releaseDir = "/runtime/releases/1.2.3";
    expect(validateStarRuntimeManifestFile(manifest, releaseDir)?.manifest).toMatchObject({
      baseKey: SHA_A,
      baseComponents: ["node", "openclaw", "tools"],
    });
    for (const invalid of [{ baseKey: "bad" }, { baseComponents: ["node"] }]) {
      expect(validateStarRuntimeManifestFile({ ...manifest, ...invalid }, releaseDir)?.manifest).toEqual({
        version: manifest.version,
        entry: manifest.entry,
      });
    }
  });

  it("rejects manifest entries that escape the release", () => {
    const base = {
      schemaVersion: 1,
      version: "1.2.3",
      entry: { node: "node/node", gateway: "bin/gw.mjs", workbench: "bin/wb.mjs" },
    };
    expect(validateStarRuntimeManifestFile(base, "/runtime/releases/1.2.3")).not.toBeNull();
    expect(
      validateStarRuntimeManifestFile(
        { ...base, entry: { ...base.entry, node: "../../outside" } },
        "/runtime/releases/1.2.3",
      ),
    ).toBeNull();
    expect(
      validateStarRuntimeManifestFile(
        { ...base, entry: { ...base.entry, gateway: "/abs/gateway" } },
        "/runtime/releases/1.2.3",
      ),
    ).toBeNull();
    expect(
      validateStarRuntimeManifestFile({ ...base, version: "bad" }, "/runtime/releases/1.2.3"),
    ).toBeNull();
  });
});

/** Builds a real tar.gz whose manifest points at the fixture entry points. */
async function buildReleaseArchive(
  root: string,
  version: string,
  baseKey?: string,
  host?: { actual: string; sdk?: string },
): Promise<{ archivePath: string; sha256: string; size: number }> {
  const source = join(root, `src-${version}`);
  await mkdir(join(source, "node", "bin"), { recursive: true });
  await mkdir(join(source, "bin"), { recursive: true });
  await mkdir(join(source, "application"), { recursive: true });
  await mkdir(join(source, "openclaw"), { recursive: true });
  await writeFile(join(source, "node", "bin", "node"), "#!/bin/sh\n", { mode: 0o755 });
  await writeFile(join(source, "node", "license"), "Node license");
  await writeFile(join(source, "openclaw", "index.mjs"), "OpenClaw base");
  if (host) {
    const dir = join(source, "openclaw", "node_modules", "openclaw");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "openclaw.mjs"), "export {};");
    await writeFile(join(dir, "package.json"), JSON.stringify({ name: "openclaw", version: host.actual }));
    if (host.sdk) {
      const sdk = join(source, "channels", "node_modules", "openclaw");
      await mkdir(sdk, { recursive: true });
      await writeFile(join(sdk, "package.json"), JSON.stringify({ name: "openclaw", version: host.sdk }));
    }
  }
  await writeFile(join(source, "application", "version"), version);
  await writeFile(join(source, "bin", "openclaw-gateway.mjs"), "export {};\n");
  await writeFile(join(source, "bin", "workbench.mjs"), "export {};\n");
  await writeFile(
    join(source, "runtime-manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      version,
      target: "darwin-arm64",
      nodeVersion: "22.11.0",
      openclawVersion: host ? "2026.12.10" : "0.1.9",
      ...(baseKey ? { baseKey, baseComponents: overlayTarget.baseComponents } : {}),
      entry: {
        node: "node/bin/node",
        gateway: "bin/openclaw-gateway.mjs",
        workbench: "bin/workbench.mjs",
      },
    }),
  );
  const archivePath = join(root, `release-${version}.tar.gz`);
  execFileSync("tar", ["-czf", archivePath, "-C", source, "."]);
  const bytes = await readFile(archivePath);
  return {
    archivePath,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    size: bytes.length,
  };
}

function streamFromFile(archivePath: string): UpdateStreamOpener {
  return vi.fn(async () => {
    const bytes = await readFile(archivePath);
    return streamFromBuffer([bytes], { "content-length": String(bytes.length) });
  });
}

describe("extractStarRuntimeArchive", () => {
  it("extracts a real tar.gz and resolves the manifest entry points", async () => {
    const root = await makeTempDir();
    const { archivePath } = await buildReleaseArchive(root, "1.2.3");
    const dest = join(root, "extracted");

    const extracted = await extractStarRuntimeArchive(archivePath, dest);
    expect(extracted.manifest.version).toBe("1.2.3");
    expect(extracted.entry.node).toBe(join(dest, "node", "bin", "node"));
    expect(extracted.entry.gateway).toBe(join(dest, "bin", "openclaw-gateway.mjs"));
    expect(extracted.entry.workbench).toBe(join(dest, "bin", "workbench.mjs"));
  });

  it("refuses an archive that extracts a symbolic link", async () => {
    const root = await makeTempDir();
    const source = join(root, "symlink-src");
    await mkdir(join(source, "bin"), { recursive: true });
    await symlink("/etc/passwd", join(source, "bin", "link"));
    const archivePath = join(root, "symlink.tar.gz");
    execFileSync("tar", ["-czf", archivePath, "-C", source, "."]);

    await expect(
      extractStarRuntimeArchive(archivePath, join(root, "out")),
    ).rejects.toThrow(/symbolic link/);
  });

  it("refuses a path traversal listing before extracting", async () => {
    const root = await makeTempDir();
    const archivePath = join(root, "fake.tar.gz");
    await writeFile(archivePath, "not really an archive");
    const execFileImpl = (
      _file: string,
      args: string[],
      callback: (error: Error | null, stdout?: string, stderr?: string) => void,
    ): void => {
      if (args[0] === "-tzf") callback(null, "release/../../escape\n");
      else callback(null, "");
    };
    await expect(
      extractStarRuntimeArchive(archivePath, join(root, "out"), { execFileImpl }),
    ).rejects.toThrow(/path traversal/);
  });

  it("uses Windows System32 bsdtar for .zip inspection and extraction to avoid Git Bash GNU tar", async () => {
    const root = await makeTempDir();
    const archivePath = join(root, "star-runtime-0.2.20-win32-x64.zip");
    const dest = join(root, "out");
    await writeFile(archivePath, "zip-bytes");
    const calls: Array<{ file: string; args: string[] }> = [];
    const execFileImpl = (
      file: string,
      args: string[],
      callback: (error: Error | null, stdout?: string, stderr?: string) => void,
    ): void => {
      calls.push({ file, args });
      if (args[0] === "-tf") {
        callback(null, "runtime-manifest.json\nnode/node.exe\nbin/openclaw-gateway.mjs\nbin/workbench.mjs\n");
        return;
      }
      void (async () => {
        await mkdir(join(dest, "node"), { recursive: true });
        await mkdir(join(dest, "bin"), { recursive: true });
        await writeFile(join(dest, "node", "node.exe"), "pe");
        await writeFile(join(dest, "bin", "openclaw-gateway.mjs"), "export {};\n");
        await writeFile(join(dest, "bin", "workbench.mjs"), "export {};\n");
        await writeFile(
          join(dest, "runtime-manifest.json"),
          JSON.stringify({
            schemaVersion: 1,
            version: "0.2.20",
            target: "win32-x64",
            entry: {
              node: "node/node.exe",
              gateway: "bin/openclaw-gateway.mjs",
              workbench: "bin/workbench.mjs",
            },
          }),
        );
        callback(null, "");
      })();
    };
    const extracted = await extractStarRuntimeArchive(archivePath, dest, {
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      execFileImpl,
    });
    expect(extracted.manifest.version).toBe("0.2.20");
    expect(calls).toEqual([
      { file: "C:\\Windows\\System32\\tar.exe", args: ["-tf", archivePath] },
      { file: "C:\\Windows\\System32\\tar.exe", args: ["-xf", archivePath, "-C", dest] },
    ]);
  });
});

describe("installStarRuntime and rollback", () => {
  async function install(
    runtimeRoot: string,
    version: string,
    options: { wrongSha?: boolean } = {},
  ) {
    const built = await buildReleaseArchive(runtimeRoot, version);
    return installStarRuntime({
      runtimeRoot,
      serverUrl: SERVER,
      allowSelfSignedCert: false,
      version,
      target: {
        url: `/downloads/star-runtime/${version}.tar.gz`,
        sha256: options.wrongSha ? SHA_A : built.sha256,
        size: built.size,
        kind: "tar.gz",
      },
      openStreamImpl: streamFromFile(built.archivePath),
      onProgress: vi.fn(),
    });
  }

  it.each([
    { actual: "2026.11.1", sdk: "2026.12.10", reason: "bundled OpenClaw" },
    { actual: "2026.12.10", sdk: "2026.12.6", reason: "channel SDK" },
    { actual: "2026.12.10", sdk: "2026.12.10", reason: null },
  ])("validates the real host and channel SDK before switching ($actual, $sdk)", async ({ actual, sdk, reason }) => {
    const runtimeRoot = await makeTempDir();
    expect((await install(runtimeRoot, "1.0.0")).ok).toBe(true);
    const version = "1.1.0";
    const built = await buildReleaseArchive(runtimeRoot, version, undefined, { actual, sdk });
    const options = {
      runtimeRoot, serverUrl: SERVER, allowSelfSignedCert: false, version,
      target: { ...built, url: "/star.tar.gz", openclawVersion: "2026.12.10" },
      openStreamImpl: streamFromFile(built.archivePath),
    };
    const mismatch = await installStarRuntime({ ...options, target: { ...options.target, nodeVersion: "24.24.0" } });
    expect(mismatch).toMatchObject({ ok: false, error: expect.stringContaining("announced version") });
    expect((await readStarRuntimeCurrent(runtimeRoot))?.version).toBe("1.0.0");
    const result = await installStarRuntime(options);
    if (reason) expect(result).toMatchObject({ ok: false, error: expect.stringContaining(reason) });
    else expect(result).toMatchObject({ ok: true, installMode: "full" });
    expect((await readStarRuntimeCurrent(runtimeRoot))?.version).toBe(reason ? "1.0.0" : version);
    expect(await readdir(join(runtimeRoot, "tmp"))).toEqual([]);
  });

  it("switches current.json atomically and preserves the previous version", async () => {
    const runtimeRoot = await makeTempDir();
    const first = await install(runtimeRoot, "1.0.0");
    expect(first.ok).toBe(true);
    expect(await readStarRuntimeCurrent(runtimeRoot)).toMatchObject({
      version: "1.0.0",
      runtimeDir: join(runtimeRoot, "releases", "1.0.0"),
    });
    expect(await canRollbackStarRuntime(runtimeRoot)).toBe(false);

    const second = await install(runtimeRoot, "1.1.0");
    expect(second.ok).toBe(true);
    const pointer = await readStarRuntimeCurrent(runtimeRoot);
    expect(pointer).toMatchObject({
      version: "1.1.0",
      previousVersion: "1.0.0",
      previousRuntimeDir: join(runtimeRoot, "releases", "1.0.0"),
    });
    expect(await canRollbackStarRuntime(runtimeRoot)).toBe(true);
    expect((await readdir(join(runtimeRoot, "releases"))).sort()).toEqual([
      "1.0.0",
      "1.1.0",
    ]);
    expect(await readdir(join(runtimeRoot, "tmp"))).toEqual([]);
    const mode = (await lstat(join(runtimeRoot, "current.json"))).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it("keeps the existing pointer when the checksum fails", async () => {
    const runtimeRoot = await makeTempDir();
    expect((await install(runtimeRoot, "1.0.0")).ok).toBe(true);
    const failed = await install(runtimeRoot, "1.1.0", { wrongSha: true });
    expect(failed.ok).toBe(false);
    expect((await readStarRuntimeCurrent(runtimeRoot))?.version).toBe("1.0.0");
    expect(await readdir(join(runtimeRoot, "tmp"))).toEqual([]);
  });

  it("rolls back to the previous release and makes the rollback reversible", async () => {
    const runtimeRoot = await makeTempDir();
    await install(runtimeRoot, "1.0.0");
    await install(runtimeRoot, "1.1.0");

    const rolledBack = await rollbackStarRuntime(runtimeRoot);
    expect(rolledBack.ok).toBe(true);
    expect(await readStarRuntimeCurrent(runtimeRoot)).toMatchObject({
      version: "1.0.0",
      previousVersion: "1.1.0",
    });
    expect(await canRollbackStarRuntime(runtimeRoot)).toBe(true);
  });

  it.each([
    join("channels", "node_modules", "sample-plugin"),
    join("channels", "node_modules", "@example", "sample-plugin"),
    join("openclaw", "extensions", "sample-plugin"),
    join("openclaw", "node_modules", "openclaw", "extensions", "sample-plugin"),
  ])("refuses rollback with a hard-linked manifest in %s", async (pluginDir) => {
    const runtimeRoot = await makeTempDir();
    const options = { dataDir: join(runtimeRoot, "profile") };
    expect((await install(runtimeRoot, "1.0.0")).ok).toBe(true);
    expect((await install(runtimeRoot, "1.1.0")).ok).toBe(true);
    const previous = join(runtimeRoot, "releases", "1.0.0");
    const current = join(runtimeRoot, "releases", "1.1.0");
    const manifest = join(previous, pluginDir, "openclaw.plugin.json");
    await mkdir(join(previous, pluginDir), { recursive: true });
    await mkdir(join(current, pluginDir), { recursive: true });
    await writeFile(manifest, "{}");
    await link(join(previous, "node", "license"), join(previous, "node", "license-copy"));
    expect(await canRollbackStarRuntime(runtimeRoot, options)).toBe(true);

    const pointer = join(runtimeRoot, "current.json");
    const before = await readFile(pointer, "utf8");
    const sharedManifest = join(current, pluginDir, "openclaw.plugin.json");
    await link(manifest, sharedManifest);
    expect((await lstat(manifest)).nlink).toBe(2);
    expect(await canRollbackStarRuntime(runtimeRoot, options)).toBe(false);
    expect(await rollbackStarRuntime(runtimeRoot, options)).toMatchObject({ ok: false, error: expect.stringContaining("hard-linked") });
    expect(await readFile(pointer, "utf8")).toBe(before);
    expect((await lstat(manifest)).nlink).toBe(2);

    await rm(sharedManifest);
    expect(await rollbackStarRuntime(runtimeRoot, options)).toMatchObject({ ok: true, pointer: { runtimeDir: previous } });
  });

  it("refuses a redirected channel tree without inspecting its target", async () => {
    const runtimeRoot = await makeTempDir();
    expect((await install(runtimeRoot, "1.0.0")).ok).toBe(true);
    expect((await install(runtimeRoot, "1.1.0")).ok).toBe(true);
    const target = join(runtimeRoot, "redirected");
    const channels = join(runtimeRoot, "releases", "1.0.0", "channels");
    await mkdir(join(target, "node_modules"), { recursive: true });
    await symlink(target, channels, "junction");
    const stat = vi.fn((path: string) => lstat(path));
    const options = { dataDir: join(runtimeRoot, "profile"), fs: { lstat: stat } };
    expect(await canRollbackStarRuntime(runtimeRoot, options)).toBe(false);
    expect(await rollbackStarRuntime(runtimeRoot, options)).toMatchObject({ ok: false });
    expect(stat).not.toHaveBeenCalledWith(join(channels, "node_modules"));
  });

  it("reports a clear error when there is nothing to roll back to", async () => {
    const runtimeRoot = await makeTempDir();
    expect((await rollbackStarRuntime(runtimeRoot)).ok).toBe(false);
    await install(runtimeRoot, "1.0.0");
    const result = await rollbackStarRuntime(runtimeRoot);
    expect(result).toMatchObject({ ok: false });
  });

  it("removes the temporary tree even when extraction fails", async () => {
    const runtimeRoot = await makeTempDir();
    const badArchive = join(runtimeRoot, "bad.tar.gz");
    await writeFile(badArchive, "garbage");
    const result = await installStarRuntime({
      runtimeRoot,
      serverUrl: SERVER,
      allowSelfSignedCert: false,
      version: "2.0.0",
      target: {
        url: "/downloads/star-runtime/2.0.0.tar.gz",
        sha256: createHash("sha256").update("garbage").digest("hex"),
        size: 7,
        kind: "tar.gz",
      },
      openStreamImpl: streamFromFile(badArchive),
    });
    expect(result.ok).toBe(false);
    expect(await readdir(join(runtimeRoot, "tmp"))).toEqual([]);
  });

  it("infers .zip archive kind from target URL when latest.json omits target.kind", async () => {
    const runtimeRoot = await makeTempDir();
    const fakeZipPath = join(runtimeRoot, "star-runtime-0.2.20-win32-x64.zip");
    const zipBytes = Buffer.from("PK\x03\x04win32-zip-fixture");
    await writeFile(fakeZipPath, zipBytes);
    const calls: Array<{ file: string; args: string[] }> = [];

    const result = await installStarRuntime({
      runtimeRoot,
      serverUrl: SERVER,
      allowSelfSignedCert: false,
      version: "0.2.20",
      platform: "win32",
      target: {
        url: "/downloads/star-runtime/star-runtime-0.2.20-win32-x64.zip",
        sha256: createHash("sha256").update(zipBytes).digest("hex"),
        size: zipBytes.length,
      },
      openStreamImpl: streamFromFile(fakeZipPath),
      execFileImpl: (file, args, callback) => {
        calls.push({ file, args });
        if (args[0] === "-tf") {
          callback(null, "runtime-manifest.json\nnode/node.exe\nbin/openclaw-gateway.mjs\nbin/workbench.mjs\n");
          return;
        }
        const dest = args[3]!;
        void (async () => {
          await mkdir(join(dest, "node"), { recursive: true });
          await mkdir(join(dest, "bin"), { recursive: true });
          await writeFile(join(dest, "node", "node.exe"), "pe");
          await writeFile(join(dest, "bin", "openclaw-gateway.mjs"), "export {};\n");
          await writeFile(join(dest, "bin", "workbench.mjs"), "export {};\n");
          await writeFile(
            join(dest, "runtime-manifest.json"),
            JSON.stringify({
              schemaVersion: 1,
              version: "0.2.20",
              target: "win32-x64",
              entry: {
                node: "node/node.exe",
                gateway: "bin/openclaw-gateway.mjs",
                workbench: "bin/workbench.mjs",
              },
            }),
          );
          callback(null, "");
        })();
      },
    });

    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.args[0]).toBe("-tf");
    expect(calls[0]?.args[1]).toMatch(/\.zip$/);
    expect(calls[1]?.args[0]).toBe("-xf");
    expect(calls[1]?.args[1]).toMatch(/\.zip$/);
  });
});

describe("Star runtime overlay installation", () => {
  const oldVersion = "1.0.0";
  const version = "1.1.0";
  const fullUrl = "/star.tar.gz";

  async function setup({ donorKey = SHA_A, installDonor = true, includeBase = false } = {}) {
    const runtimeRoot = await makeTempDir();
    const common = { runtimeRoot, serverUrl: SERVER, allowSelfSignedCert: false };
    if (installDonor) {
      const donor = await buildReleaseArchive(runtimeRoot, oldVersion, donorKey);
      expect(await installStarRuntime({
        ...common,
        version: oldVersion,
        target: { ...donor, url: fullUrl },
        openStreamImpl: streamFromFile(donor.archivePath),
      })).toMatchObject({ ok: true, installMode: "full" });
    }
    const full = await buildReleaseArchive(runtimeRoot, version, SHA_A);
    const overlayPath = join(runtimeRoot, "overlay.tar.gz");
    const entries = ["application", "bin", "runtime-manifest.json"];
    if (includeBase) entries.push("node");
    execFileSync("tar", ["-czf", overlayPath, "-C", join(runtimeRoot, `src-${version}`), ...entries]);
    const overlayBytes = await readFile(overlayPath);
    const target = {
      url: fullUrl,
      sha256: full.sha256,
      size: full.size,
      overlay: {
        ...overlayTarget,
        sha256: createHash("sha256").update(overlayBytes).digest("hex"),
        size: overlayBytes.length,
      },
    };
    const openStreamImpl = vi.fn(async (url: string) => {
      if (url === `${SERVER}${target.overlay.url}`) return streamFromBuffer([overlayBytes]);
      if (url === `${SERVER}${fullUrl}`) return streamFromBuffer([await readFile(full.archivePath)]);
      throw new Error(`Unexpected download: ${url}`);
    });
    return {
      options: { ...common, version, target, openStreamImpl },
      overlayBytes,
      donorDir: join(runtimeRoot, "releases", oldVersion),
      releaseDir: join(runtimeRoot, "releases", version),
    };
  }

  async function expectOverlayFiles(releaseDir: string) {
    expect(await readFile(join(releaseDir, "node", "bin", "node"), "utf8")).toBe("#!/bin/sh\n");
    expect(await readFile(join(releaseDir, "openclaw", "index.mjs"), "utf8")).toBe("OpenClaw base");
    expect(await readFile(join(releaseDir, "application", "version"), "utf8")).toBe(version);
    for (const entry of await readdir(releaseDir, { recursive: true })) {
      expect((await lstat(join(releaseDir, entry))).isSymbolicLink(), entry).toBe(false);
    }
  }

  it.skipIf(process.platform !== "darwin")("downloads only the overlay and clones the base with macOS cp", async () => {
    const { options, donorDir, releaseDir } = await setup();
    const onProgress = vi.fn();
    const cloned: string[] = [];
    const execFileImpl: StarInstallerExecFile = (file, args, callback) => {
      execFile(file, args, (error, stdout) => {
        if (!error && file === "/bin/cp" && args[0] === "-cRp") cloned.push(args[1]!);
        callback(error, stdout);
      });
    };
    expect(await installStarRuntime({ ...options, execFileImpl, onProgress })).toMatchObject({
      ok: true,
      installMode: "overlay",
      pointer: { version, previousRuntimeDir: donorDir, sha256: options.target.sha256 },
    });
    expect(cloned).toEqual([join(donorDir, "node"), join(donorDir, "openclaw")]);
    expect(options.openStreamImpl.mock.calls).toEqual([[`${SERVER}${overlayTarget.url}`, expect.anything()]]);
    expect(onProgress).toHaveBeenCalledWith(expect.objectContaining({
      message: "Assembling Star runtime from local base…",
    }));
    await expectOverlayFiles(releaseDir);
    const nodePath = join("node", "bin", "node");
    expect((await lstat(join(releaseDir, nodePath))).ino).not.toBe((await lstat(join(donorDir, nodePath))).ino);
    expect(await readFile(join(donorDir, "application", "version"), "utf8")).toBe(oldVersion);
    expect(await rollbackStarRuntime(options.runtimeRoot)).toMatchObject({ ok: true, pointer: { version: oldVersion } });
    expect(await readdir(join(options.runtimeRoot, "tmp"))).toEqual([]);
  });

  it.skipIf(process.platform !== "darwin")("clears a partial macOS clone before copying the base", async () => {
    const { options, releaseDir } = await setup();
    const copies: string[] = [];
    const execFileImpl: StarInstallerExecFile = (file, args, callback) => {
      const dest = args[2]!;
      if (file === "/bin/cp" && args[0] === "-cRp") {
        void mkdir(dest).then(
          () => callback(new Error("Clone unavailable")),
          (error: Error) => callback(error),
        );
        return;
      }
      if (file === "/bin/cp" && args[0] === "-pR") copies.push(dest);
      execFile(file, args, (error, stdout) => callback(error, stdout));
    };
    expect(await installStarRuntime({ ...options, execFileImpl })).toMatchObject({
      ok: true, installMode: "overlay",
    });
    expect(copies).toHaveLength(2);
    await expectOverlayFiles(releaseDir);
  });

  it.each([true, false])("verifies the overlay signature with a configured key (valid=%s)", async (valid) => {
    const { options, overlayBytes } = await setup();
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const signaturePublicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const signedBytes = valid ? overlayBytes : Buffer.from("different archive");
    const signature = sign(null, signedBytes, privateKey).toString("base64");
    expect(await installStarRuntime({
      ...options,
      target: { ...options.target, overlay: { ...options.target.overlay, signature } },
      signaturePublicKeyPem,
    })).toMatchObject({ ok: true, installMode: valid ? "overlay" : "full" });
    const urls = options.openStreamImpl.mock.calls.map(([url]) => url);
    expect(urls).toEqual(valid ? [`${SERVER}${overlayTarget.url}`] : [`${SERVER}${overlayTarget.url}`, `${SERVER}${fullUrl}`]);
  });

  it("keeps plugin packages single-linked in both Windows releases, including after rollback", async () => {
    const { options, donorDir, releaseDir } = await setup();
    const plugin = join("openclaw", "extensions", "sample");
    const files = ["openclaw.plugin.json", "index.js", join("dist", "entry.js")];
    await mkdir(join(donorDir, plugin, "dist"), { recursive: true });
    for (const file of files) await writeFile(join(donorDir, plugin, file), file);
    const execFileImpl: StarInstallerExecFile = (file, args, callback) => {
      execFile(process.platform === "win32" ? file : "tar", args, (error, stdout) => callback(error, stdout));
    };
    expect(await installStarRuntime({ ...options, platform: "win32", execFileImpl }))
      .toMatchObject({ ok: true, installMode: "overlay" });
    for (const dir of [donorDir, releaseDir]) {
      for (const file of files) {
        const path = join(dir, plugin, file);
        expect((await lstat(path)).nlink, file).toBe(1);
        expect(await readFile(path, "utf8")).toBe(file);
      }
      expect((await lstat(join(dir, "openclaw", "index.mjs"))).nlink).toBe(2);
    }
    expect(await rollbackStarRuntime(options.runtimeRoot)).toMatchObject({ ok: true });
    expect((await readStarRuntimeCurrent(options.runtimeRoot))?.version).toBe(oldVersion);
    expect((await lstat(join(donorDir, plugin, "openclaw.plugin.json"))).nlink).toBe(1);
  });

  it.each([false, true])("clones via the Windows file path (EXDEV=%s)", async (crossVolume) => {
    const { options, donorDir, releaseDir } = await setup();
    const copy = vi.fn(copyFile);
    const link = vi.fn(async () => {
      throw Object.assign(new Error("Cross-volume link"), { code: "EXDEV" });
    });
    // On non-Windows hosts, use the host tar while exercising the Windows clone path.
    const execFileImpl: StarInstallerExecFile = (file, args, callback) => {
      execFile(process.platform === "win32" ? file : "tar", args, (error, stdout) => callback(error, stdout));
    };
    expect(await installStarRuntime({
      ...options,
      platform: "win32",
      execFileImpl,
      ...(crossVolume ? { fs: { link, copyFile: copy } } : {}),
    })).toMatchObject({ ok: true, installMode: "overlay" });
    expect(options.openStreamImpl.mock.calls.map(([url]) => url)).toEqual([`${SERVER}${overlayTarget.url}`]);
    await expectOverlayFiles(releaseDir);
    const path = join("node", "bin", "node");
    const node = await lstat(join(releaseDir, path));
    const donorNode = await lstat(join(donorDir, path));
    if (crossVolume) {
      expect(node.ino).not.toBe(donorNode.ino);
      expect(link).toHaveBeenCalledTimes(2);
      expect(copy).toHaveBeenCalledTimes(3);
    } else {
      expect(node.ino).toBe(donorNode.ino);
      expect(node.nlink).toBe(2);
    }
  });

  it.each([{ donorKey: SHA_B }, { installDonor: false }])("downloads only the full archive without a matching base (%j)", async (config) => {
    const { options } = await setup(config);
    expect(await installStarRuntime(options)).toMatchObject({ ok: true, installMode: "full" });
    expect(options.openStreamImpl.mock.calls.map(([url]) => url)).toEqual([`${SERVER}${fullUrl}`]);
  });

  it("uses the rollback release as the donor when the current base does not match", async () => {
    const { options, donorDir } = await setup();
    const other = await buildReleaseArchive(options.runtimeRoot, "1.0.1", SHA_B);
    expect(await installStarRuntime({
      ...options,
      version: "1.0.1",
      target: { ...other, url: fullUrl },
      openStreamImpl: streamFromFile(other.archivePath),
    })).toMatchObject({ ok: true });
    expect(await installStarRuntime(options)).toMatchObject({
      ok: true, installMode: "overlay", pointer: { previousVersion: "1.0.1" },
    });
    expect(options.openStreamImpl.mock.calls.map(([url]) => url)).toEqual([`${SERVER}${overlayTarget.url}`]);
    expect(await readFile(join(donorDir, "application", "version"), "utf8")).toBe(oldVersion);
  });

  it.each(["checksum", "HTTP error", "base entry", "donor symlink", "pointer write"])(
    "falls back to the full archive after an overlay failure (%s)", async (failure) => {
      const { options, donorDir, releaseDir } = await setup({ includeBase: failure === "base entry" });
      if (failure === "checksum") options.target.overlay.sha256 = SHA_B;
      if (failure === "HTTP error") options.openStreamImpl.mockRejectedValueOnce(new Error("HTTP 404"));
      if (failure === "donor symlink") {
        await symlink(join(donorDir, "node", "license"), join(donorDir, "openclaw", "invalid-link"));
      }
      let failedPointerWrite = false;
      expect(await installStarRuntime({
        ...options,
        fs: {
          rename: async (src, dest) => {
            if (failure === "pointer write" && dest === join(options.runtimeRoot, "current.json") && !failedPointerWrite) {
              failedPointerWrite = true;
              throw new Error("Pointer write failed");
            }
            await rename(src, dest);
          },
        },
      })).toMatchObject({ ok: true, installMode: "full", pointer: { previousRuntimeDir: donorDir } });
      expect(options.openStreamImpl.mock.calls.map(([url]) => url)).toEqual([
        `${SERVER}${overlayTarget.url}`, `${SERVER}${fullUrl}`,
      ]);
      await expectOverlayFiles(releaseDir);
      expect(await readdir(join(options.runtimeRoot, "tmp"))).toEqual([]);
    },
  );
});

describe("shouldAutoUpdateStarRuntime", () => {
  function decide(overrides: {
    starEnabled?: boolean;
    mode?: "local" | "attached" | "remote";
    autoUpdate?: boolean;
    currentlyInstalled?: boolean;
    checkStatus?: StarRuntimeCheckResult["status"];
    installInProgress?: boolean;
  } = {}): boolean {
    return shouldAutoUpdateStarRuntime({
      starEnabled: overrides.starEnabled ?? true,
      mode: overrides.mode ?? "local",
      ...(overrides.autoUpdate !== undefined
        ? { autoUpdate: overrides.autoUpdate }
        : {}),
      currentlyInstalled: overrides.currentlyInstalled ?? true,
      checkStatus: overrides.checkStatus ?? "update-available",
      installInProgress: overrides.installInProgress ?? false,
    });
  }

  it("updates by default when every condition holds", () => {
    expect(decide()).toBe(true);
    expect(decide({ autoUpdate: true })).toBe(true);
    expect(decide({ autoUpdate: undefined })).toBe(true);
  });

  it("honors an explicit autoUpdate opt-out", () => {
    expect(decide({ autoUpdate: false })).toBe(false);
  });

  it("requires an enabled managed Star installation", () => {
    expect(decide({ starEnabled: false })).toBe(false);
    expect(decide({ mode: "attached" })).toBe(false);
    expect(decide({ mode: "remote" })).toBe(false);
    expect(decide({ currentlyInstalled: false })).toBe(false);
  });

  it("only reacts to an available update, and never mid-install", () => {
    expect(decide({ checkStatus: "update-available" })).toBe(true);
    for (const status of [
      "install-available",
      "up-to-date",
      "unsupported-platform",
      "incompatible-shell",
      "error",
    ] as const) {
      expect(decide({ checkStatus: status })).toBe(false);
    }
    expect(decide({ installInProgress: true })).toBe(false);
  });
});
