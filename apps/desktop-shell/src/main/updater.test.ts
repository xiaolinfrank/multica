// @vitest-environment node
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildUpdateManifestUrl,
  buildWindowsInstallerArgs,
  canReplaceMacAppInPlace,
  checkForUpdates,
  compareSemver,
  downloadAndVerifyUpdate,
  isReadOnlyMacVolumePath,
  launchWindowsUpdate,
  MACOS_APPLY_UPDATE_SCRIPT,
  parseSemver,
  parseUpdateManifest,
  resolveMacAppBundlePath,
  resolveSameOriginUpdateUrl,
  resolveUpdateTargetKey,
  sha256Equals,
  stageAndLaunchMacUpdate,
  type AvailableUpdate,
  type ExecFileImpl,
  type SpawnImpl,
  type UpdateHttpFetcher,
  type UpdateResponseStream,
  type UpdateStreamOpener,
} from "./updater";

const serverUrl = "https://bayclaw.example.com";
const sha = (value: string): string =>
  createHash("sha256").update(value).digest("hex");

const tmpDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("parseSemver", () => {
  it("parses plain, v-prefixed, prerelease, and build versions", () => {
    expect(parseSemver("0.2.0")).toEqual({
      major: 0,
      minor: 2,
      patch: 0,
      prerelease: [],
    });
    expect(parseSemver("v1.2.3-beta.1")).toEqual({
      major: 1,
      minor: 2,
      patch: 3,
      prerelease: ["beta", "1"],
    });
    expect(parseSemver("1.0.0+build.5")).toMatchObject({ prerelease: [] });
  });

  it("rejects malformed versions", () => {
    for (const raw of [
      "01.0.0",
      "1.0",
      "1.0.0.0",
      "1.0.0-",
      " 1.0.0",
      "1.0.0 ",
      "abc",
      "1.0.0-beta.01",
      "-1.0.0",
      "",
    ]) {
      expect(parseSemver(raw)).toBeNull();
    }
  });
});

describe("compareSemver", () => {
  it("compares numeric components", () => {
    expect(compareSemver("1.0.0", "1.0.0")).toBe(0);
    expect(compareSemver("1.10.0", "1.9.0")).toBe(1);
    expect(compareSemver("0.1.0", "0.2.0")).toBe(-1);
  });

  it("ranks a stable release above its prereleases", () => {
    expect(compareSemver("1.0.0", "1.0.0-rc.1")).toBe(1);
    expect(compareSemver("1.0.0-rc.1", "1.0.0")).toBe(-1);
  });

  it("follows SemVer prerelease precedence", () => {
    expect(compareSemver("1.0.0-alpha", "1.0.0-alpha.1")).toBe(-1);
    expect(compareSemver("1.0.0-alpha.1", "1.0.0-alpha.beta")).toBe(-1);
    expect(compareSemver("1.0.0-alpha.beta", "1.0.0-beta")).toBe(-1);
    expect(compareSemver("1.0.0-beta", "1.0.0-beta.2")).toBe(-1);
    expect(compareSemver("1.0.0-beta.2", "1.0.0-beta.11")).toBe(-1);
    expect(compareSemver("1.0.0-1", "1.0.0-alpha")).toBe(-1);
  });

  it("returns null when either version is unparsable", () => {
    expect(compareSemver("nope", "1.0.0")).toBeNull();
    expect(compareSemver("1.0.0", "nope")).toBeNull();
  });
});

describe("resolveUpdateTargetKey", () => {
  it("maps supported platform/arch pairs", () => {
    expect(resolveUpdateTargetKey("darwin", "arm64")).toBe("darwin-arm64");
    expect(resolveUpdateTargetKey("darwin", "x64")).toBe("darwin-x64");
    expect(resolveUpdateTargetKey("win32", "x64")).toBe("win32-x64");
  });

  it("returns null for unsupported pairs", () => {
    expect(resolveUpdateTargetKey("linux", "x64")).toBeNull();
    expect(resolveUpdateTargetKey("win32", "arm64")).toBeNull();
    expect(resolveUpdateTargetKey("darwin", "ia32")).toBeNull();
  });
});

