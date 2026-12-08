import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const FILE_NAME = "bayclaw-shell-setup.html";
const SETUP_DARK_TOKENS = `
        --scheme: dark;
        --bg: #0e1015;
        --panel: #161922;
        --panel-2: #1d202b;
        --border: #323746;
        --text: #f4f6fb;
        --muted: #a3aabd;
        --accent: #60a5fa;
        --on-accent: #0b1626;
        --danger: #fda4af;
        --warn: #f5b971;
        --ok: #6ee7b7;
        --shadow: 0 18px 50px rgba(0, 0, 0, 0.32);
      `;

/**
 * A self-contained settings screen. It never loads remote assets: the CSP
 * allows inline styles and the inline script only, so the page works offline
 * and the setup preload is the only bridge attached to it.
 */
export function renderSetupPageHtml(): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta
      http-equiv="Content-Security-Policy"
      content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'"
    />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>BayClaw — Server Settings</title>
    <style>
      :root, :root[data-theme="light"] {
        --scheme: light;
        --bg: #f5f6f8;
        --panel: #ffffff;
        --panel-2: #f5f6f8;
        --border: #dfe2ea;
        --text: #0b0c10;
        --muted: #5a6070;
        --accent: #1d6bf3;
        --on-accent: #ffffff;
        --danger: #be123c;
        --warn: #92400e;
        --ok: #047857;
        --shadow: 0 12px 40px rgba(15, 23, 42, 0.08);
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
        min-height: 100vh;
        display: flex;
        align-items: flex-start;
        justify-content: center;
        padding: 24px 28px;
        overflow-y: auto;
        background: var(--bg);
        color: var(--text);
        font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      }
      main {
        width: 100%;
        max-width: 520px;
        margin: auto 0;
        padding: 24px 26px;
        border: 1px solid var(--border);
        border-radius: 14px;
        background: var(--panel);
        box-shadow: var(--shadow);
      }
      h1 { margin: 0 0 4px; font-size: 20px; font-weight: 600; }
      h2 { margin: 0 0 12px; font-size: 14px; font-weight: 600; }
      p.lead { margin: 0 0 24px; color: var(--muted); }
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
      select { appearance: none; }
      input:focus, select:focus { outline: 2px solid var(--accent); outline-offset: 1px; }
      .checkbox { display: flex; gap: 10px; align-items: flex-start; margin-bottom: 18px; }
      .checkbox input { margin-top: 3px; accent-color: var(--accent); }
      .checkbox span { color: var(--muted); }
      .divider {
        height: 1px;
        margin: 22px 0 18px;
        background: var(--border);
      }
      .section-title { margin: 0 0 4px; font-size: 14px; font-weight: 600; }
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
      button:disabled { opacity: 0.6; cursor: default; }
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
      .account-note { margin: 0 0 12px; color: var(--muted); font-size: 12px; }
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
      @media (prefers-reduced-motion: reduce) {
        .progress > span, .quota-bar > span { transition: none; }
      }
      .managed-grid {
        display: grid;
        gap: 10px;
        margin-bottom: 12px;
      }
      .managed-grid label { margin-bottom: 0; }
      .managed-grid .label-text { font-size: 12px; margin-bottom: 4px; }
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
      .footer { margin: 18px 0 0; color: var(--muted); font-size: 12px; }
      [hidden] { display: none !important; }
    </style>
  </head>
  <body>
    <main>
      <h1>BayClaw</h1>
      <p class="lead">
        Point the desktop shell at your BayClaw server.
        <span lang="zh-Hans">请填写 BayClaw 服务器地址。</span>
      </p>

      <section id="unified-account" class="account" aria-labelledby="unified-title">
        <h2 id="unified-title" class="account-title">统一登录 · Unified Account</h2>
        <p class="account-note">
          在团队空间登录一次，CLI 与星舵自动跟随。
          <span lang="en">Sign in once in Team Space; the CLI and Star follow.</span>
        </p>
        <dl>
          <div class="account-row">
            <dt>账户 · Account</dt>
            <dd id="unified-name">未登录</dd>
          </div>
          <div class="account-row">
            <dt>星舵握手 · Star</dt>
            <dd id="unified-star">未同步</dd>
          </div>
          <div class="account-row">
            <dt>CLI · Profile</dt>
            <dd id="unified-cli">未关联</dd>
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
          <span id="managed-status" class="managed-badge" data-tone="idle">未登录</span>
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
        </div>

        <p id="managed-embedding-notice" class="managed-warn" hidden></p>

        <div class="managed-grid">
          <label for="cap-llm">
            <span class="label-text">大模型推理（LLM）</span>
            <select id="cap-llm" name="capLlm">
              <option value="managed">团队托管（默认，免配密钥）</option>
              <option value="byok">个人密钥（BYOK）</option>
            </select>
          </label>
          <label for="cap-embedding">
            <span class="label-text">记忆向量（Embedding）</span>
            <select id="cap-embedding" name="capEmbedding">
              <option value="managed">团队托管（默认，免配密钥）</option>
              <option value="byok">个人密钥（BYOK）</option>
            </select>
          </label>
          <label for="cap-web-search">
            <span class="label-text">联网搜索（Web Search）</span>
            <select id="cap-web-search" name="capWebSearch">
              <option value="managed">团队托管（默认，免配密钥）</option>
              <option value="byok">个人密钥（BYOK）</option>
            </select>
          </label>
        </div>

        <div class="managed-actions">
          <button id="managed-refresh" class="secondary" type="button">刷新配置</button>
        </div>

        <p class="managed-privacy">
          托管模式下请求经团队受管网关转发，服务端仅统计用量、不留存对话与搜索正文，可随时按项切换为个人密钥。
        </p>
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

      <form id="setup-form" novalidate>
        <p id="error" class="error" hidden></p>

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

        <div class="divider"></div>

        <h2 class="section-title">星舵个人助理（Star / HelixHelm）</h2>
        <p class="section-note">
          Adds a personal-assistant view beside the team space.
          <span lang="zh-Hans">启用后可在星舵与团队空间之间切换。</span>
        </p>

        <div class="checkbox">
          <input id="star-enabled" name="starEnabled" type="checkbox" />
          <label for="star-enabled">
            <span class="label-text">
              Enable Star personal assistant · 启用星舵个人助理
            </span>
          </label>
        </div>

        <p id="star-detected" class="detected" data-found="false">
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
            <option value="attached">附着本机已有星舵 · Attached</option>
            <option value="local">本机托管 · Local</option>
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

        <div class="divider"></div>

        <h2 class="section-title">Herdr 本机 Agent 编排</h2>

        <div class="checkbox">
          <input id="herdr-enabled" name="herdrEnabled" type="checkbox" />
          <label for="herdr-enabled">
            <span class="label-text">
              Enable Herdr (hc) local agent orchestration · 启用本机 Agent 编排监控
            </span>
          </label>
        </div>

        <div class="divider"></div>

        <h2 class="section-title">无感内外网切换（App 内加密隧道）</h2>
        <p class="section-note">
          办公网内自动直连服务端，离开办公网后自动经应用内加密隧道连接，不修改系统代理或全局路由。
        </p>

        <section id="tunnel-status-panel" class="account" aria-labelledby="tunnel-status-title">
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
          <p id="tunnel-lnp-warning" class="managed-warn" hidden></p>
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

        <button id="submit" type="submit">Save &amp; Connect</button>
      </form>

      <p class="footer">
        Settings are stored locally for your user account.
      </p>
    </main>

    <script>
      (function () {
        var form = document.getElementById("setup-form");
        var urlInput = document.getElementById("server-url");
        var certInput = document.getElementById("allow-self-signed");
        var hostInput = document.getElementById("collab-host");
        var starEnabledInput = document.getElementById("star-enabled");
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
        var managedEmbeddingNotice = document.getElementById("managed-embedding-notice");
        var capLlm = document.getElementById("cap-llm");
        var capEmbedding = document.getElementById("cap-embedding");
        var capWebSearch = document.getElementById("cap-web-search");
        var managedRefresh = document.getElementById("managed-refresh");
        var managedBusy = false;

        function setAccountStatus(element, text, tone) {
          if (!element) return;
          element.textContent = text;
          element.setAttribute("data-tone", tone || "idle");
        }

        function renderUnifiedAuth(snapshot) {
          var info = snapshot && typeof snapshot === "object" ? snapshot : {};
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
            setAccountStatus(
              unifiedStar,
              info.starHandshake === "ok"
                ? "已同步 · Synced"
                : info.starHandshake === "pending"
                  ? "同步中…"
                  : info.starHandshake === "fallback"
                    ? "需登录 · Fallback"
                    : "未同步",
              info.starHandshake === "ok" ? "ok" : "warn"
            );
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

          if (unifiedSync) unifiedSync.disabled = unifiedBusy || syncing;
          if (unifiedSignIn) unifiedSignIn.hidden = signedIn;
          if (unifiedUnlink) unifiedUnlink.disabled = unifiedBusy || !signedIn;
        }

        async function loadUnifiedAuth() {
          if (
            !window.shellSetupAPI ||
            typeof window.shellSetupAPI.getUnifiedAuthStatus !== "function"
          ) {
            return;
          }
          try {
            renderUnifiedAuth(await window.shellSetupAPI.getUnifiedAuthStatus());
          } catch (error) {
            showError(String(error));
          }
        }

        async function runUnifiedAction(name) {
          if (!window.shellSetupAPI || unifiedBusy) return;
          if (typeof window.shellSetupAPI[name] !== "function") return;
          showError("");
          unifiedBusy = true;
          renderUnifiedAuth({ status: "syncing" });
          try {
            var result = await window.shellSetupAPI[name]();
            if (result && typeof result === "object") renderUnifiedAuth(result);
            else await loadUnifiedAuth();
          } catch (error) {
            showError(String(error));
            await loadUnifiedAuth();
          } finally {
            unifiedBusy = false;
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

          var quota =
            info.server && info.server.quota && typeof info.server.quota === "object"
              ? info.server.quota
              : null;
          setQuotaProgress(
            managedTokenUsage,
            managedTokenBar,
            quota ? quota.usedTokensToday : null,
            quota ? quota.dailyTokenLimit : null
          );
          setQuotaProgress(
            managedSearchUsage,
            managedSearchBar,
            quota ? quota.usedSearchesToday : null,
            quota ? quota.dailySearchLimit : null
          );

          var modes = info.modes && typeof info.modes === "object" ? info.modes : {};
          if (capLlm && (modes.llm === "managed" || modes.llm === "byok")) {
            capLlm.value = modes.llm;
          }
          if (capEmbedding && (modes.embedding === "managed" || modes.embedding === "byok")) {
            capEmbedding.value = modes.embedding;
          }
          if (capWebSearch && (modes.webSearch === "managed" || modes.webSearch === "byok")) {
            capWebSearch.value = modes.webSearch;
          }

          if (managedEmbeddingNotice) {
            var notice =
              typeof info.embeddingReindexNotice === "string" && info.embeddingReindexNotice.trim()
                ? info.embeddingReindexNotice.trim()
                : "";
            managedEmbeddingNotice.textContent = notice;
            managedEmbeddingNotice.hidden = !notice;
          }

          if (managedRefresh) managedRefresh.disabled = managedBusy;
          if (capLlm) capLlm.disabled = managedBusy;
          if (capEmbedding) capEmbedding.disabled = managedBusy;
          if (capWebSearch) capWebSearch.disabled = managedBusy;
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
          managedBusy = true;
          if (managedRefresh) managedRefresh.disabled = true;
          try {
            var snapshot = await window.shellSetupAPI.setManagedCapabilities(patch);
            renderManagedCapabilities(snapshot);
          } catch (error) {
            showError(String(error));
            await loadManagedCapabilities();
          } finally {
            managedBusy = false;
            if (managedRefresh) managedRefresh.disabled = false;
            if (capLlm) capLlm.disabled = false;
            if (capEmbedding) capEmbedding.disabled = false;
            if (capWebSearch) capWebSearch.disabled = false;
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
          managedBusy = true;
          if (managedRefresh) managedRefresh.disabled = true;
          try {
            var snapshot = await window.shellSetupAPI.refreshManagedCapabilities();
            renderManagedCapabilities(snapshot);
          } catch (error) {
            showError(String(error));
            await loadManagedCapabilities();
          } finally {
            managedBusy = false;
            if (managedRefresh) managedRefresh.disabled = false;
            if (capLlm) capLlm.disabled = false;
            if (capEmbedding) capEmbedding.disabled = false;
            if (capWebSearch) capWebSearch.disabled = false;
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
          if (tunnelLnpWarning) {
            if (info.lanBlockedByOSPermission === true) {
              tunnelLnpWarning.textContent =
                "本地网络权限未开启，请在系统设置 → 隐私与安全性 → 本地网络中允许 BayClaw。";
              tunnelLnpWarning.hidden = false;
            } else {
              tunnelLnpWarning.textContent = "";
              tunnelLnpWarning.hidden = true;
            }
          }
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

        function setBusy(busy) {
          submit.disabled = busy;
          submit.textContent = busy ? "Connecting…" : "Save & Connect";
        }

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
                starModeInput.value = star.mode || "attached";
                starRemoteInput.value = star.remoteUrl || "";
                starLandingInput.value = star.defaultLanding || "star";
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
            syncRemoteField();
            syncRuntimeVisibility();
            await detectStar();
          } catch (error) {
            showError(String(error));
          }
        }

        form.addEventListener("submit", async function (event) {
          event.preventDefault();
          showError("");
          setBusy(true);
          try {
            var tunnelPayload = {
              enabled: tunnelEnabledInput ? tunnelEnabledInput.checked : false,
              canonicalHost: tunnelCanonicalHostInput ? tunnelCanonicalHostInput.value : "",
              lanAddr: tunnelLanAddrInput ? tunnelLanAddrInput.value : "",
              bootstrapAuthUrl: tunnelBootstrapUrlInput ? tunnelBootstrapUrlInput.value : ""
            };
            var result = await window.shellSetupAPI.saveConfig({
              serverUrl: urlInput.value,
              allowSelfSignedCert: certInput.checked,
              collabSpaceHostOverride: hostInput.value,
              star: {
                enabled: starEnabledInput.checked,
                mode: starModeInput.value,
                defaultLanding: starLandingInput.value,
                remoteUrl: starRemoteInput.value
              },
              herdr: {
                enabled: herdrEnabledInput.checked,
                autoDiscoverAgents: true
              },
              tunnel: tunnelPayload
            });
            if (!result || !result.ok) {
              showError((result && result.error) || "Could not save the configuration.");
              setBusy(false);
            }
          } catch (error) {
            showError(String(error));
            setBusy(false);
          }
        });

        loadConfig();
        loadUnifiedAuth();
        loadManagedCapabilities();
        loadNetworkStatus();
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
