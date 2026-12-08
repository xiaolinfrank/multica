// @vitest-environment node
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { renderDrawerPageHtml, writeDrawerPageFile } from "./drawer-page";

const STRICT_CSP =
  "content=\"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'\"";

describe("renderDrawerPageHtml", () => {
  const html = renderDrawerPageHtml();

  it("is a complete strict-CSP local HTML page without remote assets", () => {
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain(STRICT_CSP);
    expect(html).toContain('<html lang="zh-Hans" data-theme="light">');
    expect(html).not.toContain("http://");
    expect(html).not.toContain("https://");
    expect(html).not.toContain("<script src");
    expect(html).not.toContain("<link ");
  });

  it("wires every drawerAPI method and renders strictly via textContent", () => {
    for (const token of [
      "window.drawerAPI",
      "getSnapshot",
      "onSnapshotChanged",
      "onSelectTask",
      "readOutput",
      "sendInput",
      "sendKeys",
      "interrupt",
      "kill",
      "readSpec",
      "revealPath",
      "openInHerdr",
      "expandToMonitor",
      "close",
      "renderAnsiToElement",
    ]) {
      expect(html).toContain(token);
    }
    expect(html).toContain("textContent");
    expect(html).not.toContain("innerHTML");
    expect(html).not.toContain("outerHTML");
    expect(html).not.toContain("insertAdjacentHTML");
  });

  it("contains quick actions, tabs, follow pill, and interactive input placeholder", () => {
    expect(html).toContain("本机实时执行");
    expect(html).toContain('id="expand-btn" type="button">在星舵展开</button>');
    expect(html).toContain("实时终端");
    expect(html).toContain("任务规格 spec.md");
    expect(html).toContain("↓ 回到底部");
    expect(html).toContain("复制输出");
    expect(html).toContain("确认 (y)");
    expect(html).toContain("取消 (n)");
    expect(html).toContain("Ctrl+C 中断");
    expect(html).toContain("输入回复或指令，按 Enter 发送到终端…");
  });

  it("follows the snapshot theme and keeps the console suitable for ANSI output", () => {
    expect(html).toMatch(/:root\[data-theme="light"\]\s*\{[^}]*--bg: #f4f4f6;/);
    expect(html).toMatch(/:root\[data-theme="dark"\]\s*\{[^}]*--bg: #111216;/);
    expect(html).toContain('setAttribute("data-theme", next && next.theme === "dark" ? "dark" : "light")');
    expect(html).toMatch(/\.terminal-output\s*\{[^}]*color-scheme: dark;[^}]*background: #16161a;/);
  });

  it("renders prominent Agent and Trigger Source badges", () => {
    expect(html).toContain('id="meta-agent"');
    expect(html).toContain('id="meta-source"');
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

describe("writeDrawerPageFile", () => {
  it("writes bayclaw-shell-drawer.html with 0600 permissions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bayclaw-drawer-"));
    try {
      const filePath = await writeDrawerPageFile(dir);
      expect(filePath).toBe(join(dir, "bayclaw-shell-drawer.html"));
      const info = await stat(filePath);
      expect(info.mode & 0o777).toBe(0o600);
      expect(await readFile(filePath, "utf8")).toBe(renderDrawerPageHtml());
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