describe("buildUpdateManifestUrl", () => {
  it("resolves the default manifest path against the server", () => {
    expect(buildUpdateManifestUrl(serverUrl)).toBe(
      "https://bayclaw.example.com/downloads/shell/latest.json",
    );
    expect(buildUpdateManifestUrl("https://bayclaw.example.com/bayclaw")).toBe(
      "https://bayclaw.example.com/downloads/shell/latest.json",
    );
  });

  it("rejects unsafe servers and non-root manifest paths", () => {
    expect(buildUpdateManifestUrl("file:///tmp")).toBeNull();
    expect(buildUpdateManifestUrl("not a url")).toBeNull();
    expect(buildUpdateManifestUrl(serverUrl, "downloads/latest.json")).toBeNull();
    expect(buildUpdateManifestUrl(serverUrl, "//evil.example.com/latest.json")).toBeNull();
  });
});

describe("resolveSameOriginUpdateUrl", () => {
  it("resolves root-relative paths", () => {
    expect(resolveSameOriginUpdateUrl("/downloads/shell/a.zip", serverUrl)).toBe(
      "https://bayclaw.example.com/downloads/shell/a.zip",
    );
  });

  it("accepts absolute same-origin URLs", () => {
    expect(
      resolveSameOriginUpdateUrl("https://bayclaw.example.com/a.zip", serverUrl),
    ).toBe("https://bayclaw.example.com/a.zip");
  });

  it("rejects foreign origins and URL tricks", () => {
    for (const raw of [
      "https://evil.example.com/a.zip",
      "//evil.example.com/a.zip",
      "/\\evil.example.com/a.zip",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "ftp://bayclaw.example.com/a.zip",
      "a.zip",
      "",
      42,
    ]) {
      expect(resolveSameOriginUpdateUrl(raw, serverUrl)).toBeNull();
    }
  });
});

function target(kind: "macos-zip" | "windows-nsis", overrides: object = {}) {
  return {
    url: "/downloads/shell/a.zip",
    sha256: "a".repeat(64),
    size: 1024,
    kind,
    ...overrides,
  };
}

describe("parseUpdateManifest", () => {
  it("parses a complete manifest", () => {
    const raw = JSON.stringify({
      version: "0.2.0",
      publishedAt: "2026-12-01T12:00:00Z",
      notes: "Release notes",
      targets: {
        "darwin-arm64": target("macos-zip", {
          fallbackUrl: "/downloads/shell/a.dmg",
        }),
        "darwin-x64": target("macos-zip"),
        "win32-x64": target("windows-nsis", {
          url: "/downloads/shell/a.exe",
        }),
      },
    });

    const manifest = parseUpdateManifest(raw, serverUrl);
    expect(manifest?.version).toBe("0.2.0");
    expect(manifest?.publishedAt).toBe("2026-12-01T12:00:00Z");
    expect(manifest?.notes).toBe("Release notes");
    expect(manifest?.targets["darwin-arm64"]?.fallbackUrl).toBe(
      "https://bayclaw.example.com/downloads/shell/a.dmg",
    );
    expect(manifest?.targets["win32-x64"]?.url).toBe(
      "https://bayclaw.example.com/downloads/shell/a.exe",
    );
  });

  it("truncates notes to 2000 characters", () => {
    const manifest = parseUpdateManifest(
      JSON.stringify({ version: "1.0.0", notes: "x".repeat(4000), targets: {} }),
      serverUrl,
    );
    expect(manifest?.notes).toHaveLength(2000);
  });

  it("drops targets with a mismatched platform kind", () => {
    const manifest = parseUpdateManifest(
      JSON.stringify({
        version: "1.0.0",
        targets: { "darwin-arm64": target("windows-nsis") },
      }),
      serverUrl,
    );
    expect(manifest?.targets["darwin-arm64"]).toBeUndefined();
  });

  it("drops targets with an invalid checksum", () => {
    const manifest = parseUpdateManifest(
      JSON.stringify({
        version: "1.0.0",
        targets: { "darwin-arm64": target("macos-zip", { sha256: "not-hex" }) },
      }),
      serverUrl,
    );
    expect(manifest?.targets["darwin-arm64"]).toBeUndefined();
  });

  it("rejects a target with an unsafe non-empty fallback URL", () => {
    const manifest = parseUpdateManifest(
      JSON.stringify({
        version: "1.0.0",
        targets: {
          "darwin-arm64": target("macos-zip", {
            fallbackUrl: "https://evil.example.com/a.dmg",
          }),
        },
      }),
      serverUrl,
    );
    expect(manifest?.targets["darwin-arm64"]).toBeUndefined();
  });

  it("rejects corrupt JSON, a bad version, and a non-object targets field", () => {
    expect(parseUpdateManifest("not json", serverUrl)).toBeNull();
    expect(
      parseUpdateManifest(JSON.stringify({ version: "bad", targets: {} }), serverUrl),
    ).toBeNull();
    expect(
      parseUpdateManifest(JSON.stringify({ version: "1.0.0", targets: [] }), serverUrl),
    ).toBeNull();
    expect(parseUpdateManifest(JSON.stringify({ version: "1.0.0" }), serverUrl)).toBeNull();
  });
});

