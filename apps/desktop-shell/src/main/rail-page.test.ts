// @vitest-environment node
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { renderRailPageHtml, writeRailPageFile } from "./rail-page";
import { XINGDUO_MARK_DARK, XINGDUO_MARK_LIGHT } from "./xingduo-logo-data";

const STRICT_CSP =
  "content=\"default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'\"";

function stubElement() {
  const attributes = new Map<string, string>();
  const listeners = new Map<string, () => void>();
  return {
    attributes,
    listeners,
    hidden: false,
    textContent: "",
    setAttribute: (name: string, value: string) => attributes.set(name, value),
    toggleAttribute: (name: string, enabled: boolean) => {
      if (enabled) attributes.set(name, "");
      else attributes.delete(name);
    },
    addEventListener: (event: string, listener: () => void) => listeners.set(event, listener),
  };
}

describe("renderRailPageHtml", () => {
  const html = renderRailPageHtml();
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? "";

  it("is a complete light-first HTML document with a strict CSP", () => {
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain(STRICT_CSP);
    expect(html).toContain('<html lang="zh-Hans" data-theme="light">');
    expect(html).toMatch(/:root\[data-theme="light"\]\s*\{[^}]*--rail-bg: #f4f4f6/);
    expect(html).toMatch(/:root\[data-theme="dark"\]\s*\{[^}]*--rail-bg: #111216/);
  });

  it("renders two labeled destinations with the official Xingduo logo and BayClaw shell emblem", () => {
    expect([...html.matchAll(/<button\s[^>]*data-view="([^"]+)"/g)].map((match) => match[1])).toEqual([
      "star",
      "bayclaw",
    ]);
    expect(html).not.toMatch(/monitor/i);
    expect(html).toContain('class="mode-thumb" aria-hidden="true"');
    expect(html).toContain('aria-label="星舵 Star"');
    expect(html).toContain('aria-label="贝壳 BayClaw"');
    expect(html).toContain('class="mode-label">星舵</span>');
    expect(html).toContain('class="mode-label">贝壳</span>');
    expect(html).toContain(`class="star-logo star-logo-light" src="${XINGDUO_MARK_LIGHT}"`);
    expect(html).toContain(`class="star-logo star-logo-dark" src="${XINGDUO_MARK_DARK}"`);
    expect(html).toContain('viewBox="0 0 28 28" width="32" height="32"');
    expect(html).toContain('class="shell-body"');
    expect(html).toContain('aria-label="账户 Account"');
    expect(html).toContain('aria-label="设置 Settings"');
    expect(html.indexOf('id="account-button"')).toBeLessThan(html.indexOf('class="utility-row"'));
  });

  it("fits the 76px rail with a full-height segmented dock and exact 50/50 sliding thumb", () => {
    expect(html).toMatch(/\.rail\s*\{[^}]*width: 76px;[^}]*padding: 14px 0 14px;/);
    expect(html).toContain('.rail[data-mac-inset="true"] { padding-top: 46px; }');
    expect(html).toMatch(/\.mode-dock\s*\{[^}]*flex: 1 1 auto;[^}]*width: 64px;[^}]*gap: 4px;/);
    expect(html).toMatch(/\.mode-thumb\s*\{[^}]*height: calc\(50% - 6px\);/);
    expect(html).toContain('.mode-dock[data-active="star"] .mode-thumb { transform: translateY(0); }');
    expect(html).toContain('.mode-dock[data-active="bayclaw"] .mode-thumb { transform: translateY(calc(100% + 4px)); }');
    expect(html).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{[^}]*\.mode-thumb, \.mode-btn, \.star-logo\s*\{ transition: none/);
    expect(html).toMatch(/\.dot\s*\{[^}]*top: 10px;\s*left: 10px;/);
    expect(html).toMatch(/\.badge\s*\{[^}]*top: 8px;\s*right: 8px;/);
  });

  it("loads no remote assets and never assigns markup from state", () => {
    expect(html).not.toMatch(/https?:\/\/|<script src|<link |innerHTML|outerHTML|insertAdjacentHTML/);
    expect(script).toBeTruthy();
    expect(() => new Function(script)).not.toThrow();
  });

  it("applies bridge updates and preserves badge, account, and tunnel behavior", async () => {
    const nodes = new Map<string, ReturnType<typeof stubElement>>();
    const node = (key: string) => {
      const existing = nodes.get(key);
      if (existing) return existing;
      const element = stubElement();
      nodes.set(key, element);
      return element;
    };
    const document = { documentElement: node("html"), querySelector: node, getElementById: node };
    let applyState = (_state: object) => {};
    const initialState = {
      activeView: "bayclaw",
      theme: "dark",
      platform: "darwin",
      isFullScreen: false,
      starEnabled: true,
      starState: "running",
      starUnread: 2,
      activeAgentCount: 3,
      blockedAgentCount: 0,
      bayclawUnread: 100,
      unifiedAuthStatus: "signed_in",
      unifiedUserName: "Ada Lovelace",
      tunnelEnabled: true,
      networkTransport: { state: "tsnet_derp", relay: "SIN", lanBlockedByOSPermission: true },
    };
    const bridge = {
      selectView: vi.fn(),
      openSettings: vi.fn(),
      openAccount: vi.fn(),
      getState: vi.fn().mockResolvedValue(initialState),
      onStateChanged: (callback: typeof applyState) => { applyState = callback; },
    };
    new Function("window", "document", script)({ shellChromeAPI: bridge }, document);
    await Promise.resolve();

    expect(node("html").attributes.get("data-theme")).toBe("dark");
    expect(node(".rail").attributes.get("data-mac-inset")).toBe("true");
    expect(node(".mode-dock").attributes.get("data-active")).toBe("bayclaw");
    expect(node('[data-view="bayclaw"]').attributes.get("aria-current")).toBe("true");
    expect(node('[data-view="star"]').attributes.get("aria-current")).toBe("false");
    expect(node("[data-star-badge]")).toMatchObject({ textContent: "5", hidden: false });
    expect(node("[data-bayclaw-badge]")).toMatchObject({ textContent: "99+", hidden: false });
    expect(node("[data-star-dot]").hidden).toBe(false);
    expect(node("[data-star-dot]").attributes.get("data-tone")).toBe("live");
    expect(node("account-initials").textContent).toBe("AL");
    expect(node("account-silhouette").attributes.has("hidden")).toBe(true);
    expect(node("account-dot").attributes.get("data-tone")).toBe("ok");
    expect(node("network-dot").attributes.get("data-state")).toBe("tsnet_derp");
    expect(node("network-indicator").attributes.get("title")).toBe(
      "加密中继隧道（SIN）\n本地网络权限未开启，请在系统设置 → 隐私与安全性 → 本地网络中允许 BayClaw",
    );

    applyState({
      ...initialState,
      activeView: "unexpected",
      theme: undefined,
      isFullScreen: true,
      blockedAgentCount: 1,
      bayclawUnread: 0,
      unifiedAuthStatus: "signed_out",
      tunnelEnabled: false,
    });
    expect(node("html").attributes.get("data-theme")).toBe("light");
    expect(node(".rail").attributes.get("data-mac-inset")).toBe("false");
    expect(node(".mode-dock").attributes.get("data-active")).toBe("star");
    expect(node('[data-view="star"]').attributes.get("aria-current")).toBe("true");
    expect(node('[data-view="bayclaw"]').attributes.get("aria-current")).toBe("false");
    expect(node("[data-star-dot]").attributes.get("data-tone")).toBe("danger");
    expect(node("[data-bayclaw-badge]")).toMatchObject({ textContent: "", hidden: true });
    expect(node("account-initials").hidden).toBe(true);
    expect(node("account-silhouette").attributes.has("hidden")).toBe(false);
    expect(node("account-dot").attributes.get("data-tone")).toBe("idle");
    expect(node("network-indicator").hidden).toBe(true);

    node('[data-view="star"]').listeners.get("click")?.();
    node('[data-view="bayclaw"]').listeners.get("click")?.();
    node("account-button").listeners.get("click")?.();
    node("settings-button").listeners.get("click")?.();
    applyState(initialState);
    node("network-indicator").listeners.get("click")?.();
    applyState({ ...initialState, networkTransport: { state: "lan", lanBlockedByOSPermission: false } });
    node("network-indicator").listeners.get("click")?.();
    expect(bridge.selectView.mock.calls).toEqual([["star"], ["bayclaw"]]);
    expect(bridge.openAccount).toHaveBeenCalledOnce();
    expect(bridge.openSettings.mock.calls).toEqual([[], ["permissions"], ["network"]]);
  });

  it("keeps the 8px network status dot and formal Chinese tooltips", () => {
    expect(html).toMatch(/\.network-dot\s*\{[^}]*width: 8px;\s*height: 8px;/);
    for (const tooltip of ["内网直连", "P2P 隧道直连", "加密中继隧道", "正在检测网络连接…", "当前离线", "网络隧道异常"]) {
      expect(html).toContain(tooltip);
    }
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
