// @vitest-environment node
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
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
    expect(html).toContain('id="address-input"');
    expect(html).toContain('id="copy-share-link"');
    expect(html).toContain('id="icon-check"');
    expect(html).toContain("-webkit-user-select: text");
    expect(html).toContain("api.openLink");
    expect(html).toContain("api.copyShareLink");
    expect(html).toContain("api.onFocusAddressBar");

    expect(html).toContain('"auxclick"');
    expect(html).toContain('"contextmenu"');
    expect(html).toContain('"dragstart"');
    expect(html).toContain('"drop"');
    expect(html).toContain('"wheel"');
    expect(html).toContain('"dblclick"');
  });
});

function loadLinkControls() {
  function element() {
    const attrs = new Map<string, string>();
    const listeners = new Map<string, (event?: unknown) => void | Promise<void>>();
    return {
      attrs,
      listeners,
      setAttribute: attrs.set.bind(attrs),
      hasAttribute: attrs.has.bind(attrs),
      removeAttribute: attrs.delete.bind(attrs),
      addEventListener: listeners.set.bind(listeners),
    };
  }
  type Listener = (snapshot: { tabs: unknown[]; activePath?: string; canCopyShareLink?: boolean }) => void;
  let render: Listener = () => { throw new Error("Missing state handler"); };
  let focus: () => void = () => { throw new Error("Missing focus handler"); };
  const addressBox = element();
  const addressInput = {
    ...element(),
    title: "",
    value: "",
    select: vi.fn(),
    focus() {
      document.activeElement = addressInput;
      void this.listeners.get("focus")?.();
    },
    blur() {
      document.activeElement = null;
      void this.listeners.get("blur")?.();
    },
  };
  const shareIcon = {};
  const checkIcon = {};
  const copyButton = {
    ...element(),
    disabled: true,
    firstElementChild: shareIcon,
    replaceChildren(icon: object) { this.firstElementChild = icon; },
  };
  const elements: Record<string, unknown> = {
    "address-box": addressBox,
    "address-input": addressInput,
    "copy-share-link": copyButton,
    "icon-check": { content: { firstElementChild: { cloneNode: () => checkIcon } } },
  };
  const document = {
    activeElement: null as typeof addressInput | null,
    documentElement: element(),
    getElementById: (id: string) => elements[id] ?? null,
  };
  const openLink = vi.fn<() => Promise<{ ok: boolean; error?: string }>>().mockResolvedValue({ ok: true });
  const copyShareLink = vi.fn().mockResolvedValue({ ok: true });
  const window = {
    bayclawTabBarAPI: {
      openLink,
      copyShareLink,
      onStateChanged(callback: Listener) { render = callback; },
      onFocusAddressBar(callback: typeof focus) { focus = callback; },
    },
  };
  const script = renderBayClawTabBarPageHtml().match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? "";
  new Function("window", "document", script)(window, document);

  async function keydown(key: string, modifiers = {}) {
    const preventDefault = vi.fn();
    await addressInput.listeners.get("keydown")?.({ key, preventDefault, metaKey: false, ctrlKey: false, ...modifiers });
    return preventDefault;
  }
  return {
    addressBox, addressInput, checkIcon, copyButton, copyShareLink, document, focus,
    keydown, openLink, render, shareIcon,
  };
}

describe("tab bar link controls", () => {
  it("synchronizes the path, selects on focus, and opens links on Enter", async () => {
    const { addressInput, document, focus, keydown, openLink, render } = loadLinkControls();
    render({ tabs: [], activePath: "/team/issues" });
    expect(addressInput.value).toBe("/team/issues");
    expect(addressInput.title).toBe("/team/issues");
    focus();
    expect(document.activeElement).toBe(addressInput);
    expect(addressInput.select).toHaveBeenCalled();
    addressInput.value = "/team/projects";
    render({ tabs: [], activePath: "/team/issues/ISS-1" });
    expect(addressInput.value).toBe("/team/projects");
    expect(await keydown("Enter")).toHaveBeenCalledOnce();
    expect(openLink).toHaveBeenLastCalledWith("/team/projects", { newTab: false });
    expect(document.activeElement).toBeNull();
    expect(addressInput.value).toBe("/team/issues/ISS-1");

    for (const modifiers of [{ metaKey: true }, { ctrlKey: true }]) {
      focus();
      await keydown("Enter", modifiers);
      expect(openLink).toHaveBeenLastCalledWith("/team/issues/ISS-1", { newTab: true });
    }
  });

  it("keeps rejected input focused and clears errors on edit, Escape, or blur", async () => {
    const { addressBox, addressInput, document, focus, keydown, openLink, render } = loadLinkControls();
    render({ tabs: [], activePath: "/team/issues" });
    focus();
    addressInput.value = "invalid";
    openLink.mockResolvedValue({ ok: false, error: "Invalid link" });
    await keydown("Enter");
    expect(document.activeElement).toBe(addressInput);
    expect(addressInput.value).toBe("invalid");
    expect(addressInput.title).toBe("Invalid link");
    expect(addressInput.attrs.get("aria-invalid")).toBe("true");
    expect(addressBox.attrs.get("data-error")).toBe("true");
    await addressInput.listeners.get("input")?.();
    expect(addressBox.attrs.has("data-error")).toBe(false);
    await keydown("Enter");
    expect(await keydown("Escape")).toHaveBeenCalledOnce();
    expect(addressInput.value).toBe("/team/issues");
    expect(addressInput.attrs.has("aria-invalid")).toBe(false);
    expect(document.activeElement).toBeNull();

    focus();
    addressInput.value = "invalid again";
    await keydown("Enter");
    addressInput.blur();
    expect(addressInput.value).toBe("/team/issues");
    expect(addressBox.attrs.has("data-error")).toBe(false);
  });

  it("disables sharing when unavailable and restores the share icon after feedback", async () => {
    const { checkIcon, copyButton, copyShareLink, render, shareIcon } = loadLinkControls();
    vi.useFakeTimers();
    try {
      render({ tabs: [], canCopyShareLink: false });
      expect(copyButton.disabled).toBe(true);
      await copyButton.listeners.get("click")?.();
      expect(copyShareLink).not.toHaveBeenCalled();
      render({ tabs: [] });
      expect(copyButton.disabled).toBe(true);
      render({ tabs: [], canCopyShareLink: true });
      expect(copyButton.disabled).toBe(false);
      copyShareLink.mockResolvedValueOnce({ ok: false });
      await copyButton.listeners.get("click")?.();
      expect(copyButton.firstElementChild).toBe(shareIcon);
      await copyButton.listeners.get("click")?.();
      expect(copyButton.firstElementChild).toBe(checkIcon);
      expect(copyButton.attrs.get("data-copied")).toBe("true");
      vi.advanceTimersByTime(1500);
      expect(copyButton.firstElementChild).toBe(shareIcon);
      expect(copyButton.attrs.has("data-copied")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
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