describe("resolveMacAppBundlePath", () => {
  it("extracts the .app bundle from an executable path", () => {
    expect(
      resolveMacAppBundlePath("/Applications/BayClaw.app/Contents/MacOS/BayClaw"),
    ).toBe("/Applications/BayClaw.app");
  });

  it("rejects paths that are not a macOS app executable", () => {
    expect(resolveMacAppBundlePath("/usr/bin/node")).toBeNull();
    expect(
      resolveMacAppBundlePath("/Applications/BayClaw.app/Contents/Resources/BayClaw"),
    ).toBeNull();
  });
});

describe("isReadOnlyMacVolumePath", () => {
  it("detects mounted DMG volumes and Gatekeeper translocation", () => {
    expect(isReadOnlyMacVolumePath("/Volumes/BayClaw/BayClaw.app")).toBe(true);
    expect(
      isReadOnlyMacVolumePath(
        "/private/var/folders/xy/T/AppTranslocation/ABC/BayClaw.app",
      ),
    ).toBe(true);
  });

  it("does not flag an installed Applications bundle", () => {
    expect(isReadOnlyMacVolumePath("/Applications/BayClaw.app")).toBe(false);
  });
});

describe("canReplaceMacAppInPlace", () => {
  it("succeeds when both the bundle and its parent are writable", () => {
    expect(canReplaceMacAppInPlace("/Applications/BayClaw.app", () => undefined)).toEqual({
      ok: true,
    });
  });

  it("refuses a translocated or volume-mounted bundle", () => {
    expect(canReplaceMacAppInPlace("/Volumes/BayClaw/BayClaw.app")).toEqual({
      ok: false,
      reason: "translocated_or_volume",
    });
  });

  it("reports not_writable when access is denied", () => {
    const deny = (): void => {
      throw new Error("EACCES");
    };
    expect(canReplaceMacAppInPlace("/Applications/BayClaw.app", deny)).toEqual({
      ok: false,
      reason: "not_writable",
    });
  });
});

describe("buildWindowsInstallerArgs", () => {
  it("updates an installed NSIS build silently in place", () => {
    expect(buildWindowsInstallerArgs({ isPortable: false })).toEqual([
      "--updated",
      "--force-run",
      "/S",
    ]);
  });

  it("shows the wizard for portable builds", () => {
    expect(buildWindowsInstallerArgs({ isPortable: true })).toEqual([]);
  });
});

