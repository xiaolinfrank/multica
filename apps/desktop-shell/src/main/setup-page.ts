import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { UnifiedAuthStarHandshakeReason } from "../shared/types";

const FILE_NAME = "bayclaw-shell-setup.html";
const STAR_HANDSHAKE_HINTS: Record<UnifiedAuthStarHandshakeReason, string> = {
  unavailable: "星舵未就绪，请先启动星舵",
  missing_token: "缺少本机凭据，请重启星舵",
  unauthorized: "本机鉴权失败，请重启星舵",
  unsupported: "当前版本不支持握手，请更新星舵",
  invalid_identity: "账户信息无效，请检查姓名和邮箱",
  busy: '请求过于频繁，请稍后点击"立即同步"',
  gateway: '网关暂不可用，请稍后点击"立即同步"',
  timeout: '握手超时，请点击"立即同步"重试',
  network: "无法连接本机星舵，请启动后重试",
  invalid_response: "星舵响应异常，请更新或重启星舵",
  identity: '星舵未保存账户信息，请点击"立即同步"重试',
  cookies: '无法保存本机会话，请点击"立即同步"重试',
  session: "无法验证团队账户，请检查网络后重试",
  unknown: '握手失败，请点击"立即同步"重试',
};
const ICON_PATHS = {
  account: 'M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2 M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z',
  star: 'M12 3l2.7 6.3L21 12l-6.3 2.7L12 21l-2.7-6.3L3 12l6.3-2.7L12 3Z',
  shield: 'M12 22c-5-2-8-5-8-10V6l8-3 8 3v6c0 5-3 8-8 10Z M9 12l2 2 4-4',
  globe: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z M3 12h18 M12 3c5 5 5 13 0 18-5-5-5-13 0-18Z',
  microphone: 'M9 6a3 3 0 1 1 6 0v6a3 3 0 1 1-6 0V6Z M5 11v1a7 7 0 0 0 14 0v-1 M12 19v3 M9 22h6',
  disk: 'M6 5h12l3 8v6H3v-6l3-8Z M3 13h18 M7 16h.01 M11 16h.01',
  automation: 'M13 2 4 14h7l-1 8 10-12h-7l1-8Z',
  notifications: 'M4 17h16l-2-3V9a6 6 0 1 0-12 0v5l-2 3Z M10 21h4',
  screen: 'M3 4h18v13H3z M12 17v4 M8 21h8',
  chevron: 'm9 6 6 6-6 6',
} as const;

function icon(name: keyof typeof ICON_PATHS): string {
  return `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${ICON_PATHS[name]}" /></svg>`;
}

const SETUP_DARK_TOKENS = `
        --scheme: dark;
        --bg: #0e1015;
        --sidebar-bg: #12141b;
        --panel: #161922;
        --panel-2: #1c202c;
        --border: #2a2f3d;
        --text: #f4f6fb;
        --muted: #9aa2b6;
        --accent: #60a5fa;
        --on-accent: #0b1626;
        --danger: #fb7185;
        --warn: #fbbf24;
        --ok: #34d399;
        --nav-active-bg: #202531;
        --shadow: 0 1px 3px rgb(0 0 0 / 24%);
      `;

/**
 * A self-contained settings screen. It never loads remote assets: the CSP
 * allows inline styles and the inline script only, so the page works offline
 * and the setup preload is the only bridge attached to it.
 */
