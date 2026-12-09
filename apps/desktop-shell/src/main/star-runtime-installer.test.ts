// @vitest-environment node
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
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
  installStarRuntime,
  parseStarRuntimeManifest,
  readStarRuntimeCurrent,
  resolveStarRuntimeTargetKey,
  rollbackStarRuntime,
  shouldAutoUpdateStarRuntime,
  validateStarRuntimeManifestFile,
  verifyEd25519Signature,
  type StarRuntimeCheckResult,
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

describe("parseStarRuntimeManifest", () => {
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
    options: { shellVersion?: string; runtimeRoot?: string } = {},
  ) {
    const runtimeRoot = options.runtimeRoot ?? (await makeTempDir());
    return checkStarRuntimeUpdate({
      serverUrl: SERVER,
      allowSelfSignedCert: false,
      runtimeRoot,
      shellVersion: options.shellVersion ?? "0.3.5",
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
): Promise<{ archivePath: string; sha256: string; size: number }> {
  const source = join(root, `src-${version}`);
  await mkdir(join(source, "node", "bin"), { recursive: true });
  await mkdir(join(source, "bin"), { recursive: true });
  await writeFile(join(source, "node", "bin", "node"), "#!/bin/sh\n");
  await writeFile(join(source, "bin", "openclaw-gateway.mjs"), "export {};\n");
  await writeFile(join(source, "bin", "workbench.mjs"), "export {};\n");
  await writeFile(
    join(source, "runtime-manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      version,
      target: "darwin-arm64",
      nodeVersion: "22.11.0",
      openclawVersion: "0.1.9",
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
