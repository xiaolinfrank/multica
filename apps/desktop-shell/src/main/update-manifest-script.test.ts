// @vitest-environment node
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { parseUpdateManifest } from "./updater";

interface BuildUpdateManifestOptions {
  dir: string;
  version: string;
  basePath?: string;
  notes?: string;
  publishedAt?: string;
}

interface UpdateManifestDocument {
  version: string;
  publishedAt?: string;
  notes?: string;
  targets: Record<
    string,
    {
      url: string;
      sha256: string;
      size: number;
      kind: "macos-zip" | "windows-nsis";
      fallbackUrl?: string;
    }
  >;
}

const serverUrl = "https://bayclaw.example.com";

let buildUpdateManifestFromDir: (
  options: BuildUpdateManifestOptions,
) => UpdateManifestDocument;

beforeAll(async () => {
  const module = await import("../../scripts/generate-update-manifest.mjs");
  buildUpdateManifestFromDir = module.buildUpdateManifestFromDir;
});

const tmpDirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bayclaw-manifest-"));
  tmpDirs.push(dir);
  return dir;
}

function sha(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("buildUpdateManifestFromDir", () => {
  it("produces a manifest that parseUpdateManifest accepts", () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "bayclaw-shell-0.2.0-mac-arm64.zip"), "arm64");
    fs.writeFileSync(path.join(dir, "bayclaw-shell-0.2.0-mac-arm64.dmg"), "arm64-dmg");
    fs.writeFileSync(path.join(dir, "bayclaw-shell-0.2.0-mac-x64.zip"), "x64");
    fs.writeFileSync(path.join(dir, "bayclaw-shell-0.2.0-win-x64-setup.exe"), "win64");

    const manifest = buildUpdateManifestFromDir({ dir, version: "0.2.0" });

    expect(manifest.version).toBe("0.2.0");
    expect(manifest.targets["darwin-arm64"]).toEqual({
      url: "/downloads/shell/bayclaw-shell-0.2.0-mac-arm64.zip",
      sha256: sha("arm64"),
      size: 5,
      kind: "macos-zip",
      fallbackUrl: "/downloads/shell/bayclaw-shell-0.2.0-mac-arm64.dmg",
    });
    expect(manifest.targets["darwin-x64"]).toMatchObject({
      kind: "macos-zip",
      sha256: sha("x64"),
    });
    expect(manifest.targets["darwin-x64"]?.fallbackUrl).toBeUndefined();
    expect(manifest.targets["win32-x64"]).toEqual({
      url: "/downloads/shell/bayclaw-shell-0.2.0-win-x64-setup.exe",
      sha256: sha("win64"),
      size: 5,
      kind: "windows-nsis",
    });

    const parsed = parseUpdateManifest(JSON.stringify(manifest), serverUrl);
    expect(parsed).not.toBeNull();
    expect(parsed?.targets["darwin-arm64"]?.url).toBe(
      `${serverUrl}/downloads/shell/bayclaw-shell-0.2.0-mac-arm64.zip`,
    );
    expect(parsed?.targets["win32-x64"]?.kind).toBe("windows-nsis");
  });

  it("honors a custom base path and notes", () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "bayclaw-shell-1.4.0-mac-x64.zip"), "x64");

    const manifest = buildUpdateManifestFromDir({
      dir,
      version: "1.4.0",
      basePath: "/mirror/updates/",
      notes: "Rollup",
      publishedAt: "2026-12-01T12:00:00Z",
    });

    expect(manifest.targets["darwin-x64"]?.url).toBe(
      "/mirror/updates/bayclaw-shell-1.4.0-mac-x64.zip",
    );
    expect(manifest.notes).toBe("Rollup");
    expect(manifest.publishedAt).toBe("2026-12-01T12:00:00Z");
    expect(parseUpdateManifest(JSON.stringify(manifest), serverUrl)).not.toBeNull();
  });

  it("fails fast when no supported artifacts exist", () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "README.txt"), "nothing here");

    expect(() => buildUpdateManifestFromDir({ dir, version: "0.2.0" })).toThrow(
      "No supported update artifacts",
    );
  });
});