export function renderSetupPageHtml(): string {
  return `<!doctype html>
<html lang="zh-Hans">
  <head>
    <meta charset="utf-8" />
    <meta
      http-equiv="Content-Security-Policy"
      content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'"
    />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>BayClaw 桌面端设置</title>
    <style>
      :root, :root[data-theme="light"] {
        --scheme: light;
        --bg: #f5f6f8;
        --sidebar-bg: #f0f2f5;
        --panel: #ffffff;
        --panel-2: #f7f8fa;
        --border: #e2e5ec;
        --text: #0b0c10;
        --muted: #5a6070;
        --accent: #1d6bf3;
        --on-accent: #ffffff;
        --danger: #be123c;
        --warn: #b45309;
        --ok: #047857;
        --nav-active-bg: #ffffff;
        --shadow: 0 1px 3px rgb(15 23 42 / 9%);
      }
      :root[data-theme="dark"] {
        ${SETUP_DARK_TOKENS}
      }
      @media (prefers-color-scheme: dark) {
        :root:not([data-theme]) {
          ${SETUP_DARK_TOKENS}
        }
      }
      :root { color-scheme: var(--scheme); }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        height: 100vh;
        overflow: hidden;
        display: flex;
        background: var(--bg);
        color: var(--text);
        font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      }
      .sidebar {
        width: 224px;
        flex-shrink: 0;
        display: flex;
        flex-direction: column;
        border-right: 1px solid var(--border);
        background: var(--sidebar-bg);
      }
      .sidebar-brand { padding: 24px 24px 20px; -webkit-app-region: drag; }
      :root[data-platform="darwin"] .sidebar-brand { padding-top: 48px; }
      .sidebar-brand strong { display: block; font-size: 20px; font-weight: 680; }
      .sidebar-brand span { color: var(--muted); font-size: 12px; }
      .nav { display: grid; gap: 4px; padding: 0 12px; }
      .nav button {
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 9px 11px;
        border: 1px solid transparent;
        background: transparent;
        color: var(--muted);
        text-align: left;
        -webkit-app-region: no-drag;
        transition: background-color 100ms ease-out, color 100ms ease-out;
      }
      .nav button:hover { background: var(--panel-2); color: var(--text); }
      .nav button[aria-selected="true"] {
        border-color: var(--border);
        background: var(--nav-active-bg);
        color: var(--text);
        box-shadow: var(--shadow);
      }
      .nav button[aria-selected="true"] .icon { color: var(--accent); }
      .nav-dot { width: 7px; height: 7px; margin-left: auto; border-radius: 50%; background: var(--warn); }
      .icon { width: 17px; height: 17px; flex: none; vertical-align: middle; }
      .workspace {
        display: flex;
        flex: 1;
        flex-direction: column;
        min-width: 0;
        background: var(--panel);
      }
      .drag-strip { height: 28px; flex-shrink: 0; -webkit-app-region: drag; }
      .workspace-scroll { flex: 1; min-height: 0; overflow-y: auto; padding: 8px 36px 32px; }
      .workspace-inner { width: 100%; max-width: 680px; margin: 0 auto; }
      .panel-heading { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; margin-bottom: 24px; }
      h1 { margin: 0 0 5px; font-size: 26px; font-weight: 680; }
      h2 { margin: 0 0 12px; font-size: 14px; font-weight: 600; }
      p.lead { margin: 0; color: var(--muted); }
      .section-card { margin: 0 0 16px; padding: 18px; border: 1px solid var(--border); border-radius: 12px; }
      .section-card > label:last-child, .section-card > .checkbox:last-child { margin-bottom: 0; }
      [role="tabpanel"]:focus-visible, button:focus-visible, summary:focus-visible {
        outline: 2px solid var(--accent);
        outline-offset: 2px;
      }
      label { display: block; margin-bottom: 18px; }
      .label-text { display: block; margin-bottom: 6px; font-weight: 600; }
      .label-hint { display: block; margin-bottom: 8px; color: var(--muted); font-size: 12px; }
      input[type="url"], input[type="text"], select {
        width: 100%;
        padding: 9px 11px;
        border: 1px solid var(--border);
        border-radius: 8px;
        background: var(--panel-2);
        color: var(--text);
        font: inherit;
      }
      input:focus, select:focus { outline: 2px solid var(--accent); outline-offset: 1px; }
      .checkbox { display: flex; gap: 10px; align-items: flex-start; margin-bottom: 18px; }
      .checkbox input { margin-top: 3px; accent-color: var(--accent); }
      .checkbox label { margin: 0; }
      .checkbox .label-text:only-child { margin: 0; }
      .checkbox span:not(.label-text) { color: var(--muted); }
      .toggle-row { flex-direction: row-reverse; justify-content: space-between; align-items: center; }
      .toggle-row input {
        appearance: none;
        flex: none;
        width: 34px;
        height: 20px;
        margin: 0;
        border: 1px solid var(--muted);
        border-radius: 999px;
        background: var(--panel-2);
        cursor: pointer;
        transition: background-color 100ms ease-out;
      }
      .toggle-row input::before {
        content: "";
        display: block;
        width: 12px;
        height: 12px;
        margin: 3px;
        border-radius: 50%;
        background: var(--muted);
        transition: translate 150ms cubic-bezier(0.23, 1, 0.32, 1);
      }
      .toggle-row input:checked { background: var(--accent); border-color: var(--accent); }
      .toggle-row input:checked::before { translate: 14px; background: var(--on-accent); }
      .section-title { margin: 0 0 4px; font-size: 14px; font-weight: 600; }
      .section-card > .section-title:not(:has(+ .section-note)) { margin-bottom: 14px; }
      .section-note { margin: 0 0 16px; color: var(--muted); font-size: 12px; }
      .detected {
        margin: 0 0 16px;
        padding: 9px 11px;
        border: 1px solid var(--border);
        border-radius: 8px;
        background: var(--panel-2);
        color: var(--muted);
        font-size: 12px;
      }
      .detected[data-found="true"] {
        color: var(--ok);
        border-color: color-mix(in srgb, var(--ok) 35%, var(--panel));
      }
      button {
        width: 100%;
        padding: 10px 14px;
        border: 0;
        border-radius: 8px;
        background: var(--accent);
        color: var(--on-accent);
        font: inherit;
        font-weight: 600;
        cursor: pointer;
      }
      button:disabled, button[aria-disabled="true"] { opacity: 0.6; cursor: default; }
      button.secondary {
        border: 1px solid var(--border);
        background: var(--panel-2);
        color: var(--text);
      }
      .runtime {
        margin: 0 0 18px;
        padding: 12px;
        border: 1px solid var(--border);
        border-radius: 10px;
        background: var(--panel-2);
      }
      .runtime-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        margin-bottom: 6px;
      }
      .runtime-title { font-size: 13px; font-weight: 600; }
      .runtime-state { font-size: 12px; color: var(--muted); }
      .runtime-state[data-tone="ok"] { color: var(--ok); }
      .runtime-state[data-tone="danger"] { color: var(--danger); }
      .runtime-note { margin: 0 0 10px; }
      .runtime-actions { display: flex; gap: 8px; }
      .runtime-actions button { width: auto; flex: 1; padding: 8px 10px; font-size: 13px; }
      .progress {
        overflow: hidden;
        height: 5px;
        margin-top: 10px;
        border-radius: 999px;
        background: var(--border);
      }
      .progress > span {
        display: block;
        height: 100%;
        width: 0;
        border-radius: inherit;
        background: var(--accent);
        transition: width 160ms ease-out;
      }
      .error {
        margin: 0 0 16px;
        padding: 10px 12px;
        border: 1px solid color-mix(in srgb, var(--danger) 30%, var(--panel));
        border-radius: 8px;
        background: color-mix(in srgb, var(--danger) 8%, var(--panel));
        color: var(--danger);
      }
      .account {
        margin: 0 0 22px;
        padding: 14px;
        border: 1px solid var(--border);
        border-radius: 10px;
        background: var(--panel-2);
      }
      .account-title {
        margin: 0 0 2px;
        font-size: 14px;
        font-weight: 600;
      }
      .account-row {
        display: flex;
        gap: 10px;
        justify-content: space-between;
        margin: 0 0 6px;
        font-size: 12px;
      }
      .account-row dt { color: var(--muted); }
      .account-row dd { margin: 0; text-align: right; word-break: break-word; }
      .account-row dd[data-tone="ok"] { color: var(--ok); }
      .account-row dd[data-tone="warn"] { color: var(--danger); }
      .account-actions {
        display: flex;
        gap: 8px;
        margin-top: 12px;
      }
      .account-actions button {
        width: auto;
        flex: 1;
        padding: 8px 10px;
        font-size: 13px;
      }
      .managed {
        margin: 0 0 22px;
        padding: 14px;
        border: 1px solid var(--border);
        border-radius: 10px;
        background: var(--panel-2);
      }
      .managed-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        margin-bottom: 10px;
      }
      .managed-badge {
        font-size: 12px;
        font-weight: 600;
        color: var(--muted);
      }
      .managed-badge[data-tone="ok"] { color: var(--ok); }
      .managed-badge[data-tone="warn"] { color: var(--warn); }
      .managed-badge[data-tone="danger"] { color: var(--danger); }
      .quota-list { margin: 0 0 12px; }
      .quota-item { margin-bottom: 8px; }
      .quota-meta {
        display: flex;
        justify-content: space-between;
        gap: 8px;
        font-size: 12px;
        color: var(--muted);
        margin-bottom: 4px;
      }
      .quota-bar {
        overflow: hidden;
        height: 5px;
        border-radius: 999px;
        background: var(--border);
      }
      .quota-bar > span {
        display: block;
        height: 100%;
        width: 0;
        border-radius: inherit;
        background: var(--accent);
        transition: width 160ms ease-out;
      }
      .managed-grid { display: grid; gap: 8px; margin-bottom: 12px; }
      .managed-option {
        display: grid;
        grid-template-columns: minmax(0, 1fr) minmax(0, 1.35fr);
        align-items: center;
        gap: 8px;
        margin: 0;
      }
      .managed-grid select, .managed-grid .label-text { margin: 0; font-size: 12px; }
      .managed-hint { grid-column: 2; color: var(--muted); font-size: 12px; overflow-wrap: anywhere; }
      .managed-hint[data-tone="warn"] { color: var(--warn); }
      .managed-warn {
        margin: 0 0 12px;
        padding: 9px 11px;
        border: 1px solid color-mix(in srgb, var(--warn) 30%, var(--panel));
        border-radius: 8px;
        background: color-mix(in srgb, var(--warn) 8%, var(--panel));
        color: var(--warn);
        font-size: 12px;
      }
      .managed-actions {
        display: flex;
        justify-content: flex-end;
        margin-bottom: 10px;
      }
      .managed-actions button {
        width: auto;
        padding: 7px 12px;
        font-size: 12px;
      }
      #star-memory-panel .managed-actions { gap: 8px; margin-top: 8px; }
      #star-memory-agents { list-style: none; padding: 0; margin: 12px 0 0; }
      #star-memory-agents:empty { margin: 0; }
      #star-memory-agents li {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        padding: 6px 0;
      }
      #star-memory-agents li button { width: auto; flex: none; padding: 6px 12px; font-size: 12px; }
      #star-memory-agents li p { margin: 2px 0 0; overflow-wrap: anywhere; }
      .managed-privacy {
        margin: 0;
        color: var(--muted);
        font-size: 12px;
        line-height: 1.45;
      }
      .sidebar-footer { margin: auto 0 0; padding: 20px 16px; color: var(--muted); font-size: 12px; }
      .workspace-footer { flex: none; padding: 0 36px; }
      .workspace-footer:has(.save-bar:not([hidden]), .error:not([hidden])) { border-top: 1px solid var(--border); }
      .workspace-footer .error { max-height: 25vh; margin: 12px 0; overflow: auto; overflow-wrap: anywhere; }
      .save-bar { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 12px 0; }
      .save-bar button { flex-shrink: 0; width: auto; }
      #dirty-indicator { color: var(--muted); font-size: 12px; }
      #dirty-indicator[data-dirty="true"] { color: var(--warn); }
      button.compact { width: auto; padding: 6px 10px; font-size: 12px; white-space: nowrap; }
      .perm-envelope {
        display: flex;
        align-items: flex-start;
        gap: 12px;
        padding: 14px;
        margin-bottom: 16px;
        border: 1px solid color-mix(in srgb, var(--accent) 24%, var(--border));
        border-radius: 12px;
        background: color-mix(in srgb, var(--accent) 6%, var(--panel));
      }
      .perm-envelope .icon { color: var(--accent); }
      .perm-envelope h2 { margin: 0 0 4px; }
      .perm-envelope p, .perm-callout, .perm-copy p { margin: 0; color: var(--muted); font-size: 12px; }
      .perm-callout { padding: 10px 12px; margin: 12px 0; border-radius: 8px; background: var(--panel-2); overflow-wrap: anywhere; }
      .perm-list { padding: 0; margin: 0; list-style: none; border: 1px solid var(--border); border-radius: 12px; }
      .perm-list:empty { display: none; }
      .perm-row { display: flex; align-items: flex-start; gap: 10px; padding: 13px 14px; }
      .perm-row + .perm-row { border-top: 1px solid var(--border); }
      .perm-row > .icon { margin-top: 2px; color: var(--muted); }
      .perm-copy { flex: 1; min-width: 0; overflow-wrap: anywhere; }
      .perm-copy p + p { margin-top: 4px; }
      .perm-title { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; margin: 0 0 3px; font-size: 13px; }
      .pill { display: inline-block; width: fit-content; padding: 2px 7px; border-radius: 999px; background: var(--panel-2); }
      .perm-pill { color: var(--muted); font-size: 11px; font-weight: 600; }
      [data-tone="ok"].perm-pill, [data-tone="ok"].perm-callout { --status-color: var(--ok); }
      [data-tone="warn"].perm-pill, [data-tone="warn"].perm-callout { --status-color: var(--warn); }
      [data-tone="danger"].perm-pill, [data-tone="danger"].perm-callout { --status-color: var(--danger); }
      .perm-pill[data-tone], .perm-callout[data-tone] {
        color: var(--status-color, var(--muted));
        background: color-mix(in srgb, var(--status-color, var(--muted)) 10%, var(--panel));
      }
      .perm-copy .perm-restart { display: inline-block; margin-top: 7px; }
      .perm-actions { display: flex; flex-shrink: 0; flex-wrap: wrap; justify-content: flex-end; gap: 6px; }
      .perm-advanced { margin-top: 16px; border: 1px solid var(--border); border-radius: 12px; }
      .perm-advanced summary { display: flex; align-items: center; gap: 10px; padding: 12px 14px; cursor: pointer; border-radius: 12px; list-style: none; }
      .perm-advanced summary::-webkit-details-marker { display: none; }
      .perm-advanced summary .icon { transition: rotate 200ms cubic-bezier(0.23, 1, 0.32, 1); }
      .perm-advanced[open] summary .icon { rotate: 90deg; }
      .perm-advanced summary small { display: block; color: var(--muted); }
      .perm-advanced-content { padding: 0 14px 14px; }
      .perm-advanced-content .perm-callout { margin-top: 0; }
      @supports (interpolate-size: allow-keywords) {
        .perm-advanced::details-content {
          interpolate-size: allow-keywords;
          block-size: 0;
          opacity: 0;
          overflow: clip;
          transition: block-size 200ms cubic-bezier(0.23, 1, 0.32, 1), opacity 150ms ease-out,
            content-visibility 200ms allow-discrete;
        }
        .perm-advanced[open]::details-content { block-size: auto; opacity: 1; }
      }
      .tunnel-status { margin-bottom: 16px; }
      #tunnel-lnp-warning { margin: 0 0 8px; }
      @media (max-width: 820px) {
        .perm-actions { max-width: 125px; }
      }
      @media (prefers-reduced-motion: reduce) {
        .progress > span, .quota-bar > span, .nav button, .toggle-row input,
        .toggle-row input::before, .perm-advanced summary .icon,
        .perm-advanced::details-content { transition: none; }
      }
      [hidden] { display: none !important; }
    </style>
  </head>
  <body>
    <aside class="sidebar">
      <div class="sidebar-brand"><strong>BayClaw</strong><span>桌面端设置</span></div>
      <nav class="nav" role="tablist" aria-label="桌面端设置" aria-orientation="vertical">
        <button id="tab-account" data-section="account" role="tab" aria-controls="panel-account" aria-selected="false" tabindex="-1" type="button">
          ${icon("account")}账户与托管
        </button>
        <button id="tab-star" data-section="star" role="tab" aria-controls="panel-star" aria-selected="false" tabindex="-1" type="button">
          ${icon("star")}星舵与记忆
        </button>
        <button id="tab-permissions" data-section="permissions" role="tab" aria-controls="panel-permissions" aria-selected="false" tabindex="-1" type="button">
          ${icon("shield")}系统权限<span id="nav-permissions-dot" class="nav-dot" aria-hidden="true" hidden></span>
        </button>
        <button id="tab-network" data-section="network" role="tab" aria-controls="panel-network" aria-selected="true" type="button">
          ${icon("globe")}服务器与网络<span id="nav-network-dot" class="nav-dot" aria-hidden="true" hidden></span>
        </button>
      </nav>
      <p class="sidebar-footer">配置仅保存在当前用户的本机目录</p>
    </aside>
    <main class="workspace">
      <div class="drag-strip" aria-hidden="true"></div>
      <div class="workspace-scroll">
        <form id="setup-form" class="workspace-inner" novalidate>
          <section id="panel-account" data-panel="account" role="tabpanel" aria-labelledby="tab-account" tabindex="0" hidden>
            <header class="panel-heading">
              <div>
                <h1>账户与托管</h1>
                <p class="lead">在团队空间登录一次，CLI 与星舵自动跟随；托管能力可随时按项切为个人密钥。</p>
              </div>
            </header>
            <section id="unified-account" class="account" aria-labelledby="unified-title">
              <h2 id="unified-title" class="account-title">统一登录 · Unified Account</h2>
              <dl>
                <div class="account-row">
                  <dt>账户 · Account</dt>
                  <dd id="unified-name" class="pill">未登录</dd>
                </div>
                <div class="account-row">
                  <dt>星舵握手 · Star</dt>
                  <dd id="unified-star" class="pill" aria-live="polite">未同步</dd>
                </div>
                <div class="account-row">
                  <dt>CLI · Profile</dt>
                  <dd id="unified-cli" class="pill">未关联</dd>
                </div>
              </dl>
              <div class="account-actions">
                <button id="unified-sync" class="secondary" type="button">
                  立即同步 · Sync now
                </button>
                <button id="unified-sign-in" class="secondary" type="button">
                  前往登录 · Sign in
                </button>
                <button id="unified-unlink" class="secondary" type="button">
                  解除本机关联 · Unlink
                </button>
              </div>
            </section>

            <section id="managed-capabilities" class="managed" aria-labelledby="managed-title">
              <div class="managed-head">
                <h2 id="managed-title" class="account-title">星舵托管能力与个人密钥</h2>
                <span id="managed-status" class="managed-badge pill" data-tone="idle">未登录</span>
              </div>

              <div id="managed-quota" class="quota-list">
                <div class="quota-item">
                  <div class="quota-meta">
                    <span>今日 Token 用量</span>
                    <span id="managed-token-usage">-- / --</span>
                  </div>
                  <div class="quota-bar"><span id="managed-token-bar"></span></div>
                </div>
                <div class="quota-item">
                  <div class="quota-meta">
                    <span>今日联网搜索用量</span>
                    <span id="managed-search-usage">-- / --</span>
                  </div>
                  <div class="quota-bar"><span id="managed-search-bar"></span></div>
                </div>
                <div class="quota-item">
                  <div class="quota-meta">
                    <span>今日生图用量</span>
                    <span id="managed-image-usage">-- / --</span>
                  </div>
                  <div class="quota-bar"><span id="managed-image-bar"></span></div>
                </div>
              </div>

              <p id="managed-embedding-notice" class="managed-warn" hidden></p>

              <div class="managed-grid">
                <div class="managed-option">
                  <label for="cap-llm" class="label-text">大模型推理（LLM）</label>
                  <select id="cap-llm" name="capLlm" aria-describedby="cap-llm-hint">
                    <option value="managed">团队托管（默认，免配密钥）</option>
                    <option value="byok">个人密钥（BYOK）</option>
                  </select>
                  <span id="cap-llm-hint" class="managed-hint" hidden></span>
                </div>
                <div class="managed-option">
                  <label for="cap-embedding" class="label-text">记忆向量（Embedding）</label>
                  <select id="cap-embedding" name="capEmbedding" aria-describedby="cap-embedding-hint">
                    <option value="managed">团队托管（默认，免配密钥）</option>
                    <option value="byok">个人密钥（BYOK）</option>
                  </select>
                  <span id="cap-embedding-hint" class="managed-hint" hidden></span>
                </div>
                <div class="managed-option">
                  <label for="cap-web-search" class="label-text">联网搜索（Web Search）</label>
                  <select id="cap-web-search" name="capWebSearch" aria-describedby="cap-web-search-hint">
                    <option value="managed">团队托管（默认，免配密钥）</option>
                    <option value="byok">个人密钥（BYOK）</option>
                  </select>
                  <span id="cap-web-search-hint" class="managed-hint" hidden></span>
                </div>
                <div class="managed-option">
                  <label for="cap-image-gen" class="label-text">生图服务（Image Generation）</label>
                  <select id="cap-image-gen" name="capImageGen" aria-describedby="cap-image-gen-hint">
                    <option value="managed">团队托管（默认，免配密钥）</option>
                    <option value="byok">个人密钥（BYOK）</option>
                  </select>
                  <span id="cap-image-gen-hint" class="managed-hint" hidden></span>
                </div>
              </div>

              <div class="managed-actions">
                <button id="managed-refresh" class="secondary" type="button">刷新配置</button>
              </div>

              <p class="managed-privacy">
                托管模式下请求经团队受管网关转发，服务端仅统计用量、不留存对话与搜索正文，可随时按项切换为个人密钥。
              </p>
            </section>
          </section>
          <section id="panel-star" data-panel="star" role="tabpanel" aria-labelledby="tab-star" tabindex="0" hidden>
            <header class="panel-heading">
              <div>
                <h1>星舵与记忆</h1>
                <p class="lead">管理星舵个人助理运行模式、运行时更新、共享记忆与本机 Agent 编排。</p>
              </div>
            </header>
            <section class="section-card" aria-labelledby="star-title">
              <h2 id="star-title" class="section-title">星舵个人助理（Star / HelixHelm）</h2>
              <p class="section-note">
                Adds a personal-assistant view beside the team space.
                <span lang="zh-Hans">启用后可在星舵与团队空间之间切换。</span>
              </p>

              <div class="checkbox toggle-row">
                <input id="star-enabled" name="starEnabled" type="checkbox" />
                <label for="star-enabled">
                  <span class="label-text">
                    Enable Star personal assistant · 启用星舵个人助理
                  </span>
                </label>
              </div>

              <div class="checkbox toggle-row">
                <input id="star-floating-enabled" name="starFloatingEnabled" type="checkbox" checked />
                <label for="star-floating-enabled">
                  <span class="label-text">Show Star floating orb by default · 默认显示星舵浮窗</span>
                </label>
              </div>

              <p id="star-detected" class="detected pill" data-found="false">
                未检测到本机星舵实例
              </p>

              <div id="star-runtime" class="runtime" hidden>
                <div class="runtime-head">
                  <span class="runtime-title">星舵运行时安装/更新 · Star runtime</span>
                  <span id="star-runtime-state" class="runtime-state">检查中…</span>
                </div>
                <p id="star-runtime-note" class="section-note runtime-note"></p>
                <div class="runtime-actions">
                  <button id="star-install" class="secondary" type="button">
                    下载并安装
                  </button>
                  <button id="star-rollback" class="secondary" type="button" hidden>
                    回滚上一版本
                  </button>
                </div>
                <div id="star-progress" class="progress" hidden>
                  <span id="star-progress-bar"></span>
                </div>
              </div>

              <label for="star-mode">
                <span class="label-text">Mode · 运行模式</span>
                <select id="star-mode" name="starMode">
                  <option value="local">本机托管 · Local（推荐）</option>
                  <option value="attached">附着本机已有星舵 · Attached</option>
                  <option value="remote">连接远端专属星舵 · Remote</option>
                </select>
              </label>

              <label id="star-remote-field" for="star-remote-url" hidden>
                <span class="label-text">Remote Star URL · 远端星舵地址</span>
                <input
                  id="star-remote-url"
                  name="starRemoteUrl"
                  type="url"
                  inputmode="url"
                  autocomplete="off"
                  spellcheck="false"
                  placeholder="https://star.example.com"
                />
              </label>

              <label for="star-landing">
                <span class="label-text">Default Landing · 启动默认首屏</span>
                <select id="star-landing" name="starLanding">
                  <option value="star">星舵 Star [默认]</option>
                  <option value="bayclaw">团队空间 Team Space</option>
                  <option value="last">上次停留 Last view</option>
                </select>
              </label>
            </section>
            <section id="star-memory-panel" class="managed" aria-labelledby="star-memory-title">
              <div class="managed-head">
                <h2 id="star-memory-title" class="account-title">星舵共享记忆（Star Memory）</h2>
                <span id="star-memory-health" class="managed-badge" data-tone="idle" role="status">未就绪</span>
              </div>
              <p id="star-memory-summary" class="managed-privacy"></p>
              <p id="star-memory-detail" class="managed-privacy"></p>
              <div class="managed-actions">
                <button id="star-memory-probe" class="secondary" type="button" disabled>重新自检</button>
                <button id="star-memory-rebuild" class="secondary" type="button" disabled>重建索引</button>
              </div>
              <p id="star-memory-action-error" class="managed-warn" role="alert" hidden></p>
              <ul id="star-memory-agents" aria-label="本机智能体"></ul>
            </section>
            <section class="section-card" aria-labelledby="herdr-title">
              <h2 id="herdr-title" class="section-title">Herdr 本机 Agent 编排</h2>

              <div class="checkbox toggle-row">
                <input id="herdr-enabled" name="herdrEnabled" type="checkbox" />
                <label for="herdr-enabled">
                  <span class="label-text">
                    Enable Herdr (hc) local agent orchestration · 启用本机 Agent 编排监控
                  </span>
                </label>
              </div>
            </section>
          </section>
          <section id="panel-permissions" data-panel="permissions" role="tabpanel" aria-labelledby="tab-permissions" tabindex="0" hidden>
            <header class="panel-heading">
              <div>
                <h1><span id="perm-heading">系统权限</span></h1>
                <p class="lead">BayClaw 与星舵运行本机能力所需的系统隐私与访问权限</p>
              </div>
              <button id="perm-refresh" type="button" class="secondary compact">刷新</button>
            </header>
            <section id="perm-envelope-banner" class="perm-envelope" aria-labelledby="perm-envelope-title">
              ${icon("shield")}
              <div>
                <h2 id="perm-envelope-title">本机工具使用 BayClaw 的系统权限</h2>
                <p id="perm-envelope-copy">系统按 BayClaw 的权限处理本机操作。可在此逐项检查或测试。</p>
              </div>
            </section>
            <p id="perm-load-status" class="perm-callout" role="status">正在读取权限状态...</p>
            <p id="perm-feedback" class="perm-callout" role="status" hidden></p>
            <ul id="perm-core-list" class="perm-list" aria-label="基本权限"></ul>
            <details id="perm-advanced-details" class="perm-advanced" hidden>
              <summary>
                ${icon("chevron")}
                <span><strong>进阶自动化权限</strong><small>屏幕录制、辅助功能 · 仅本机 Agent 操控桌面时需要</small></span>
              </summary>
              <div class="perm-advanced-content">
                <p id="perm-herdr-hint" class="perm-callout" hidden></p>
                <ul id="perm-advanced-list" class="perm-list" aria-label="进阶自动化权限"></ul>
              </div>
            </details>
            <p id="perm-adhoc-hint" class="perm-callout" data-tone="warn" hidden>
              此版本使用临时签名，更新后 macOS 可能会要求重新授权。若权限已勾选但仍无法使用，请在系统设置中点“−”移除 BayClaw，再重新添加并勾选。
            </p>
          </section>
          <section id="panel-network" data-panel="network" role="tabpanel" aria-labelledby="tab-network" tabindex="0">
            <header class="panel-heading">
              <div>
                <h1>服务器与网络</h1>
                <p class="lead">配置 BayClaw 服务端地址、内网共享盘与无感内外网切换。</p>
              </div>
            </header>
            <section class="section-card" aria-labelledby="server-title">
              <h2 id="server-title" class="section-title">服务器连接</h2>
              <label for="server-url">
                <span class="label-text">Server URL · 服务器地址</span>
                <span class="label-hint">
                  Use https:// for a remote server. http:// is accepted only for localhost.
                </span>
                <input
                  id="server-url"
                  name="serverUrl"
                  type="url"
                  inputmode="url"
                  autocomplete="off"
                  spellcheck="false"
                  placeholder="https://bayclaw.example.com"
                  required
                />
              </label>

              <div class="checkbox">
                <input id="allow-self-signed" name="allowSelfSignedCert" type="checkbox" />
                <label for="allow-self-signed">
                  <span class="label-text">Trust a self-signed HTTPS certificate</span>
                  <span>
                    Only for this server's host. 仅信任此主机的自签名证书。
                  </span>
                </label>
              </div>

              <label for="collab-host">
                <span class="label-text">NAS host override · NAS 主机（可选）</span>
                <span class="label-hint">
                  Optional. Normally discovered from the server automatically.
                </span>
                <input
                  id="collab-host"
                  name="collabSpaceHostOverride"
                  type="text"
                  autocomplete="off"
                  spellcheck="false"
                  placeholder="nas.example.internal"
                />
              </label>
            </section>
            <section class="section-card" aria-labelledby="tunnel-title">
              <h2 id="tunnel-title" class="section-title">无感内外网切换（App 内加密隧道）</h2>
              <p class="section-note">
                办公网内自动直连服务端，离开办公网后自动经应用内加密隧道连接，不修改系统代理或全局路由。
              </p>

              <section id="tunnel-status-panel" class="account tunnel-status" aria-labelledby="tunnel-status-title">
                <div class="managed-head">
                  <h3 id="tunnel-status-title" class="account-title">当前网络通道状态</h3>
                  <span id="tunnel-status-badge" class="managed-badge" data-tone="idle">未启用</span>
                </div>
                <dl class="account-grid">
                  <div class="account-row">
                    <dt>连接模式</dt>
                    <dd id="tunnel-mode-value">未启用</dd>
                  </div>
                  <div class="account-row">
                    <dt>入网状态</dt>
                    <dd id="tunnel-enrolled-value">未入网</dd>
                  </div>
                  <div class="account-row">
                    <dt>网络延迟</dt>
                    <dd id="tunnel-rtt-value">--</dd>
                  </div>
                </dl>
                <div id="tunnel-lnp-notice" class="managed-warn" hidden>
                  <p id="tunnel-lnp-warning" hidden></p>
                  <button id="tunnel-open-permissions" class="secondary compact" type="button">前往系统权限处理</button>
                </div>
                <p id="tunnel-error-note" class="managed-warn" hidden></p>
                <div class="account-actions">
                  <button id="tunnel-probe" class="secondary" type="button">
                    重新探测网络
                  </button>
                </div>
              </section>

              <div class="checkbox">
                <input id="tunnel-enabled" name="tunnelEnabled" type="checkbox" />
                <label for="tunnel-enabled">
                  <span class="label-text">启用 App 内无感内外网切换</span>
                  <span>仅代理统一访问域名，其他网站与本地工具均保持直连。</span>
                </label>
              </div>

              <label for="tunnel-canonical-host">
                <span class="label-text">统一访问域名（Canonical Host）</span>
                <span class="label-hint">
                  填写用于内网直连与隧道转发的规范主机名（不含协议与端口）。
                </span>
                <input
                  id="tunnel-canonical-host"
                  name="tunnelCanonicalHost"
                  type="text"
                  autocomplete="off"
                  spellcheck="false"
                  placeholder="bayclaw.example.com"
                />
              </label>

              <label for="tunnel-lan-addr">
                <span class="label-text">办公内网直连地址（LAN Addr）</span>
                <span class="label-hint">
                  填写办公局域网内服务端的 host:port，在办公网内优先直连。
                </span>
                <input
                  id="tunnel-lan-addr"
                  name="tunnelLanAddr"
                  type="text"
                  autocomplete="off"
                  spellcheck="false"
                  placeholder="10.0.0.10:13000"
                />
              </label>

              <label for="tunnel-bootstrap-url">
                <span class="label-text">外网首登引导地址（Bootstrap Auth URL，可选）</span>
                <span class="label-hint">
                  首次在非办公网登录时用于签发设备入网凭据的 HTTPS 入口地址。
                </span>
                <input
                  id="tunnel-bootstrap-url"
                  name="tunnelBootstrapAuthUrl"
                  type="url"
                  inputmode="url"
                  autocomplete="off"
                  spellcheck="false"
                  placeholder="https://auth.example.com"
                />
              </label>
            </section>
          </section>
        </form>
      </div>
      <div class="workspace-footer">
        <div class="workspace-inner">
          <p id="error" class="error" role="alert" hidden></p>
          <div id="save-bar" class="save-bar">
            <span id="dirty-indicator">修改服务器、星舵或网络配置后请点击保存</span>
            <button id="submit" type="submit" form="setup-form" disabled>保存并连接</button>
          </div>
        </div>
      </div>
    </main>
    <template id="perm-icons">
      <span data-icon="local_network">${icon("globe")}</span>
      <span data-icon="microphone">${icon("microphone")}</span>
      <span data-icon="full_disk_access">${icon("disk")}</span>
      <span data-icon="automation">${icon("automation")}</span>
      <span data-icon="notifications">${icon("notifications")}</span>
      <span data-icon="screen_recording">${icon("screen")}</span>
      <span data-icon="accessibility">${icon("account")}</span>
    </template>

    <script>
      (function () {
        var form = document.getElementById("setup-form");
        var urlInput = document.getElementById("server-url");
        var certInput = document.getElementById("allow-self-signed");
        var hostInput = document.getElementById("collab-host");
        var starEnabledInput = document.getElementById("star-enabled");
        var starFloatingEnabledInput = document.getElementById("star-floating-enabled");
        var starModeInput = document.getElementById("star-mode");
        var starRemoteField = document.getElementById("star-remote-field");
        var starRemoteInput = document.getElementById("star-remote-url");
        var starLandingInput = document.getElementById("star-landing");
        var herdrEnabledInput = document.getElementById("herdr-enabled");
        var tunnelEnabledInput = document.getElementById("tunnel-enabled");
        var tunnelCanonicalHostInput = document.getElementById("tunnel-canonical-host");
        var tunnelLanAddrInput = document.getElementById("tunnel-lan-addr");
        var tunnelBootstrapUrlInput = document.getElementById("tunnel-bootstrap-url");
        var tunnelStatusBadge = document.getElementById("tunnel-status-badge");
        var tunnelModeValue = document.getElementById("tunnel-mode-value");
        var tunnelEnrolledValue = document.getElementById("tunnel-enrolled-value");
        var tunnelRttValue = document.getElementById("tunnel-rtt-value");
        var tunnelLnpWarning = document.getElementById("tunnel-lnp-warning");
        var tunnelErrorNote = document.getElementById("tunnel-error-note");
        var tunnelProbeButton = document.getElementById("tunnel-probe");
        var tunnelBusy = false;
        var starDetected = document.getElementById("star-detected");
        var errorBox = document.getElementById("error");
        var submit = document.getElementById("submit");
        var runtimeBox = document.getElementById("star-runtime");
        var runtimeState = document.getElementById("star-runtime-state");
        var runtimeNote = document.getElementById("star-runtime-note");
        var starInstallButton = document.getElementById("star-install");
        var starRollbackButton = document.getElementById("star-rollback");
        var starProgress = document.getElementById("star-progress");
        var starProgressBar = document.getElementById("star-progress-bar");
        var runtimeBusy = false;

        var unifiedName = document.getElementById("unified-name");
        var unifiedStar = document.getElementById("unified-star");
        var unifiedCli = document.getElementById("unified-cli");
        var unifiedSync = document.getElementById("unified-sync");
        var unifiedSignIn = document.getElementById("unified-sign-in");
        var unifiedUnlink = document.getElementById("unified-unlink");
        var unifiedBusy = false;

        var managedStatus = document.getElementById("managed-status");
        var managedTokenUsage = document.getElementById("managed-token-usage");
        var managedTokenBar = document.getElementById("managed-token-bar");
        var managedSearchUsage = document.getElementById("managed-search-usage");
        var managedSearchBar = document.getElementById("managed-search-bar");
        var managedImageUsage = document.getElementById("managed-image-usage");
        var managedImageBar = document.getElementById("managed-image-bar");
        var managedEmbeddingNotice = document.getElementById("managed-embedding-notice");
        var capLlm = document.getElementById("cap-llm");
        var capEmbedding = document.getElementById("cap-embedding");
        var capWebSearch = document.getElementById("cap-web-search");
        var capImageGen = document.getElementById("cap-image-gen");
        var capLlmHint = document.getElementById("cap-llm-hint");
        var capEmbeddingHint = document.getElementById("cap-embedding-hint");
        var capWebSearchHint = document.getElementById("cap-web-search-hint");
        var capImageGenHint = document.getElementById("cap-image-gen-hint");
        var managedRefresh = document.getElementById("managed-refresh");
        var managedBusy = false;

        var api = window.shellSetupAPI;
        var tabs = Array.from(document.querySelectorAll("[data-section]"));
        var panels = Array.from(document.querySelectorAll("[data-panel]"));
        var workspaceScroll = document.querySelector(".workspace-scroll");
        var saveBar = document.getElementById("save-bar");
        var dirtyIndicator = document.getElementById("dirty-indicator");
        var configInputs = [urlInput, certInput, hostInput, starEnabledInput, starFloatingEnabledInput,
          starModeInput, starRemoteInput, starLandingInput, herdrEnabledInput, tunnelEnabledInput,
          tunnelCanonicalHostInput, tunnelLanAddrInput, tunnelBootstrapUrlInput];
        var savedConfigKey = null;
        var saveBusy = false;
        var activeSection = "network";
        var sectionSelected = false;

        var permPanel = document.getElementById("panel-permissions");
        var permHeading = document.getElementById("perm-heading");
        var permEnvelopeTitle = document.getElementById("perm-envelope-title");
        var permEnvelopeCopy = document.getElementById("perm-envelope-copy");
        var permRefresh = document.getElementById("perm-refresh");
        var permLoadStatus = document.getElementById("perm-load-status");
        var permFeedback = document.getElementById("perm-feedback");
        var permCoreList = document.getElementById("perm-core-list");
        var permAdvancedDetails = document.getElementById("perm-advanced-details");
        var permAdvancedList = document.getElementById("perm-advanced-list");
        var permHerdrHint = document.getElementById("perm-herdr-hint");
        var permAdhocHint = document.getElementById("perm-adhoc-hint");
        var permIcons = Array.from(document.getElementById("perm-icons").content.children);
        var permissionsDot = document.getElementById("nav-permissions-dot");
        var networkDot = document.getElementById("nav-network-dot");
        var tunnelLnpNotice = document.getElementById("tunnel-lnp-notice");
        var tunnelOpenPermissions = document.getElementById("tunnel-open-permissions");
        var permissionRowsKey = "";
        var permissionReadId = 0;
        var permissionReading = false;
        var permissionActionPending = false;
        var refreshAfterPermissionAction = false;
        var lastNetworkPermissionState;

        function selectSection(section, focusTab) {
          var selected = tabs.find(function (tab) { return tab.dataset.section === section; });
          if (!selected) return;
          sectionSelected = true;
          if (activeSection !== section) {
            var oldPanel = panels.find(function (panel) { return !panel.hidden; });
            var focused = document.activeElement;
            focusTab = focusTab || tabs.includes(focused) || oldPanel.contains(focused);
            activeSection = section;
            tabs.forEach(function (tab) {
              tab.setAttribute("aria-selected", String(tab === selected));
              tab.tabIndex = tab === selected ? 0 : -1;
            });
            panels.forEach(function (panel) { panel.hidden = panel.dataset.panel !== section; });
            workspaceScroll.scrollTop = 0;
            updateSaveBar();
            if (section === "permissions") void loadSystemPermissions(true);
          }
          if (focusTab) selected.focus();
        }

        tabs.forEach(function (tab, index) {
          tab.addEventListener("click", function () { selectSection(tab.dataset.section, true); });
          tab.addEventListener("keydown", function (event) {
            var direction = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
            if (!direction) return;
            event.preventDefault();
            var next = tabs[(index + direction + tabs.length) % tabs.length];
            selectSection(next.dataset.section, true);
          });
        });
        tunnelOpenPermissions.addEventListener("click", function () { selectSection("permissions", true); });

        function renderPermissionsPlatform(platform) {
          if (!platform) return;
          document.documentElement.dataset.platform = platform;
          if (platform === "darwin") {
            if (permHeading) permHeading.textContent = "macOS 权限";
            permEnvelopeTitle.textContent = "星舵与本机工具继承 BayClaw 的 macOS 隐私信封";
            permEnvelopeCopy.textContent = "当星舵读取微信文件、语音转写、挂载共享盘或调度本机 Agent 时，系统会以 BayClaw 名义校验权限。BayClaw 启动时不会主动弹窗，可随时在此逐项检查。";
          } else if (platform === "win32") {
            if (permHeading) permHeading.textContent = "系统权限";
            permEnvelopeTitle.textContent = "Windows 管理 BayClaw 的麦克风与通知权限";
            permEnvelopeCopy.textContent = "可在此检查语音输入和桌面通知。如果受到限制，请查看 Windows 设置。";
          } else {
            if (permHeading) permHeading.textContent = "系统权限";
          }
        }

        function updatePermissionControls() {
          permRefresh.setAttribute("aria-disabled", String(permissionReading || permissionActionPending));
          permCoreList.setAttribute("aria-busy", String(permissionActionPending));
          permAdvancedList.setAttribute("aria-busy", String(permissionActionPending));
          permPanel.querySelectorAll("[data-permission-method]").forEach(function (button) {
            button.setAttribute("aria-disabled", String(permissionActionPending));
          });
        }

        function renderPermissionRow(item) {
          var row = document.createElement("li");
          row.className = "perm-row";
          var icon = permIcons.find(function (entry) { return entry.dataset.icon === item.id; });
          if (icon) row.append(icon.firstElementChild.cloneNode(true));

          var copy = document.createElement("div");
          copy.className = "perm-copy";
          var heading = document.createElement("h3");
          heading.className = "perm-title";
          heading.textContent = item.title;
          var status = document.createElement("span");
          status.className = "perm-pill pill";
          status.dataset.tone = item.tone;
          status.textContent = item.statusLabel;
          heading.append(status);
          var description = document.createElement("p");
          description.textContent = item.description;
          copy.append(heading, description);
          if (item.detail) {
            var detail = document.createElement("p");
            detail.textContent = item.detail;
            copy.append(detail);
          }
          if (item.needsRestartHint) {
            var restart = document.createElement("span");
            restart.className = "perm-pill perm-restart pill";
            restart.textContent = "授权后需重启 BayClaw";
            copy.append(restart);
          }
          row.append(copy);

          var actions = document.createElement("div");
          actions.className = "perm-actions";
          function addAction(method, label) {
            var button = document.createElement("button");
            button.type = "button";
            button.className = "secondary compact";
            button.textContent = label;
            button.setAttribute("aria-label", label + " · " + item.title);
            button.dataset.permissionId = item.id;
            button.dataset.permissionMethod = method;
            button.addEventListener("click", function () { void runPermissionAction(method, item.id); });
            actions.append(button);
          }
          if (item.canRequest) addAction("requestPermission", item.requestLabel || "请求");
          if (item.canTest) addAction("testPermission", item.testLabel || "测试");
          if (item.canOpenSettings) addAction("openPermissionSettings", (item.openSettingsLabel || "打开设置") + " ↗");
          if (actions.childElementCount) row.append(actions);
          return row;
        }

        function renderSystemPermissions(snapshot) {
          renderPermissionsPlatform(snapshot.platform);
          permLoadStatus.hidden = true;
          permissionsDot.hidden = snapshot.attentionCount === 0;
          var tab = document.getElementById("tab-permissions");
          if (permissionsDot.hidden) tab.removeAttribute("aria-label");
          else tab.setAttribute("aria-label", "系统权限（" + snapshot.attentionCount + " 项需处理）");
          permHerdrHint.textContent = snapshot.herdrHostHint || "";
          permHerdrHint.hidden = !snapshot.herdrHostHint;
          permAdhocHint.hidden = snapshot.isAdHocSigned !== true;

          var rowsKey = JSON.stringify(snapshot.items);
          if (rowsKey === permissionRowsKey) return;
          permissionRowsKey = rowsKey;
          var focused = document.activeElement;
          var coreRows = [];
          var advancedRows = [];
          snapshot.items.forEach(function (item) {
            var rows = item.tier === "advanced" ? advancedRows : coreRows;
            rows.push(renderPermissionRow(item));
          });
          permCoreList.replaceChildren(...coreRows);
          permAdvancedList.replaceChildren(...advancedRows);
          permAdvancedDetails.hidden = advancedRows.length === 0;
          if (activeSection === "permissions" && focused && focused.dataset.permissionMethod) {
            var replacement = Array.from(permPanel.querySelectorAll("[data-permission-method]")).find(function (button) {
              return button.dataset.permissionId === focused.dataset.permissionId &&
                button.dataset.permissionMethod === focused.dataset.permissionMethod;
            });
            (replacement || permRefresh).focus({ preventScroll: true });
          }
        }

        function showPermissionFeedback(message, tone) {
          permFeedback.textContent = message || "";
          permFeedback.dataset.tone = tone || "idle";
          permFeedback.hidden = !message;
        }

        async function loadSystemPermissions(quiet) {
          if (!api) return;
          if (permissionActionPending) {
            refreshAfterPermissionAction = true;
            return;
          }
          var readId = ++permissionReadId;
          permissionReading = true;
          updatePermissionControls();
          try {
            var snapshot = await api.getSystemPermissions();
            if (readId !== permissionReadId) return;
            renderSystemPermissions(snapshot);
            if (!quiet) showPermissionFeedback("", "idle");
          } catch {
            if (readId !== permissionReadId) return;
            if (!permissionRowsKey || !quiet) {
              permLoadStatus.textContent = "无法读取权限状态，请重试。";
              permLoadStatus.hidden = false;
            }
          } finally {
            if (readId === permissionReadId) {
              permissionReading = false;
              updatePermissionControls();
            }
          }
        }

        async function runPermissionAction(method, id) {
          if (permissionActionPending) return;
          ++permissionReadId;
          permissionReading = false;
          permissionActionPending = true;
          showPermissionFeedback("正在处理权限操作...", "idle");
          updatePermissionControls();
          try {
            var result = await api[method](id);
            renderSystemPermissions(result.snapshot);
            showPermissionFeedback(result.message || (result.ok ? "" : "无法完成权限操作，请重试。"),
              result.tone || (result.ok ? "ok" : "danger"));
          } catch {
            showPermissionFeedback("无法完成权限操作，请重试。", "danger");
          } finally {
            permissionActionPending = false;
            updatePermissionControls();
            if (refreshAfterPermissionAction) {
              refreshAfterPermissionAction = false;
              void loadSystemPermissions(true);
            }
          }
        }

        if (api) {
          renderPermissionsPlatform(api.platform);
          api.onSelectSection(function (section) { selectSection(section); });
          api.onWindowFocused(function () { void loadSystemPermissions(true); });
          permRefresh.addEventListener("click", function () {
            if (!permissionReading && !permissionActionPending) void loadSystemPermissions(false);
          });
        }

        function setAccountStatus(element, text, tone) {
          if (!element) return;
          element.textContent = text;
          element.setAttribute("data-tone", tone || "idle");
        }

        var starHandshakeHints = ${JSON.stringify(STAR_HANDSHAKE_HINTS)};
        var unifiedStatus = "signed_out";
        var unifiedRevision = 0;

        function updateUnifiedControls() {
          var signedIn = unifiedStatus === "signed_in";
          if (unifiedSync) unifiedSync.disabled = unifiedBusy || unifiedStatus === "syncing";
          if (unifiedSignIn) unifiedSignIn.hidden = signedIn;
          if (unifiedUnlink) unifiedUnlink.disabled = unifiedBusy || !signedIn;
        }

        function renderUnifiedAuth(snapshot) {
          var info = snapshot && typeof snapshot === "object" ? snapshot : {};
          ++unifiedRevision;
          unifiedStatus = info.status;
          var signedIn = info.status === "signed_in";
          var syncing = info.status === "syncing";
          var user = info.user && typeof info.user === "object" ? info.user : null;
          var name = user && user.name ? String(user.name) : "";
          var email = user && user.email ? String(user.email) : "";

          if (signedIn) {
            setAccountStatus(
              unifiedName,
              name && email ? name + " · " + email : (name || email || "已登录"),
              "ok"
            );
          } else if (syncing) {
            setAccountStatus(unifiedName, "正在同步…", "idle");
          } else if (info.status === "unlinked") {
            setAccountStatus(unifiedName, "已解除本机关联", "warn");
          } else if (info.status === "error") {
            setAccountStatus(unifiedName, info.error ? String(info.error) : "同步失败", "warn");
          } else {
            setAccountStatus(unifiedName, "未登录", "idle");
          }

          if (!signedIn) {
            setAccountStatus(unifiedStar, "未同步", "idle");
            setAccountStatus(unifiedCli, "未关联", "idle");
          } else {
            if (info.starHandshake === "ok") {
              setAccountStatus(unifiedStar, "已同步 · Synced", "ok");
            } else if (info.starHandshake === "fallback") {
              var hint = starHandshakeHints[info.starHandshakeReason];
              setAccountStatus(unifiedStar, typeof hint === "string" ? hint : starHandshakeHints.unknown, "warn");
            } else if (info.starHandshake === "pending") {
              setAccountStatus(unifiedStar, "同步中...", "idle");
            } else {
              setAccountStatus(unifiedStar, info.starHandshake === "skipped" ? "无需同步" : "未同步", "idle");
            }
            var workspace =
              typeof info.activeWorkspaceId === "string" && info.activeWorkspaceId
                ? info.activeWorkspaceId
                : "无工作区";
            var profile =
              typeof info.profileName === "string" && info.profileName
                ? info.profileName
                : "默认";
            setAccountStatus(
              unifiedCli,
              info.profileLinked
                ? profile + " · " + workspace + (info.globalSeeded ? " · 全局已写入" : "")
                : "未关联",
              info.profileLinked ? "ok" : "warn"
            );
          }

          updateUnifiedControls();
        }

        async function loadUnifiedAuth() {
          if (
            !window.shellSetupAPI ||
            typeof window.shellSetupAPI.getUnifiedAuthStatus !== "function"
          ) {
            return;
          }
          try {
            var revision = unifiedRevision;
            var snapshot = await window.shellSetupAPI.getUnifiedAuthStatus();
            if (revision === unifiedRevision) renderUnifiedAuth(snapshot);
          } catch (error) {
            showError(String(error));
          }
        }

        async function runUnifiedAction(name) {
          if (!window.shellSetupAPI || unifiedBusy) return;
          if (typeof window.shellSetupAPI[name] !== "function") return;
          showError("");
          unifiedBusy = true;
          updateUnifiedControls();
          try {
            var result = await window.shellSetupAPI[name]();
            if (result && typeof result === "object") renderUnifiedAuth(result);
            else await loadUnifiedAuth();
          } catch (error) {
            showError(String(error));
            await loadUnifiedAuth();
          } finally {
            unifiedBusy = false;
            updateUnifiedControls();
          }
        }

        if (unifiedSync) {
          unifiedSync.addEventListener("click", function () {
            void runUnifiedAction("syncUnifiedAuth");
          });
        }
        if (unifiedSignIn) {
          unifiedSignIn.addEventListener("click", function () {
            void runUnifiedAction("openTeamLogin");
          });
        }
        if (unifiedUnlink) {
          unifiedUnlink.addEventListener("click", function () {
            if (
              !window.confirm(
                "解除本机关联后，CLI 与星舵将不再共享当前登录。确定继续？\\nUnlink this machine?"
              )
            ) {
              return;
            }
            void runUnifiedAction("unlinkUnifiedAuth");
          });
        }
        if (
          window.shellSetupAPI &&
          typeof window.shellSetupAPI.onUnifiedAuthChanged === "function"
        ) {
          window.shellSetupAPI.onUnifiedAuthChanged(renderUnifiedAuth);
        }

        function formatQuotaNumber(value) {
          if (typeof value !== "number" || !isFinite(value)) return "--";
          return Math.max(0, Math.floor(value)).toLocaleString();
        }

        function setQuotaProgress(textEl, barEl, used, limit) {
          if (!textEl || !barEl) return;
          if (typeof used !== "number" || typeof limit !== "number") {
            textEl.textContent = "-- / --";
            barEl.style.width = "0%";
            return;
          }
          var limitLabel = limit > 0 ? formatQuotaNumber(limit) : "不限";
          textEl.textContent = formatQuotaNumber(used) + " / " + limitLabel;
          var pct = limit > 0 ? Math.max(0, Math.min(100, Math.round((used / limit) * 100))) : 0;
          barEl.style.width = pct + "%";
        }

        function renderCapability(select, hint, mode, status, capability, route) {
          var byok = mode === "byok";
          if (select) select.value = byok ? "byok" : "managed";
          if (!hint) return;
          var available = status === "ready" && capability && capability.enabled === true;
          var warn = !byok && (status === "disabled" || (status === "ready" && !available));
          var text = "";
          if (byok) {
            text = "使用星舵内配置的个人密钥";
          } else if (warn) {
            text = "服务端未启用（可切换为个人密钥）";
          } else if (available) {
            text = "已就绪" + (route ? " · " + route : "") +
              (capability.fallbackConfigured ? " · 含降级兜底" : "");
          }
          hint.textContent = text;
          hint.hidden = !text;
          hint.setAttribute("data-tone", warn ? "warn" : "idle");
        }

        function setManagedBusy(busy) {
          managedBusy = busy;
          [managedRefresh, capLlm, capEmbedding, capWebSearch, capImageGen].forEach(function (control) {
            if (control) control.disabled = busy;
          });
        }

        function renderManagedCapabilities(snapshot) {
          var info = snapshot && typeof snapshot === "object" ? snapshot : {};
          var status = info.status || "signed_out";
          if (managedStatus) {
            if (status === "ready") {
              managedStatus.textContent = "已连接";
              managedStatus.setAttribute("data-tone", "ok");
            } else if (status === "disabled") {
              managedStatus.textContent = "服务端未启用";
              managedStatus.setAttribute("data-tone", "idle");
            } else if (status === "offline") {
              managedStatus.textContent = "离线";
              managedStatus.setAttribute("data-tone", "warn");
            } else if (status === "error") {
              managedStatus.textContent = info.error ? "异常：" + String(info.error) : "异常";
              managedStatus.setAttribute("data-tone", "danger");
            } else {
              managedStatus.textContent = "未登录";
              managedStatus.setAttribute("data-tone", "warn");
            }
          }

          var server = info.server || {};
          var quota = server.quota || {};
          var imageGen = server.imageGen || {};
          setQuotaProgress(
            managedTokenUsage,
            managedTokenBar,
            quota.usedTokensToday,
            quota.dailyTokenLimit
          );
          setQuotaProgress(
            managedSearchUsage,
            managedSearchBar,
            quota.usedSearchesToday,
            quota.dailySearchLimit
          );
          setQuotaProgress(
            managedImageUsage,
            managedImageBar,
            quota.usedImagesToday ?? (imageGen.enabled ? imageGen.usedToday : null),
            quota.dailyImageLimit ?? (imageGen.enabled ? imageGen.dailyLimit : null)
          );

          var modes = info.modes && typeof info.modes === "object" ? info.modes : {};
          var llm = server.llm || {};
          var embedding = server.embedding || {};
          var webSearch = server.webSearch || {};
          renderCapability(capLlm, capLlmHint, modes.llm, status, llm, llm.defaultModel);
          renderCapability(capEmbedding, capEmbeddingHint, modes.embedding, status, embedding, embedding.model);
          renderCapability(capWebSearch, capWebSearchHint, modes.webSearch, status, webSearch, webSearch.upstream);
          renderCapability(capImageGen, capImageGenHint, modes.imageGen, status, imageGen, imageGen.defaultModel);

          if (managedEmbeddingNotice) {
            var notice =
              typeof info.embeddingReindexNotice === "string" && info.embeddingReindexNotice.trim()
                ? info.embeddingReindexNotice.trim()
                : "";
            managedEmbeddingNotice.textContent = notice;
            managedEmbeddingNotice.hidden = !notice;
          }
        }

        async function loadManagedCapabilities() {
          if (
            !window.shellSetupAPI ||
            typeof window.shellSetupAPI.getManagedCapabilities !== "function"
          ) {
            return;
          }
          try {
            renderManagedCapabilities(await window.shellSetupAPI.getManagedCapabilities());
          } catch (error) {
            showError(String(error));
          }
        }

        async function updateManagedCapability(patch) {
          if (
            !window.shellSetupAPI ||
            typeof window.shellSetupAPI.setManagedCapabilities !== "function" ||
            managedBusy
          ) {
            return;
          }
          showError("");
          setManagedBusy(true);
          try {
            var snapshot = await window.shellSetupAPI.setManagedCapabilities(patch);
            renderManagedCapabilities(snapshot);
          } catch (error) {
            showError(String(error));
            await loadManagedCapabilities();
          } finally {
            setManagedBusy(false);
          }
        }

        async function refreshManagedCapabilities() {
          if (
            !window.shellSetupAPI ||
            typeof window.shellSetupAPI.refreshManagedCapabilities !== "function" ||
            managedBusy
          ) {
            return;
          }
          showError("");
          setManagedBusy(true);
          try {
            var snapshot = await window.shellSetupAPI.refreshManagedCapabilities();
            renderManagedCapabilities(snapshot);
          } catch (error) {
            showError(String(error));
            await loadManagedCapabilities();
          } finally {
            setManagedBusy(false);
          }
        }

        if (capLlm) {
          capLlm.addEventListener("change", function () {
            void updateManagedCapability({ llm: capLlm.value });
          });
        }
        if (capEmbedding) {
          capEmbedding.addEventListener("change", function () {
            void updateManagedCapability({ embedding: capEmbedding.value });
          });
        }
        if (capWebSearch) {
          capWebSearch.addEventListener("change", function () {
            void updateManagedCapability({ webSearch: capWebSearch.value });
          });
        }
        if (capImageGen) {
          capImageGen.addEventListener("change", function () {
            void updateManagedCapability({ imageGen: capImageGen.value });
          });
        }
        if (managedRefresh) {
          managedRefresh.addEventListener("click", function () {
            void refreshManagedCapabilities();
          });
        }
        if (
          window.shellSetupAPI &&
          typeof window.shellSetupAPI.onManagedCapabilitiesChanged === "function"
        ) {
          window.shellSetupAPI.onManagedCapabilitiesChanged(renderManagedCapabilities);
        }

        var memoryApi = window.shellSetupAPI;
        var memoryPanel = document.getElementById("star-memory-panel");
        var memoryHealth = document.getElementById("star-memory-health");
        var memorySummary = document.getElementById("star-memory-summary");
        var memoryDetail = document.getElementById("star-memory-detail");
        var memoryAgents = document.getElementById("star-memory-agents");
        var memoryProbe = document.getElementById("star-memory-probe");
        var memoryRebuild = document.getElementById("star-memory-rebuild");
        var memoryError = document.getElementById("star-memory-action-error");
        var memorySnapshot = null;
        var memoryBusy = false;
        var memoryRowsKey = "";
        var memoryHealthLabels = {
          healthy: ["健康", "ok"], repaired: ["已自动修复", "ok"],
          degraded: ["异常", "warn"], error: ["异常", "danger"],
          checking: ["检测中", "idle"], unavailable: ["未就绪", "idle"]
        };
        var memoryStarLabels = {
          configured: "已自动开启", skipped_existing_memory: "检测到已有记忆配置（未修改）",
          not_configured: "未配置", unavailable: "未配置", error: "配置异常"
        };
        var memoryAgentLabels = {
          installed: "已接入", partial: "部分接入", not_installed: "未接入",
          skipped_existing_memory: "已有记忆配置（未改动）",
          skipped_symlink: "符号链接（已跳过）", error: "配置异常"
        };

        function updateMemoryButtons() {
          memoryPanel.setAttribute("aria-busy", String(memoryBusy));
          memoryProbe.disabled = memoryBusy || !memorySnapshot;
          memoryRebuild.disabled = memoryBusy || !memorySnapshot || !memorySnapshot.cliBinary;
          memoryAgents.querySelectorAll("button").forEach(function (button) {
            button.disabled = memoryBusy || (button.dataset.install === "true" && !memorySnapshot.cliBinary);
          });
        }

        function renderStarMemory(snapshot) {
          if (!snapshot) return;
          memorySnapshot = snapshot;
          var badge = memoryHealthLabels[snapshot.healthStatus] || memoryHealthLabels.unavailable;
          memoryHealth.textContent = badge[0];
          memoryHealth.dataset.tone = badge[1];
          var checked = snapshot.lastCheckedAt ? new Date(snapshot.lastCheckedAt).toLocaleString("zh-CN") : "尚未检测";
          memorySummary.textContent = "星舵状态：" + (memoryStarLabels[snapshot.star.state] || "未配置") +
            " · 分身 " + snapshot.profileCount + " 个 · 记忆 " + snapshot.conceptCount +
            " 条 · 最近检测：" + checked;
          var starNeedsAttention = snapshot.star.state === "error" ||
            (snapshot.star.enabled && snapshot.star.state === "unavailable");
          memoryDetail.textContent = [snapshot.healthMessage,
            starNeedsAttention ? snapshot.star.detail : ""].filter(Boolean).join(" · ");
          var rowsKey = JSON.stringify(snapshot.agents);
          if (rowsKey !== memoryRowsKey) {
            memoryRowsKey = rowsKey;
            memoryAgents.replaceChildren();
            snapshot.agents.forEach(function (agent) {
              var row = document.createElement("li");
              var info = document.createElement("div");
              var name = document.createElement("strong");
              name.textContent = agent.label;
              var status = document.createElement("span");
              status.className = "managed-badge";
              status.dataset.tone = agent.state === "installed" ? "ok" : agent.state === "error" ? "danger" : "idle";
              status.textContent = memoryAgentLabels[agent.state] || "未接入";
              info.append(name, " · ", status);
              var detail = document.createElement("p");
              detail.className = "managed-privacy";
              var note = agent.state === "skipped_existing_memory"
                ? (Array.isArray(agent.existingMemoryMcpNames) && agent.existingMemoryMcpNames.length
                  ? "保留已有 MCP：" + agent.existingMemoryMcpNames.join("、")
                  : "")
                : (agent.state === "skipped_symlink" ? "" : agent.detail);
              detail.textContent = [note, agent.needsAgentRestart ? "请重启智能体以应用配置。" : ""].filter(Boolean).join(" ");
              if (detail.textContent) info.append(detail);
              row.append(info);
              var install = agent.state === "not_installed" || agent.state === "partial";
              if (install || agent.state === "installed") {
                var button = document.createElement("button");
                button.type = "button";
                button.className = "secondary";
                button.textContent = install ? "接入" : "撤回";
                button.setAttribute("aria-label", button.textContent + " " + agent.label);
                button.dataset.install = String(install);
                button.addEventListener("click", function () {
                  void runMemoryAction(install ? "installStarMemoryAgents" : "uninstallStarMemoryAgents", [agent.id]);
                });
                row.append(button);
              }
              memoryAgents.append(row);
            });
          }
          updateMemoryButtons();
        }

        async function runMemoryAction(method, agentIds) {
          if (!memoryApi || memoryBusy) return;
          memoryBusy = true;
          memoryError.hidden = true;
          if (method === "probeStarMemory" || method === "rebuildStarMemoryIndex") {
            memoryHealth.textContent = memoryHealthLabels.checking[0];
            memoryHealth.dataset.tone = memoryHealthLabels.checking[1];
          }
          updateMemoryButtons();
          try {
            var result = agentIds ? await memoryApi[method](agentIds) : await memoryApi[method]();
            renderStarMemory(result);
            if (method === "uninstallStarMemoryAgents" && result.agents.some(function (agent) {
              return agentIds.includes(agent.id) && agent.state === "not_installed";
            })) {
              memoryDetail.textContent = "已撤回接入，请重启智能体以应用配置。";
            }
          } catch {
            renderStarMemory(memorySnapshot);
            memoryError.textContent = "操作失败，请重试。";
            memoryError.hidden = false;
          } finally {
            memoryBusy = false;
            updateMemoryButtons();
          }
        }

        if (memoryApi) {
          memoryProbe.addEventListener("click", function () { void runMemoryAction("probeStarMemory"); });
          memoryRebuild.addEventListener("click", function () { void runMemoryAction("rebuildStarMemoryIndex"); });
          memoryApi.onStarMemoryChanged(renderStarMemory);
          void memoryApi.getStarMemoryStatus().then(function (snapshot) {
            if (memorySnapshot) return;
            if (snapshot) renderStarMemory(snapshot);
            else memoryDetail.textContent = "保存设置后可查看共享记忆状态。";
          }).catch(function () {
            memoryError.textContent = "无法读取共享记忆状态。";
            memoryError.hidden = false;
          });
        }

        function renderNetworkStatus(snapshot) {
          var info = snapshot && typeof snapshot === "object" ? snapshot : {};
          var state = typeof info.state === "string" ? info.state : "disabled";
          var relay =
            typeof info.relay === "string" && info.relay.trim()
              ? info.relay.trim()
              : "";
          var modeLabel = "未启用";
          var badgeTone = "idle";
          if (state === "lan") {
            modeLabel = "内网直连";
            badgeTone = "ok";
          } else if (state === "tsnet_p2p") {
            modeLabel = "P2P 隧道直连";
            badgeTone = "ok";
          } else if (state === "tsnet_derp") {
            modeLabel = relay ? "加密中继隧道（" + relay + "）" : "加密中继隧道";
            badgeTone = "warn";
          } else if (state === "starting") {
            modeLabel = "正在检测网络连接…";
            badgeTone = "idle";
          } else if (state === "offline") {
            modeLabel = "当前离线";
            badgeTone = "warn";
          } else if (state === "error") {
            modeLabel = "异常";
            badgeTone = "danger";
          }

          if (tunnelStatusBadge) {
            tunnelStatusBadge.textContent = modeLabel;
            tunnelStatusBadge.setAttribute("data-tone", badgeTone);
          }
          if (tunnelModeValue) {
            tunnelModeValue.textContent = modeLabel;
          }
          if (tunnelEnrolledValue) {
            if (info.enrolled === true && info.tunnelReady === true) {
              tunnelEnrolledValue.textContent = "已入网（隧道就绪）";
            } else if (info.enrolled === true) {
              tunnelEnrolledValue.textContent = "已入网（隧道准备中）";
            } else {
              tunnelEnrolledValue.textContent = "未入网";
            }
          }
          if (tunnelRttValue) {
            var rtt =
              typeof info.rttMs === "number" && isFinite(info.rttMs)
                ? Math.round(info.rttMs) + " ms"
                : "--";
            tunnelRttValue.textContent = rtt;
          }
          var blocked = info.lanBlockedByOSPermission === true;
          tunnelLnpWarning.textContent = blocked
            ? "本地网络权限未开启，请在系统设置 → 隐私与安全性 → 本地网络中允许 BayClaw。"
            : "";
          tunnelLnpWarning.hidden = !blocked;
          tunnelLnpNotice.hidden = !blocked;
          networkDot.hidden = !blocked;
          var networkTab = document.getElementById("tab-network");
          if (blocked) networkTab.setAttribute("aria-label", "服务器与网络（本地网络权限受限）");
          else networkTab.removeAttribute("aria-label");
          var permissionState = blocked ? "blocked" : state === "lan" ? "lan" : "manual";
          if (lastNetworkPermissionState !== undefined && permissionState !== lastNetworkPermissionState) {
            void loadSystemPermissions(true);
          }
          lastNetworkPermissionState = permissionState;
          if (tunnelErrorNote) {
            var errText =
              typeof info.error === "string" && info.error.trim()
                ? info.error.trim()
                : "";
            tunnelErrorNote.textContent = errText;
            tunnelErrorNote.hidden = !errText;
          }
          if (tunnelProbeButton) {
            tunnelProbeButton.disabled = tunnelBusy || state === "disabled";
          }
        }

        async function loadNetworkStatus() {
          if (
            !window.shellSetupAPI ||
            typeof window.shellSetupAPI.getNetworkStatus !== "function"
          ) {
            return;
          }
          try {
            renderNetworkStatus(await window.shellSetupAPI.getNetworkStatus());
          } catch (error) {
            showError(String(error));
          }
        }

        async function probeNetworkNow() {
          if (
            !window.shellSetupAPI ||
            typeof window.shellSetupAPI.probeNetwork !== "function" ||
            tunnelBusy
          ) {
            return;
          }
          tunnelBusy = true;
          if (tunnelProbeButton) tunnelProbeButton.disabled = true;
          try {
            renderNetworkStatus(await window.shellSetupAPI.probeNetwork());
          } catch (error) {
            showError(String(error));
          } finally {
            tunnelBusy = false;
            await loadNetworkStatus();
          }
        }

        if (tunnelProbeButton) {
          tunnelProbeButton.addEventListener("click", function () {
            void probeNetworkNow();
          });
        }
        if (
          window.shellSetupAPI &&
          typeof window.shellSetupAPI.onNetworkStatusChanged === "function"
        ) {
          window.shellSetupAPI.onNetworkStatusChanged(renderNetworkStatus);
        }

        function showError(message) {
          errorBox.textContent = message || "";
          errorBox.hidden = !message;
        }

        function readConfig() {
          return {
            serverUrl: urlInput.value,
            allowSelfSignedCert: certInput.checked,
            collabSpaceHostOverride: hostInput.value,
            star: {
              enabled: starEnabledInput.checked,
              mode: starModeInput.value,
              defaultLanding: starLandingInput.value,
              floatingEnabled: starFloatingEnabledInput.checked,
              remoteUrl: starRemoteInput.value
            },
            herdr: {
              enabled: herdrEnabledInput.checked,
              autoDiscoverAgents: true
            },
            tunnel: {
              enabled: tunnelEnabledInput.checked,
              canonicalHost: tunnelCanonicalHostInput.value,
              lanAddr: tunnelLanAddrInput.value,
              bootstrapAuthUrl: tunnelBootstrapUrlInput.value
            }
          };
        }

        function updateSaveBar() {
          var dirty = savedConfigKey !== null && JSON.stringify(readConfig()) !== savedConfigKey;
          saveBar.hidden = !dirty && activeSection !== "star" && activeSection !== "network";
          dirtyIndicator.dataset.dirty = String(dirty);
          dirtyIndicator.textContent = dirty ? "有未保存的配置更改" : "修改服务器、星舵或网络配置后请点击保存";
          submit.disabled = savedConfigKey === null || saveBusy;
          submit.textContent = saveBusy ? "正在连接..." : "保存并连接";
        }

        configInputs.forEach(function (input) { input.disabled = true; });
        form.addEventListener("input", updateSaveBar);
        form.addEventListener("change", updateSaveBar);

        function syncRemoteField() {
          starRemoteField.hidden = starModeInput.value !== "remote";
        }

        starModeInput.addEventListener("change", syncRemoteField);

        function syncRuntimeVisibility() {
          runtimeBox.hidden = starEnabledInput.checked !== true;
          if (!runtimeBox.hidden) checkStarRuntime();
        }

        starEnabledInput.addEventListener("change", syncRuntimeVisibility);

        function setRuntimeState(text, tone) {
          runtimeState.textContent = text;
          runtimeState.setAttribute("data-tone", tone || "idle");
        }

        function setRuntimeBusy(busy) {
          runtimeBusy = busy;
          starInstallButton.disabled = busy;
          starRollbackButton.disabled = busy;
        }

        function renderStarCheck(summary) {
          if (!summary || summary.ok !== true) {
            setRuntimeState("不可用", "danger");
            runtimeNote.textContent =
              (summary && summary.error) || "无法获取星舵运行时更新源。";
            starInstallButton.hidden = true;
            starRollbackButton.hidden = true;
            return;
          }
          if (summary.status === "up-to-date") {
            setRuntimeState("已是最新", "ok");
            runtimeNote.textContent =
              "当前版本 v" + summary.currentVersion + "，无需更新。";
            starInstallButton.hidden = true;
            starRollbackButton.hidden = summary.canRollback !== true;
            return;
          }
          if (summary.status === "unsupported-platform") {
            setRuntimeState("不支持本机", "danger");
            runtimeNote.textContent =
              "服务器没有适用于 " + summary.targetKey + " 的星舵运行时。";
            starInstallButton.hidden = true;
            starRollbackButton.hidden = true;
            return;
          }
          if (summary.status === "incompatible-shell") {
            setRuntimeState("需要更新外壳", "danger");
            runtimeNote.textContent =
              "星舵 v" + summary.latestVersion + " 需要 BayClaw v" +
              summary.minShellVersion + " 或更新版本。";
            starInstallButton.hidden = true;
            starRollbackButton.hidden = true;
            return;
          }
          var isUpdate = summary.status === "update-available";
          setRuntimeState(isUpdate ? "有可用更新" : "可安装", isUpdate ? "ok" : "idle");
          runtimeNote.textContent = isUpdate
            ? "当前 v" + (summary.currentVersion || "未安装") +
              "，可更新到 v" + summary.version + "。"
            : "尚未安装星舵运行时，可下载 v" + summary.version + "。";
          starInstallButton.hidden = false;
          starInstallButton.textContent = isUpdate
            ? "更新到 v" + summary.version
            : "下载并安装 v" + summary.version;
          starRollbackButton.hidden = summary.canRollback !== true;
        }

        async function checkStarRuntime() {
          if (
            !window.shellSetupAPI ||
            typeof window.shellSetupAPI.checkStarRuntime !== "function"
          ) {
            return;
          }
          if (runtimeBusy) return;
          setRuntimeState("检查中…", "idle");
          runtimeNote.textContent = "";
          starProgress.hidden = true;
          try {
            renderStarCheck(await window.shellSetupAPI.checkStarRuntime());
          } catch (error) {
            renderStarCheck({ ok: false, error: String(error) });
          }
        }

        function renderStarProgress(progress) {
          if (!progress || typeof progress !== "object") return;
          var active =
            progress.stage === "checking" ||
            progress.stage === "downloading" ||
            progress.stage === "verifying" ||
            progress.stage === "extracting" ||
            progress.stage === "switching";
          if (progress.stage === "error") {
            starProgress.hidden = true;
            setRuntimeState("安装失败", "danger");
            runtimeNote.textContent = progress.message || "安装失败。";
            return;
          }
          if (progress.stage === "ready") {
            starProgress.hidden = true;
            setRuntimeState("安装完成", "ok");
            runtimeNote.textContent = progress.message || "星舵运行时已就绪。";
            return;
          }
          if (!active) return;
          starProgress.hidden = false;
          var percent =
            typeof progress.percent === "number"
              ? Math.max(0, Math.min(100, progress.percent))
              : null;
          starProgressBar.style.width = percent === null ? "35%" : percent + "%";
          setRuntimeState("正在安装…", "idle");
          runtimeNote.textContent =
            (progress.message || "正在安装星舵运行时…") +
            (percent === null ? "" : " (" + percent + "%)");
        }

        async function runStarInstall() {
          if (!window.shellSetupAPI || runtimeBusy) return;
          showError("");
          setRuntimeBusy(true);
          setRuntimeState("正在安装…", "idle");
          try {
            var result = await window.shellSetupAPI.installStarRuntime();
            if (!result || !result.ok) {
              setRuntimeState("安装失败", "danger");
              runtimeNote.textContent =
                (result && result.error) || "星舵运行时安装失败。";
            } else {
              await checkStarRuntime();
              await detectStar();
            }
          } catch (error) {
            setRuntimeState("安装失败", "danger");
            runtimeNote.textContent = String(error);
          } finally {
            setRuntimeBusy(false);
          }
        }

        async function runStarRollback() {
          if (!window.shellSetupAPI || runtimeBusy) return;
          showError("");
          setRuntimeBusy(true);
          try {
            var result = await window.shellSetupAPI.rollbackStarRuntime();
            if (!result || !result.ok) {
              setRuntimeState("回滚失败", "danger");
              runtimeNote.textContent =
                (result && result.error) || "无法回滚星舵运行时。";
            } else {
              await checkStarRuntime();
            }
          } catch (error) {
            setRuntimeState("回滚失败", "danger");
            runtimeNote.textContent = String(error);
          } finally {
            setRuntimeBusy(false);
          }
        }

        if (starInstallButton) {
          starInstallButton.addEventListener("click", function () {
            void runStarInstall();
          });
        }
        if (starRollbackButton) {
          starRollbackButton.addEventListener("click", function () {
            void runStarRollback();
          });
        }
        if (
          window.shellSetupAPI &&
          typeof window.shellSetupAPI.onStarInstallProgress === "function"
        ) {
          window.shellSetupAPI.onStarInstallProgress(renderStarProgress);
        }

        function renderDetected(info) {
          var running = info && info.running === true;
          var port = info && typeof info.workbenchPort === "number" ? info.workbenchPort : null;
          var version = info && info.version ? " · v" + info.version : "";
          starDetected.setAttribute("data-found", running ? "true" : "false");
          starDetected.textContent = running && port
            ? "已检测到本机星舵运行中 (http://127.0.0.1:" + port + ")" + version
            : info && info.found
              ? "已检测到本机星舵安装，但当前未运行" + version
              : "未检测到本机星舵实例";
        }

        async function detectStar() {
          if (!window.shellSetupAPI || typeof window.shellSetupAPI.detectStar !== "function") {
            return;
          }
          try {
            renderDetected(await window.shellSetupAPI.detectStar());
          } catch (error) {
            starDetected.setAttribute("data-found", "false");
            starDetected.textContent = "无法检测本机星舵实例";
          }
        }

        async function loadConfig() {
          if (!window.shellSetupAPI) {
            showError("The setup bridge is unavailable. Reinstall BayClaw.");
            return;
          }
          try {
            var config = await window.shellSetupAPI.getConfig();
            if (config) {
              urlInput.value = config.serverUrl || "";
              certInput.checked = config.allowSelfSignedCert === true;
              hostInput.value = config.collabSpaceHostOverride || "";
              var star = config.star;
              if (star) {
                starEnabledInput.checked = star.enabled === true;
                starModeInput.value = star.mode || "local";
                starRemoteInput.value = star.remoteUrl || "";
                starLandingInput.value = star.defaultLanding || "star";
                starFloatingEnabledInput.checked = star.floatingEnabled !== false;
              }
              var herdr = config.herdr;
              if (herdr) herdrEnabledInput.checked = herdr.enabled !== false;
              var tunnel = config.tunnel;
              if (tunnel) {
                if (tunnelEnabledInput) tunnelEnabledInput.checked = tunnel.enabled === true;
                if (tunnelCanonicalHostInput) {
                  tunnelCanonicalHostInput.value = tunnel.canonicalHost || "";
                }
                if (tunnelLanAddrInput) tunnelLanAddrInput.value = tunnel.lanAddr || "";
                if (tunnelBootstrapUrlInput) {
                  tunnelBootstrapUrlInput.value = tunnel.bootstrapAuthUrl || "";
                }
              }
            }
            if (!sectionSelected && config) selectSection("account");
            syncRemoteField();
            syncRuntimeVisibility();
          } catch (error) {
            showError(String(error));
          } finally {
            savedConfigKey = JSON.stringify(readConfig());
            configInputs.forEach(function (input) { input.disabled = false; });
            updateSaveBar();
          }
          await detectStar();
        }

        form.addEventListener("submit", async function (event) {
          event.preventDefault();
          if (savedConfigKey === null || saveBusy || saveBar.hidden) return;
          var payload = readConfig();
          showError("");
          saveBusy = true;
          updateSaveBar();
          try {
            var result = await window.shellSetupAPI.saveConfig(payload);
            if (result && result.ok) {
              savedConfigKey = JSON.stringify(payload);
              void loadSystemPermissions(true);
            } else {
              showError((result && result.error) || "无法保存配置。");
            }
          } catch (error) {
            showError(String(error));
          } finally {
            saveBusy = false;
            updateSaveBar();
          }
        });

        loadConfig();
        loadUnifiedAuth();
        loadManagedCapabilities();
        loadNetworkStatus();
        void loadSystemPermissions(true);
      })();
    </script>
  </body>
</html>
`;
}

/** Writes the settings page to a private file and returns its absolute path. */
export async function writeSetupPageFile(directory: string): Promise<string> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const filePath = join(directory, FILE_NAME);
  await writeFile(filePath, renderSetupPageHtml(), { encoding: "utf8", mode: 0o600 });
  return filePath;
}
