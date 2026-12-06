// @vitest-environment node
import { mkdtemp, rm, stat } from "node:fs/promises";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { renderRailPageHtml, writeRailPageFile } from "./rail-page";

const STRICT_CSP =
  "content=\"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'\"";

describe("renderRailPageHtml", () => {
  const html = renderRailPageHtml();

  it("is a complete HTML document with a strict CSP", () => {
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain(STRICT_CSP);
    expect(html).toContain("<html lang=\"en\">");
  });

  it("renders the three views and the settings entry", () => {
    expect(html).toContain('data-view="star"');
    expect(html).toContain('data-view="bayclaw"');
    expect(html).toContain('data-view="monitor"');
    expect(html).toContain('id="settings-button"');
    expect(html).toContain('aria-label="星舵 Star"');
    expect(html).toContain('aria-label="团队空间 Team Space"');
    expect(html).toContain('aria-label="本机执行监控 Local Agents"');
    expect(html).toContain('aria-label="设置 Settings"');
  });

  it("places the unified account entry above settings", () => {
    expect(html).toContain('id="account-button"');
    expect(html).toContain('aria-label="账户 Account"');
    expect(html.indexOf('id="account-button"')).toBeLessThan(
      html.indexOf('id="settings-button"'),
    );
    expect(html).toContain('id="account-initials"');
    expect(html).toContain('id="account-dot"');
  });

  it("only uses the shellChromeAPI bridge", () => {
    expect(html).toContain("window.shellChromeAPI");
    expect(html).toContain("selectView");
    expect(html).toContain("openSettings");
    expect(html).toContain("openAccount");
    expect(html).toContain("onStateChanged");
    expect(html).toContain("getState");
    expect(html).toContain("starUnread");
    expect(html).toContain("bayclawUnread");
    expect(html).toContain("activeAgentCount");
    expect(html).toContain("blockedAgentCount");
    expect(html).toContain("unifiedAuthStatus");
    expect(html).toContain("unifiedUserName");
  });

  it("loads no remote assets and never assigns markup from state", () => {
    expect(html).not.toContain("http://");
    expect(html).not.toContain("https://");
    expect(html).not.toContain("<script src");
    expect(html).not.toContain("<link ");
    expect(html).not.toContain("innerHTML");
    expect(html).not.toContain("outerHTML");
  });

  it("keeps the rail at 52px and harmonizes with Star's botanical teal palette", () => {
    expect(html).toContain("width: 52px");
    expect(html).toContain("--rail-bg: #122e32");
    expect(html).toContain("--rail-border: #254347");
    expect(html).toContain("--icon: #9cb5b2");
    expect(html).toContain("--icon-active: #edefe7");
    expect(html).toContain("--star: #f4ad82");
    expect(html).toContain("--bayclaw: #7cc4fa");
    expect(html).toContain("--monitor: #87d8cd");
    expect(html).toContain("--danger: #f4ad82");
    expect(html).toContain("background: #1d3c40");
    expect(html).toContain("background: #24474b");
  });

  it("hides the redundant monitor icon when Star is enabled while keeping it visible when Star is disabled", () => {
    expect(html).toContain("buttons.monitor.hidden = state.starEnabled === true");
    expect(html).toContain("buttons.star.hidden = state.starEnabled === false");
    const match = html.match(/<script>([\s\S]*?)<\/script>/);
    expect(match?.[1]).toBeTruthy();
    expect(() => new Function(match?.[1] ?? "")).not.toThrow();
  });

  it("renders a minimal 8px tunnel network status dot with formal Chinese tooltips", () => {
    expect(html).toContain('id="network-indicator"');
    expect(html).toContain('id="network-dot"');
    expect(html).toContain("width: 8px");
    expect(html).toContain("height: 8px");
    expect(html).toContain("tunnelEnabled");
    expect(html).toContain("networkTransport");
    expect(html).toContain("内网直连");
    expect(html).toContain("P2P 隧道直连");
    expect(html).toContain("加密中继隧道");
    expect(html).toContain("当前离线");
    expect(html).toContain(
      "本地网络权限未开启，请在系统设置 → 隐私与安全性 → 本地网络中允许 BayClaw",
    );
  });
});

describe("writeRailPageFile", () => {
  it("writes bayclaw-shell-rail.html with 0600 permissions", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bayclaw-rail-"));
    try {
      const filePath = await writeRailPageFile(directory);
      expect(filePath).toBe(join(directory, "bayclaw-shell-rail.html"));
      const info = await stat(filePath);
      expect(info.mode & 0o777).toBe(0o600);
      expect(await readFile(filePath, "utf8")).toBe(renderRailPageHtml());
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
