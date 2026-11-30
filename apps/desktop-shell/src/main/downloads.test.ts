// @vitest-environment node
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  buildDefaultDownloadPath,
  downloadUrlSafely,
  installDownloadHandler,
  resolveDownloadUrl,
  type DownloadSession,
} from "./downloads";

const serverUrl = "https://bayclaw.example.com";
const localServerUrl = "http://localhost:13000";

describe("resolveDownloadUrl", () => {
  it("resolves root-relative proxy URLs against the configured server", () => {
    expect(
      resolveDownloadUrl("/api/attachments/123/signed-download?token=abc", serverUrl),
    ).toBe("https://bayclaw.example.com/api/attachments/123/signed-download?token=abc");
    expect(
      resolveDownloadUrl("/api/attachments/123/signed-download?token=abc", localServerUrl),
    ).toBe("http://localhost:13000/api/attachments/123/signed-download?token=abc");
  });

  it("resolves root-relative URLs under a deployment subpath", () => {
    expect(resolveDownloadUrl("/api/files/1", "https://bayclaw.example.com/bayclaw")).toBe(
      "https://bayclaw.example.com/api/files/1",
    );
  });

  it("rejects protocol-relative and backslash host tricks", () => {
    expect(resolveDownloadUrl("//evil.example.com/payload.exe", serverUrl)).toBeNull();
    expect(resolveDownloadUrl("/\\evil.example.com/a", serverUrl)).toBeNull();
  });

  it("accepts absolute same-origin and cross-origin presigned URLs", () => {
    expect(resolveDownloadUrl("https://bayclaw.example.com/api/files/1", serverUrl)).toBe(
      "https://bayclaw.example.com/api/files/1",
    );
    expect(
      resolveDownloadUrl("https://cdn.example.net/bucket/file.pdf?sig=1", serverUrl),
    ).toBe("https://cdn.example.net/bucket/file.pdf?sig=1");
  });

  it("rejects non-http(s) schemes, relative paths, and control characters", () => {
    for (const url of [
      "file:///etc/passwd",
      "smb://10.0.0.1/share/a",
      "javascript:alert(1)",
      "data:text/html,x",
      "bayclaw-open://open?path=%2FVolumes%2FShare",
      "ftp://bayclaw.example.com/a",
      "attachments/a.pdf",
      "a.pdf",
      "",
      "   ",
    ]) {
      expect(resolveDownloadUrl(url, serverUrl)).toBeNull();
    }

    expect(resolveDownloadUrl("/api/files/\u0007bad", serverUrl)).toBeNull();
    expect(resolveDownloadUrl("/api/files/\nbad", serverUrl)).toBeNull();
  });

  it("rejects non-string and unconfigured servers", () => {
    expect(resolveDownloadUrl(undefined, serverUrl)).toBeNull();
    expect(resolveDownloadUrl(null, serverUrl)).toBeNull();
    expect(resolveDownloadUrl(42, serverUrl)).toBeNull();
    expect(resolveDownloadUrl("/api/files/1", "")).toBeNull();
    expect(resolveDownloadUrl("/api/files/1", "file:///tmp")).toBeNull();
    expect(resolveDownloadUrl("/api/files/1", "not a url")).toBeNull();
  });

  it("passes absolute URLs through as already-resolved capabilities", () => {
    expect(
      resolveDownloadUrl("https://bayclaw.example.com:8443/api/files/1", serverUrl),
    ).toBe("https://bayclaw.example.com:8443/api/files/1");
    expect(resolveDownloadUrl("http://localhost:13000/api/files/1", serverUrl)).toBe(
      "http://localhost:13000/api/files/1",
    );
  });
});

describe("downloadUrlSafely", () => {
  it("calls downloadURL with the normalized URL", () => {
    const downloadURL = vi.fn();
    const resolved = downloadUrlSafely(
      { downloadURL },
      "/api/attachments/1/signed-download?token=x",
      serverUrl,
    );
    expect(resolved).toBe(
      "https://bayclaw.example.com/api/attachments/1/signed-download?token=x",
    );
    expect(downloadURL).toHaveBeenCalledTimes(1);
    expect(downloadURL).toHaveBeenCalledWith(resolved);
  });

  it("never calls downloadURL for a rejected URL", () => {
    const downloadURL = vi.fn();
    for (const raw of ["file:///etc/passwd", "//evil.example.com/x", 42]) {
      expect(downloadUrlSafely({ downloadURL }, raw, serverUrl)).toBeNull();
    }
    expect(downloadURL).not.toHaveBeenCalled();
  });
});

describe("buildDefaultDownloadPath", () => {
  const downloadsDir = path.join("/home", "user", "Downloads");

  it("joins a plain filename with the downloads directory", () => {
    expect(buildDefaultDownloadPath(downloadsDir, "report.pdf")).toBe(
      path.join(downloadsDir, "report.pdf"),
    );
  });

  it("strips directory components and traversal", () => {
    expect(buildDefaultDownloadPath(downloadsDir, "../../evil.sh")).toBe(
      path.join(downloadsDir, "evil.sh"),
    );
    expect(buildDefaultDownloadPath(downloadsDir, "..\\..\\evil.bat")).toBe(
      path.join(downloadsDir, "evil.bat"),
    );
    expect(buildDefaultDownloadPath(downloadsDir, "/etc/passwd")).toBe(
      path.join(downloadsDir, "passwd"),
    );
  });

  it("strips control characters", () => {
    expect(buildDefaultDownloadPath(downloadsDir, "re\u0000port\u0007.pdf")).toBe(
      path.join(downloadsDir, "report.pdf"),
    );
  });

  it("falls back to a generic name", () => {
    for (const raw of ["", ".", "..", "../../", "   "]) {
      expect(buildDefaultDownloadPath(downloadsDir, raw)).toBe(
        path.join(downloadsDir, "download"),
      );
    }
  });
});

type WillDownloadListener = (
  event: unknown,
  item: { getFilename: () => string; setSaveDialogOptions: (options: object) => void },
) => void;

function createMockSession() {
  const listeners: WillDownloadListener[] = [];
  const session = {
    on: (event: string, listener: WillDownloadListener) => {
      if (event === "will-download") listeners.push(listener);
      return session;
    },
  } as unknown as DownloadSession;

  const emitWillDownload = (filename: string): object | null => {
    let options: object | null = null;
    for (const listener of listeners) {
      listener({}, {
        getFilename: () => filename,
        setSaveDialogOptions: (value) => {
          options = value;
        },
      });
    }
    return options;
  };

  return { session, listeners, emitWillDownload };
}

describe("installDownloadHandler", () => {
  it("registers once per session", () => {
    const { session, listeners } = createMockSession();
    installDownloadHandler(session, () => "/downloads");
    installDownloadHandler(session, () => "/downloads");
    expect(listeners).toHaveLength(1);
  });

  it("sets a safe default save path", () => {
    const { session, emitWillDownload } = createMockSession();
    installDownloadHandler(session, () => "/downloads");

    expect(emitWillDownload("../../evil.exe")).toEqual({
      defaultPath: path.join("/downloads", "evil.exe"),
    });
    expect(emitWillDownload("")).toEqual({
      defaultPath: path.join("/downloads", "download"),
    });
  });
});