describe("sha256Equals", () => {
  const digest = "a".repeat(64);

  it("matches identical digests", () => {
    expect(sha256Equals(digest, digest.toUpperCase())).toBe(true);
  });

  it("rejects a different digest", () => {
    expect(sha256Equals(digest, "b".repeat(64))).toBe(false);
  });

  it("rejects wrong lengths and invalid hex", () => {
    expect(sha256Equals(digest, "a".repeat(63))).toBe(false);
    expect(sha256Equals(digest, "z".repeat(64))).toBe(false);
  });
});

describe("checkForUpdates", () => {
  const baseManifest = JSON.stringify({
    version: "0.2.0",
    notes: "New stuff",
    targets: {
      "darwin-arm64": {
        url: "/downloads/shell/a.zip",
        sha256: "a".repeat(64),
        size: 1024,
        kind: "macos-zip",
      },
    },
  });

  const options = (fetchImpl: UpdateHttpFetcher) => ({
    serverUrl,
    allowSelfSignedCert: false,
    currentVersion: "0.1.0",
    platform: "darwin" as const,
    arch: "arm64",
    fetchImpl,
  });

  it("reports an available update", async () => {
    const fetchImpl = vi.fn(async () => ({ status: 200, body: baseManifest }));
    const result = await checkForUpdates(options(fetchImpl));

    expect(result.status).toBe("update-available");
    if (result.status !== "update-available") throw new Error("unexpected status");
    expect(result.update.version).toBe("0.2.0");
    expect(result.update.notes).toBe("New stuff");
    expect(result.update.targetKey).toBe("darwin-arm64");
  });

  it("reports up-to-date when the server is not newer", async () => {
    const fetchImpl = vi.fn(async () => ({ status: 200, body: baseManifest }));
    const result = await checkForUpdates({ ...options(fetchImpl), currentVersion: "0.2.0" });
    expect(result).toEqual({
      status: "up-to-date",
      currentVersion: "0.2.0",
      latestVersion: "0.2.0",
    });
  });

  it("treats a 404 as not configured", async () => {
    const fetchImpl = vi.fn(async () => ({ status: 404, body: "" }));
    await expect(checkForUpdates(options(fetchImpl))).resolves.toEqual({
      status: "not-configured",
    });
  });

  it("reports an unsupported platform", async () => {
    const fetchImpl = vi.fn(async () => ({ status: 200, body: baseManifest }));
    const result = await checkForUpdates({
      ...options(fetchImpl),
      platform: "linux",
    });
    expect(result).toEqual({
      status: "unsupported-platform",
      currentVersion: "0.1.0",
      latestVersion: "0.2.0",
      targetKey: "linux-arm64",
    });
  });

  it("reports HTTP and manifest errors", async () => {
    const failing = vi.fn(async () => ({ status: 500, body: "" }));
    await expect(checkForUpdates(options(failing))).resolves.toEqual({
      status: "error",
      error: "HTTP 500",
    });

    const invalid = vi.fn(async () => ({ status: 200, body: "nope" }));
    await expect(checkForUpdates(options(invalid))).resolves.toEqual({
      status: "error",
      error: "Invalid update manifest",
    });
  });

  it("refuses cross-origin redirects", async () => {
    const fetchImpl = vi.fn(async () => ({
      status: 302,
      body: "",
      location: "https://evil.example.com/latest.json",
    }));
    await expect(checkForUpdates(options(fetchImpl))).resolves.toEqual({
      status: "error",
      error: "Update manifest redirected to another origin",
    });
  });

  it("follows same-origin redirects", async () => {
    const fetchImpl = vi.fn(async (url: string) =>
      url.endsWith("/latest.json")
        ? { status: 302, body: "", location: "/downloads/shell/other.json" }
        : { status: 200, body: baseManifest },
    );
    const result = await checkForUpdates(options(fetchImpl));
    expect(result.status).toBe("update-available");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

async function startServer(
  handler: http.RequestListener,
): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}

async function stopServer(server: http.Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

/** An in-memory `UpdateResponseStream` for injecting a fake transport. */
function memoryStream(
  body: Buffer,
  headers: Record<string, string | string[]> = {},
): UpdateResponseStream {
  return {
    headers,
    start(handlers) {
      handlers.onData(body);
      handlers.onEnd();
    },
    destroy: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
  };
}

describe("downloadAndVerifyUpdate", () => {
  const payload = Buffer.from("bayclaw-update-payload".repeat(500));
  const expectedSha256 = sha(payload.toString());

  it("downloads, hashes, and reports progress", async () => {
    const { server, baseUrl } = await startServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/octet-stream" });
      response.end(payload);
    });

    try {
      const destinationPath = path.join(tempDir("bayclaw-download-"), "update.zip");
      const progress: number[] = [];
      const result = await downloadAndVerifyUpdate({
        url: "/artifact.zip",
        serverUrl: baseUrl,
        allowSelfSignedCert: false,
        expectedSha256,
        expectedSize: payload.length,
        destinationPath,
        onProgress: ({ receivedBytes }) => progress.push(receivedBytes),
      });

      expect(result.bytes).toBe(payload.length);
      expect(result.sha256).toBe(expectedSha256);
      expect(fs.readFileSync(destinationPath)).toEqual(payload);
      expect(progress.at(-1)).toBe(payload.length);
    } finally {
      await stopServer(server);
    }
  });

  it("rejects a checksum mismatch and deletes the file", async () => {
    const { server, baseUrl } = await startServer((_request, response) => {
      response.end(payload);
    });

    try {
      const destinationPath = path.join(tempDir("bayclaw-download-"), "update.zip");
      await expect(
        downloadAndVerifyUpdate({
          url: "/artifact.zip",
          serverUrl: baseUrl,
          allowSelfSignedCert: false,
          expectedSha256: "b".repeat(64),
          destinationPath,
        }),
      ).rejects.toThrow("SHA-256 checksum mismatch");
      expect(fs.existsSync(destinationPath)).toBe(false);
    } finally {
      await stopServer(server);
    }
  });

  it("rejects a size mismatch and deletes the file", async () => {
    const { server, baseUrl } = await startServer((_request, response) => {
      response.end(payload);
    });

    try {
      const destinationPath = path.join(tempDir("bayclaw-download-"), "update.zip");
      await expect(
        downloadAndVerifyUpdate({
          url: "/artifact.zip",
          serverUrl: baseUrl,
          allowSelfSignedCert: false,
          expectedSha256,
          expectedSize: payload.length + 1,
          destinationPath,
        }),
      ).rejects.toThrow("Downloaded size mismatch");
      expect(fs.existsSync(destinationPath)).toBe(false);
    } finally {
      await stopServer(server);
    }
  });

  it("follows a same-origin redirect", async () => {
    const { server, baseUrl } = await startServer((request, response) => {
      if (request.url === "/redirect") {
        response.writeHead(302, { location: "/artifact.zip" });
        response.end();
        return;
      }
      response.end(payload);
    });

    try {
      const destinationPath = path.join(tempDir("bayclaw-download-"), "update.zip");
      const result = await downloadAndVerifyUpdate({
        url: "/redirect",
        serverUrl: baseUrl,
        allowSelfSignedCert: false,
        expectedSha256,
        destinationPath,
      });
      expect(result.sha256).toBe(expectedSha256);
    } finally {
      await stopServer(server);
    }
  });

  it("refuses a cross-origin redirect", async () => {
    const { server, baseUrl } = await startServer((_request, response) => {
      response.writeHead(302, { location: "http://evil.example.com/artifact.zip" });
      response.end();
    });

    try {
      const destinationPath = path.join(tempDir("bayclaw-download-"), "update.zip");
      await expect(
        downloadAndVerifyUpdate({
          url: "/redirect",
          serverUrl: baseUrl,
          allowSelfSignedCert: false,
          expectedSha256,
          destinationPath,
        }),
      ).rejects.toThrow("another origin");
      expect(fs.existsSync(destinationPath)).toBe(false);
    } finally {
      await stopServer(server);
    }
  });

  it("refuses a download URL that is not same-origin", async () => {
    await expect(
      downloadAndVerifyUpdate({
        url: "https://evil.example.com/artifact.zip",
        serverUrl,
        allowSelfSignedCert: false,
        expectedSha256: "a".repeat(64),
        destinationPath: path.join(tempDir("bayclaw-download-"), "update.zip"),
      }),
    ).rejects.toThrow("not a same-origin");
  });

  it("follows a same-origin redirect and verifies through an injected opener", async () => {
    const destinationPath = path.join(tempDir("bayclaw-download-"), "update.zip");
    const openedUrls: string[] = [];
    const openStreamImpl: UpdateStreamOpener = async (targetUrl) => {
      openedUrls.push(targetUrl);
      if (targetUrl.endsWith("/redirect")) return { redirect: "/artifact.zip" };
      return {
        stream: memoryStream(payload, {
          "content-length": String(payload.length),
        }),
      };
    };

    const result = await downloadAndVerifyUpdate({
      url: "/redirect",
      serverUrl,
      allowSelfSignedCert: false,
      expectedSha256,
      expectedSize: payload.length,
      destinationPath,
      openStreamImpl,
    });

    expect(result.sha256).toBe(expectedSha256);
    expect(result.bytes).toBe(payload.length);
    expect(fs.readFileSync(destinationPath)).toEqual(payload);
    expect(openedUrls).toEqual([
      "https://bayclaw.example.com/redirect",
      "https://bayclaw.example.com/artifact.zip",
    ]);
  });

  it("refuses a cross-origin redirect from an injected opener", async () => {
    const destinationPath = path.join(tempDir("bayclaw-download-"), "update.zip");
    const openStreamImpl: UpdateStreamOpener = async () => ({
      redirect: "https://evil.example.com/artifact.zip",
    });

    await expect(
      downloadAndVerifyUpdate({
        url: "/artifact.zip",
        serverUrl,
        allowSelfSignedCert: false,
        expectedSha256,
        destinationPath,
        openStreamImpl,
      }),
    ).rejects.toThrow("another origin");
    expect(fs.existsSync(destinationPath)).toBe(false);
  });

  it("deletes the partial file when the injected stream fails", async () => {
    const destinationPath = path.join(tempDir("bayclaw-download-"), "update.zip");
    const openStreamImpl: UpdateStreamOpener = async () => ({
      stream: {
        headers: { "content-length": String(payload.length) },
        start(handlers) {
          handlers.onData(payload.subarray(0, 16));
          handlers.onError(
            new Error("Download connection closed before transfer completed"),
          );
        },
        destroy: vi.fn(),
      },
    });

    await expect(
      downloadAndVerifyUpdate({
        url: "/artifact.zip",
        serverUrl,
        allowSelfSignedCert: false,
        expectedSha256,
        destinationPath,
        openStreamImpl,
      }),
    ).rejects.toThrow("closed before transfer completed");
    expect(fs.existsSync(destinationPath)).toBe(false);
  });
});

function createSpawnSpy() {
  const unref = vi.fn();
  const spawnImpl = vi.fn(() => ({ unref }));
  return { unref, spawnImpl: spawnImpl as unknown as SpawnImpl & typeof spawnImpl };
}

describe("stageAndLaunchMacUpdate", () => {
  it("extracts the bundle, writes a 0700 script, and detaches the swap", async () => {
    const workDir = tempDir("bayclaw-stage-");
    const zipPath = path.join(workDir, "update.zip");
    fs.writeFileSync(zipPath, "zip");

    const execFileImpl = vi.fn(
      (file: string, args: string[], callback: (error: Error | null) => void) => {
        if (file === "/usr/bin/ditto") {
          const extractDir = args[3] as string;
          fs.mkdirSync(path.join(extractDir, "BayClaw.app", "Contents", "MacOS"), {
            recursive: true,
          });
        }
        callback(null);
      },
    ) as unknown as ExecFileImpl;

    const { spawnImpl, unref } = createSpawnSpy();

    const result = await stageAndLaunchMacUpdate({
      zipPath,
      appBundlePath: "/Applications/BayClaw.app",
      workDir,
      pid: 4242,
      execFileImpl,
      spawnImpl,
    });

    expect(execFileImpl).toHaveBeenCalledWith(
      "/usr/bin/ditto",
      ["-x", "-k", zipPath, path.join(workDir, "extracted")],
      expect.any(Function),
    );

    const scriptPath = path.join(workDir, "apply-update.sh");
    expect(result).toEqual({
      scriptPath,
      newAppPath: path.join(workDir, "extracted", "BayClaw.app"),
    });
    expect(fs.readFileSync(scriptPath, "utf8")).toBe(MACOS_APPLY_UPDATE_SCRIPT);
    expect(fs.statSync(scriptPath).mode & 0o777).toBe(0o700);

    expect(spawnImpl).toHaveBeenCalledWith(
      "/bin/sh",
      [
        scriptPath,
        "4242",
        "/Applications/BayClaw.app",
        path.join(workDir, "extracted", "BayClaw.app"),
        workDir,
      ],
      { detached: true, stdio: "ignore" },
    );
    expect(unref).toHaveBeenCalledTimes(1);
  });

  it("fails cleanly when the archive has no application bundle", async () => {
    const workDir = tempDir("bayclaw-stage-");
    const execFileImpl = vi.fn(
      (_file: string, _args: string[], callback: (error: Error | null) => void) => {
        callback(null);
      },
    ) as unknown as ExecFileImpl;

    await expect(
      stageAndLaunchMacUpdate({
        zipPath: path.join(workDir, "update.zip"),
        appBundlePath: "/Applications/BayClaw.app",
        workDir,
        execFileImpl,
        spawnImpl: createSpawnSpy().spawnImpl,
      }),
    ).rejects.toThrow("macOS application bundle");
  });
});

describe("launchWindowsUpdate", () => {
  it("runs an installed NSIS update silently in place", () => {
    const { spawnImpl, unref } = createSpawnSpy();
    launchWindowsUpdate({
      installerPath: "C:\\Temp\\update-setup.exe",
      isPortable: false,
      spawnImpl,
    });

    expect(spawnImpl).toHaveBeenCalledWith(
      "C:\\Temp\\update-setup.exe",
      ["--updated", "--force-run", "/S"],
      { detached: true, stdio: "ignore", windowsHide: false },
    );
    expect(unref).toHaveBeenCalledTimes(1);
  });

  it("runs a portable installer interactively", () => {
    const { spawnImpl } = createSpawnSpy();
    launchWindowsUpdate({
      installerPath: "C:\\Temp\\update-setup.exe",
      isPortable: true,
      spawnImpl,
    });

    expect(spawnImpl).toHaveBeenCalledWith(
      "C:\\Temp\\update-setup.exe",
      [],
      { detached: true, stdio: "ignore", windowsHide: false },
    );
  });
});

describe("AvailableUpdate contract", () => {
  it("is shaped as the main process expects", () => {
    const update: AvailableUpdate = {
      currentVersion: "0.1.0",
      version: "0.2.0",
      notes: "notes",
      targetKey: "darwin-arm64",
      target: {
        url: "https://bayclaw.example.com/a.zip",
        sha256: "a".repeat(64),
        kind: "macos-zip",
      },
    };
    expect(update.targetKey).toBe("darwin-arm64");
  });
});
