// @vitest-environment node
import { Script } from "node:vm";
import { describe, expect, it, vi } from "vitest";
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
      "managed-image-usage", "managed-image-bar", "cap-image-gen",
      "cap-llm-hint", "cap-embedding-hint", "cap-web-search-hint", "cap-image-gen-hint",
    ]);
    expectControls(panel("star"), [
      "star-enabled", "star-detected", "star-runtime", "star-install", "star-rollback", "star-progress",
      "star-mode", "star-remote-field", "star-landing", "star-memory-panel", "star-memory-health",
      "star-memory-summary", "star-memory-detail", "star-memory-probe", "star-memory-rebuild",
      "star-memory-action-error", "star-memory-agents", "herdr-enabled",
    ]);
  });

  it("keeps the linked account visible and enables another Star retry after each attempt", async () => {
    const control = () => ({
      textContent: "", hidden: false, disabled: false, setAttribute: vi.fn(), addEventListener: vi.fn(),
    });
    const controls = {
      unifiedName: control(), unifiedCli: control(), unifiedStar: control(),
      unifiedSync: control(), unifiedSignIn: control(), unifiedUnlink: control(),
    };
    const linked = {
      status: "signed_in", user: { name: "Alex" }, profileLinked: true, profileName: "desk",
    };
    const synced = { ...linked, starHandshake: "ok" };
    const onUnifiedAuthChanged = vi.fn();
    const syncUnifiedAuth = vi.fn()
      .mockResolvedValueOnce({ ...linked, starHandshake: "fallback", starHandshakeReason: "gateway" })
      .mockRejectedValueOnce(new Error("IPC unavailable"))
      .mockResolvedValueOnce(synced);
    const api = { onUnifiedAuthChanged, syncUnifiedAuth, getUnifiedAuthStatus: async () => synced };
    const start = html.indexOf("function setAccountStatus(");
    const end = html.indexOf("function formatQuotaNumber(", start);
    const load = new Script(html.slice(start, end) + "\nloadUnifiedAuth").runInNewContext({
      ...controls, unifiedBusy: false, showError: vi.fn(), window: { shellSetupAPI: api },
    });
    const render = onUnifiedAuthChanged.mock.calls[0]?.[0];
    const { unifiedStar, unifiedName, unifiedCli, unifiedSync, unifiedUnlink } = controls;
    for (const starHandshake of ["pending", "skipped"]) {
      render({ ...linked, starHandshake });
      expect(unifiedStar.setAttribute).toHaveBeenLastCalledWith("data-tone", "idle");
    }
    render({ ...linked, starHandshake: "fallback", starHandshakeReason: "private detail" });
    expect(unifiedStar.textContent).not.toContain("private detail");
    const click = unifiedSync.addEventListener.mock.calls[0]?.[1];
    click();
    click();
    expect(syncUnifiedAuth).toHaveBeenCalledOnce();
    expect(unifiedSync.disabled).toBe(true);
    expect(unifiedUnlink.disabled).toBe(true);
    expect(unifiedName.textContent).toBe("Alex");
    expect(unifiedCli.textContent).toContain("desk");
    await vi.waitFor(() => expect(unifiedSync.disabled).toBe(false));
    expect(unifiedStar.textContent).toMatch(/网关.*立即同步/);
    expect(unifiedStar.setAttribute).toHaveBeenLastCalledWith("data-tone", "warn");
    expect(unifiedUnlink.disabled).toBe(false);
    click();
    await vi.waitFor(() => expect(unifiedSync.disabled).toBe(false));
    click();
    await vi.waitFor(() => expect(unifiedSync.disabled).toBe(false));
    expect(syncUnifiedAuth).toHaveBeenCalledTimes(3);
    expect(unifiedStar.textContent).toBe("已同步 · Synced");
    expect(unifiedStar.setAttribute).toHaveBeenLastCalledWith("data-tone", "ok");
    const staleRead = load();
    render({ status: "signed_out" });
    await staleRead;
    expect(unifiedStar.textContent).toBe("未同步");
    expect(unifiedUnlink.disabled).toBe(true);
  });

  it("renders image quota and per-capability readiness and sends image mode changes", async () => {
    const account = panel("account");
    expect(account.indexOf("今日生图用量")).toBeGreaterThan(account.indexOf("今日联网搜索用量"));
    expect(account).toContain("生图服务（Image Generation）");
    expect(account).toMatch(/id="cap-image-gen"[^>]*aria-describedby="cap-image-gen-hint"[^>]*>\s*<option value="managed">团队托管（默认，免配密钥）<\/option>\s*<option value="byok">个人密钥（BYOK）<\/option>/);

    const control = () => ({
      value: "", textContent: "", hidden: false, disabled: false, style: { width: "" },
      setAttribute: vi.fn(), addEventListener: vi.fn(),
    });
    const controls = {
      managedStatus: control(), managedRefresh: control(), managedEmbeddingNotice: control(),
      managedTokenUsage: control(), managedTokenBar: control(),
      managedSearchUsage: control(), managedSearchBar: control(),
      managedImageUsage: control(), managedImageBar: control(),
      capLlm: control(), capEmbedding: control(), capWebSearch: control(), capImageGen: control(),
      capLlmHint: control(), capEmbeddingHint: control(), capWebSearchHint: control(), capImageGenHint: control(),
    };
    const onManagedCapabilitiesChanged = vi.fn();
    const setManagedCapabilities = vi.fn();
    const start = html.indexOf("function formatQuotaNumber(value)");
    const end = html.indexOf("var memoryApi =", start);
    new Script(html.slice(start, end)).runInNewContext({
      ...controls, managedBusy: false, showError: vi.fn(),
      window: { shellSetupAPI: { onManagedCapabilitiesChanged, setManagedCapabilities } },
    });
    const render = onManagedCapabilitiesChanged.mock.calls[0]?.[0];
    const server = {
      llm: { enabled: true, defaultModel: "team-chat" },
      embedding: { enabled: false },
      webSearch: { enabled: true, upstream: "team-search", fallbackConfigured: true },
    };
    render({ status: "ready", server });
    expect(controls.capLlmHint.textContent).toBe("已就绪 · team-chat");
    expect(controls.capEmbeddingHint.textContent).toBe("服务端未启用（可切换为个人密钥）");
    expect(controls.capEmbeddingHint.setAttribute).toHaveBeenLastCalledWith("data-tone", "warn");
    expect(controls.capWebSearchHint.textContent).toBe("已就绪 · team-search · 含降级兜底");
    expect(controls.capImageGenHint.textContent).toBe("服务端未启用（可切换为个人密钥）");
    expect(controls.managedImageUsage.textContent).toBe("-- / --");

    const ready = {
      status: "ready",
      server: {
        ...server,
        imageGen: { enabled: true, defaultModel: "team-image", usedToday: 3, dailyLimit: 10, fallbackConfigured: true },
        quota: { usedImagesToday: 5, dailyImageLimit: 20 },
      },
    };
    render(ready);
    expect(controls.capImageGenHint.textContent).toBe("已就绪 · team-image · 含降级兜底");
    expect(controls.managedImageUsage.textContent).toBe("5 / 20");
    expect(controls.managedImageBar.style.width).toBe("25%");
    render({ ...ready, server: { ...ready.server, quota: undefined } });
    expect(controls.managedImageUsage.textContent).toBe("3 / 10");
    render({ ...ready, status: "offline" });
    expect(controls.capImageGenHint.hidden).toBe(true);
    render({ ...ready, status: "disabled" });
    expect(controls.capImageGenHint.textContent).toBe("服务端未启用（可切换为个人密钥）");

    setManagedCapabilities.mockResolvedValue({ ...ready, modes: { imageGen: "byok" } });
    controls.capImageGen.value = "byok";
    const [event, change] = controls.capImageGen.addEventListener.mock.calls[0] ?? [];
    expect(event).toBe("change");
    change();
    expect(controls.capImageGen.disabled).toBe(true);
    expect(setManagedCapabilities).toHaveBeenCalledWith({ imageGen: "byok" });
    await vi.waitFor(() => expect(controls.capImageGen.disabled).toBe(false));
    expect(controls.capImageGenHint.textContent).toBe("使用星舵内配置的个人密钥");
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
