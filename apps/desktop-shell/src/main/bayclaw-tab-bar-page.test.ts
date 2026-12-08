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

  it("matches the 40px shell chrome with themed tabs and macOS traffic light clearance", () => {
    expect(html).toContain('<html lang="zh-Hans" data-theme="light">');
    expect(html).toContain("height: 40px");
    expect(html).toMatch(/:root\[data-theme="light"\]\s*\{[^}]*--bg: #f4f4f6;[^}]*--tab-active: #ffffff;/);
    expect(html).toMatch(/:root\[data-theme="dark"\]\s*\{[^}]*--bg: #111216;[^}]*--tab-active: #222530;/);
    expect(html).toContain("box-shadow: var(--tab-active-shadow)");
    expect(html).toContain('.bar[data-traffic-light-inset="true"] { padding-left: 78px; }');
    expect(html).toContain("-webkit-app-region: drag");
    expect(html).toContain("-webkit-app-region: no-drag");
    expect(html).toContain("height: 30px");
    expect(html).toContain("max-width: 196px");
    expect(html).toContain("min-width: 100px");
    expect(html).toContain("width: 34px");
  });

  it("applies theme and inset on state changes, including legacy snapshots", () => {
    const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? "";
    const rootAttributes = new Map<string, string>();
    const barAttributes = new Map<string, string>();
    const document = {
      documentElement: { setAttribute: rootAttributes.set.bind(rootAttributes) },
      getElementById: (id: string) => id === "bar"
        ? { setAttribute: barAttributes.set.bind(barAttributes) }
        : null,
    };
    let render: (snapshot: unknown) => void = () => {
      throw new Error("Tab bar did not subscribe to state changes");
    };
    const window = {
      bayclawTabBarAPI: {
        onStateChanged(callback: typeof render) {
          render = callback;
        },
      },
    };
    new Function("window", "document", script)(window, document);

    render({ tabs: [], theme: "dark", trafficLightInset: true });
    expect(rootAttributes.get("data-theme")).toBe("dark");
    expect(barAttributes.get("data-traffic-light-inset")).toBe("true");

    render({ tabs: [] });
    expect(rootAttributes.get("data-theme")).toBe("light");
    expect(barAttributes.get("data-traffic-light-inset")).toBe("false");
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
