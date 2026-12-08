// @vitest-environment node
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  renderActivityBarPageHtml,
  writeActivityBarPageFile,
} from "./activity-bar-page";

const STRICT_CSP =
  "content=\"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'\"";

describe("renderActivityBarPageHtml", () => {
  const html = renderActivityBarPageHtml();

  it("produces a strict-CSP local HTML document without remote assets", () => {
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain(STRICT_CSP);
    expect(html).toContain('<html lang="zh-Hans" data-theme="light">');
    expect(html).not.toContain("http://");
    expect(html).not.toContain("https://");
    expect(html).not.toContain("<script src");
    expect(html).not.toContain("<link ");
  });

  it("wires window.activityBarAPI actions and renders via textContent only", () => {
    expect(html).toContain("window.activityBarAPI");
    expect(html).toContain("getSnapshot");
    expect(html).toContain("onSnapshotChanged");
    expect(html).toContain("toggleDrawer");
    expect(html).toContain("openMonitor");
    expect(html).toContain("dismiss");
    expect(html).toContain("textContent");
    expect(html).not.toContain("innerHTML");
    expect(html).not.toContain("outerHTML");
    expect(html).not.toContain("insertAdjacentHTML");
  });

  it("includes formal Chinese status labels, blocked CTA, and dismiss tooltip", () => {
    expect(html).toContain("回复确认");
    expect(html).toContain("实时抽屉");
    expect(html).toContain("收起抽屉");
    expect(html).toContain('id="monitor-btn" type="button">星舵执行页</button>');
    expect(html).toContain("暂时收起，有新任务或需确认时自动出现");
    expect(html).toContain("个本机任务运行中");
    expect(html).toContain("个任务待确认");
  });

  it("follows the snapshot theme with a neutral light and dark palette", () => {
    expect(html).toMatch(/:root\[data-theme="light"\]\s*\{[^}]*--bg: #f4f4f6;/);
    expect(html).toMatch(/:root\[data-theme="dark"\]\s*\{[^}]*--bg: #111216;/);
    expect(html).toContain('setAttribute("data-theme", snapshot && snapshot.theme === "dark" ? "dark" : "light")');
  });

  it("renders Agent and Trigger Source badges", () => {
    expect(html).toContain('id="agent-badge"');
    expect(html).toContain('id="source-badge"');
    expect(html).toContain("星舵触发");
    expect(html).toContain("手动发起");
    expect(html).toContain("本机终端");
    expect(html).toContain("Antigravity");
    expect(html).toContain("连通性自检");
  });

  it("embeds syntactically valid inline JavaScript", () => {
    const match = html.match(/<script>([\s\S]*?)<\/script>/);
    expect(match?.[1]).toBeTruthy();
    expect(() => new Function(match?.[1] ?? "")).not.toThrow();
  });
});

describe("writeActivityBarPageFile", () => {
  it("writes bayclaw-shell-activity-bar.html with 0600 permissions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bayclaw-activity-bar-"));
    try {
      const filePath = await writeActivityBarPageFile(dir);
      expect(filePath).toBe(join(dir, "bayclaw-shell-activity-bar.html"));
      const info = await stat(filePath);
      expect(info.mode & 0o777).toBe(0o600);
      expect(await readFile(filePath, "utf8")).toBe(renderActivityBarPageHtml());
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
