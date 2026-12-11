// @vitest-environment node
import { Script } from "node:vm";
import { describe, expect, it } from "vitest";
import { renderSetupPageHtml } from "./setup-page";

const html = renderSetupPageHtml();

function panel(section: string): string {
  const start = html.indexOf(`<section id="panel-${section}"`);
  expect(start).toBeGreaterThan(-1);
  const end = html.indexOf("\n          </section>", start);
  expect(end).toBeGreaterThan(start);
  return html.slice(start, end);
}

function expectControls(markup: string, ids: string[]): void {
  for (const id of ids) expect(markup).toContain(`id="${id}"`);
}

describe("renderSetupPageHtml", () => {
  it("connects the sidebar tabs to four panels and the footer to the settings form", () => {
    expect(html).toContain('<aside class="sidebar">');
    expect(html).toContain('<main class="workspace">');
    expect(html).toMatch(/<nav class="nav" role="tablist"[^>]+aria-orientation="vertical"/);
    for (const section of ["account", "star", "permissions", "network"]) {
      expect(html).toContain(`id="tab-${section}" data-section="${section}" role="tab" aria-controls="panel-${section}"`);
      expect(panel(section)).toContain(`data-panel="${section}" role="tabpanel" aria-labelledby="tab-${section}"`);
    }
    expectControls(html, ["nav-permissions-dot", "nav-network-dot", "save-bar", "dirty-indicator", "error"]);
    expect(html).toContain('<button id="submit" type="submit" form="setup-form"');
  });

  it("keeps the account, hosted capability, Star runtime and memory controls in their panels", () => {
    expectControls(panel("account"), [
      "unified-account", "unified-sync", "unified-sign-in", "unified-unlink",
      "managed-capabilities", "managed-token-bar", "managed-search-bar", "managed-refresh",
      "managed-embedding-notice", "cap-llm", "cap-embedding", "cap-web-search",
    ]);
    expectControls(panel("star"), [
      "star-enabled", "star-detected", "star-runtime", "star-install", "star-rollback", "star-progress",
      "star-mode", "star-remote-field", "star-landing", "star-memory-panel", "star-memory-health",
      "star-memory-summary", "star-memory-detail", "star-memory-probe", "star-memory-rebuild",
      "star-memory-action-error", "star-memory-agents", "herdr-enabled",
    ]);
  });

  it("defaults the Star floating orb checkbox to on and includes it in config saves", () => {
    expect(panel("star")).toContain('<input id="star-floating-enabled" name="starFloatingEnabled" type="checkbox" checked />');
    expect(panel("star")).toContain('<label for="star-floating-enabled">');
    expect(html).toMatch(/var configInputs = \[[^\]]*\bstarFloatingEnabledInput\b/);
    expect(html).toContain('starFloatingEnabledInput.checked = star.floatingEnabled !== false;');
    expect(html).toContain('floatingEnabled: starFloatingEnabledInput.checked,');
  });

  it("recommends local management first and defaults to it when the mode is missing", () => {
    const modeOptions = panel("star").match(/<select id="star-mode"[^>]*>([\s\S]*?)<\/select>/)?.[1] ?? "";
    expect([...modeOptions.matchAll(/<option value="([^"]+)"/g)].map((option) => option[1]))
      .toEqual(["local", "attached", "remote"]);
    expect(modeOptions).toContain('本机托管 · Local（推荐）');
    expect(html).toContain('starModeInput.value = star.mode || "local";');
  });

  it("renders the permissions groups and the network warning entry point", () => {
    const permissions = panel("permissions");
    expectControls(permissions, [
      "perm-heading", "perm-refresh", "perm-envelope-banner", "perm-core-list", "perm-advanced-list",
      "perm-herdr-hint", "perm-adhoc-hint",
    ]);
    expect(permissions).toMatch(/<p id="perm-feedback"[^>]+role="status"[^>]+hidden/);
    expect(permissions).toContain('<details id="perm-advanced-details" class="perm-advanced" hidden>');
    const network = panel("network");
    expectControls(network, [
      "server-url", "allow-self-signed", "collab-host", "tunnel-status-panel", "tunnel-lnp-warning",
      "tunnel-error-note", "tunnel-probe", "tunnel-enabled", "tunnel-canonical-host", "tunnel-lan-addr",
      "tunnel-bootstrap-url",
    ]);
    expect(network).toMatch(/<div id="tunnel-lnp-notice"[^>]+hidden>\s*<p id="tunnel-lnp-warning"[^>]*><\/p>\s*<button id="tunnel-open-permissions"[^>]+type="button">前往系统权限处理<\/button>/);
  });

  it("uses neutral surfaces and follows system dark only without an explicit theme", () => {
    expect(html).toMatch(/:root\[data-theme="light"\]\s*\{[^}]*--bg: #f5f6f8;[^}]*--sidebar-bg: #f0f2f5;[^}]*--panel: #ffffff;[^}]*--accent: #1d6bf3;/);
    expect(html).toMatch(/:root\[data-theme="dark"\]\s*\{[^}]*--bg: #0e1015;[^}]*--sidebar-bg: #12141b;[^}]*--panel: #161922;[^}]*--accent: #60a5fa;/);
    expect(html).toMatch(/@media \(prefers-color-scheme: dark\)\s*\{\s*:root:not\(\[data-theme\]\)\s*\{/);
    expect(html).toMatch(/body\s*\{[^}]*background: var\(--bg\);/);
    expect(html).toMatch(/\.workspace\s*\{[^}]*background: var\(--panel\);/);
  });

  it("retains the strict CSP and emits a valid inline script", () => {
    expect(html).toContain(`content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'"`);
    const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    expect(script).toBeDefined();
    expect(() => new Script(script ?? "")).not.toThrow();
    expect(script).not.toContain("innerHTML");
  });
});
