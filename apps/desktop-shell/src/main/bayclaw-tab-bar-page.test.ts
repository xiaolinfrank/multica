// @vitest-environment node
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  renderBayClawTabBarPageHtml,
  writeBayClawTabBarPageFile,
} from "./bayclaw-tab-bar-page";

const STRICT_CSP =
  "content=\"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'\"";

describe("renderBayClawTabBarPageHtml", () => {
  const html = renderBayClawTabBarPageHtml();

  it("renders a complete HTML document with a strict CSP and valid inline script", () => {
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain(STRICT_CSP);

    const match = html.match(/<script>([\s\S]*?)<\/script>/);
    expect(match?.[1]).toBeTruthy();
    expect(() => new Function(match?.[1] ?? "")).not.toThrow();
  });

  it("loads no remote assets and never uses innerHTML or outerHTML", () => {
    expect(html).not.toContain("http://");
    expect(html).not.toContain("https://");
    expect(html).not.toContain("<script src");
    expect(html).not.toContain("<link ");
    expect(html).not.toContain("innerHTML");
    expect(html).not.toContain("outerHTML");
    expect(html).toContain("titleEl.textContent");
  });

  it("matches the 36px deep teal chrome palette and window drag regions", () => {
    expect(html).toContain("height: 36px");
    expect(html).toContain("--bg: #10282b");
    expect(html).toContain("--tab-active: #1b3d42");
    expect(html).toContain("--tab-hover: #163438");
    expect(html).toContain("--border: #254347");
    expect(html).toContain("--text: #edefe7");
    expect(html).toContain("--muted: #9cb5b2");
    expect(html).toContain("--accent: #7cc4fa");
    expect(html).toContain("-webkit-app-region: drag");
    expect(html).toContain("-webkit-app-region: no-drag");
    expect(html).toContain("max-width: 190px");
    expect(html).toContain("min-width: 96px");
    expect(html).toContain("width: 34px");
  });

  it("includes navigation buttons, scrollable tab strip, new tab button, and IPC bridge hooks", () => {
    expect(html).toContain('id="nav-back"');
    expect(html).toContain('id="nav-forward"');
    expect(html).toContain('id="nav-reload"');
    expect(html).toContain('id="tab-strip"');
    expect(html).toContain('id="new-tab-button"');
    expect(html).toContain('title="新建标签页 (⌘T / Ctrl+T)"');

    expect(html).toContain("window.bayclawTabBarAPI");
    expect(html).toContain("api.getState");
    expect(html).toContain("api.onStateChanged");
    expect(html).toContain("api.activateTab");
    expect(html).toContain("api.closeTab");
    expect(html).toContain("api.newTab");
    expect(html).toContain("api.moveTab");
    expect(html).toContain("api.openTabContextMenu");
    expect(html).toContain("api.goBack");
    expect(html).toContain("api.goForward");
    expect(html).toContain("api.reload");

    expect(html).toContain('"auxclick"');
    expect(html).toContain('"contextmenu"');
    expect(html).toContain('"dragstart"');
    expect(html).toContain('"drop"');
    expect(html).toContain('"wheel"');
    expect(html).toContain('"dblclick"');
  });
});

describe("writeBayClawTabBarPageFile", () => {
  it("writes bayclaw-shell-tab-bar.html with 0600 permissions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bayclaw-tab-bar-"));
    try {
      const filePath = await writeBayClawTabBarPageFile(dir);
      expect(filePath).toBe(join(dir, "bayclaw-shell-tab-bar.html"));
      const info = await stat(filePath);
      expect(info.mode & 0o777).toBe(0o600);
      expect(await readFile(filePath, "utf8")).toBe(renderBayClawTabBarPageHtml());
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
