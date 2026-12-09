import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { XINGDUO_MARK_DARK, XINGDUO_MARK_LIGHT } from "./xingduo-logo-data";

const FILE_NAME = "bayclaw-shell-rail.html";

/**
 * A self-contained 76px navigation rail that uses the shell's
 * `window.shellChromeAPI` bridge and writes state as text or attributes.
 */
export function renderRailPageHtml(): string {
  return `<!doctype html>
<html lang="zh-Hans" data-theme="light">
  <head>
    <meta charset="utf-8" />
    <meta
      http-equiv="Content-Security-Policy"
      content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'"
    />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>BayClaw</title>
    <style>
      :root, :root[data-theme="light"] {
        color-scheme: light;
        --rail-bg: #f4f4f6;
        --rail-border: rgba(15, 23, 42, 0.075);
        --dock-track: #e8e9ee;
        --dock-track-border: rgba(15, 23, 42, 0.06);
        --dock-thumb: #ffffff;
        --dock-thumb-shadow: 0 2px 8px rgba(15, 23, 42, 0.09), 0 1px 2px rgba(15, 23, 42, 0.05), 0 0 0 1px rgba(15, 23, 42, 0.05);
        --ink: #0b0c10;
        --ink-secondary: #5a6070;
        --ink-muted: #8a90a0;
        --star-accent: #5b3df5;
        --star-helix: #059669;
        --bayclaw-accent: #1d6bf3;
        --bayclaw-fill: rgba(29, 107, 243, 0.12);
        --hover-bg: rgba(15, 23, 42, 0.055);
        --control-bg: rgba(255, 255, 255, 0.72);
        --control-border: rgba(15, 23, 42, 0.09);
        --badge-bg: #0b0c10;
        --badge-fg: #ffffff;
        --ok: #10b981;
        --warn: #d97706;
        --danger: #e11d48;
        --net-lan: #10b981;
        --net-p2p: #2563eb;
        --net-derp: #d97706;
        --net-offline: #94a3b8;
        --net-error: #e11d48;
      }
      :root[data-theme="dark"] {
        color-scheme: dark;
        --rail-bg: #111216;
        --rail-border: rgba(255, 255, 255, 0.075);
        --dock-track: #181a21;
        --dock-track-border: rgba(255, 255, 255, 0.06);
        --dock-thumb: #252834;
        --dock-thumb-shadow: 0 4px 12px rgba(0, 0, 0, 0.42), inset 0 1px 0 rgba(255, 255, 255, 0.09), 0 0 0 1px rgba(255, 255, 255, 0.07);
        --ink: #f4f6fb;
        --ink-secondary: #98a0b3;
        --ink-muted: #656d80;
        --star-accent: #9180ff;
        --star-helix: #34d399;
        --bayclaw-accent: #60a5fa;
        --bayclaw-fill: rgba(96, 165, 250, 0.16);
        --hover-bg: rgba(255, 255, 255, 0.07);
        --control-bg: rgba(255, 255, 255, 0.05);
        --control-border: rgba(255, 255, 255, 0.09);
        --badge-bg: #f4f6fb;
        --badge-fg: #0b0c10;
        --ok: #34d399;
        --warn: #f5b971;
        --danger: #fb7185;
        --net-lan: #34d399;
        --net-p2p: #60a5fa;
        --net-derp: #f5b971;
        --net-offline: #64748b;
        --net-error: #fb7185;
      }
      * { box-sizing: border-box; }
      html, body {
        margin: 0;
        height: 100%;
        background: var(--rail-bg);
        overflow: hidden;
      }
      body {
        font: 12px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        color: var(--ink-secondary);
        user-select: none;
        -webkit-user-select: none;
      }
      [hidden] { display: none !important; }
      .rail {
        width: 76px;
        height: 100vh;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: space-between;
        padding: 14px 0 14px;
        border-right: 1px solid var(--rail-border);
        background: var(--rail-bg);
        transition: background-color 180ms ease, border-color 180ms ease;
        -webkit-app-region: drag;
      }
      .rail[data-mac-inset="true"] { padding-top: 46px; }
      .mode-dock {
        position: relative;
        flex: 1 1 auto;
        min-height: 140px;
        width: 64px;
        margin-bottom: 14px;
        padding: 4px;
        border-radius: 20px;
        background: var(--dock-track);
        border: 1px solid var(--dock-track-border);
        box-shadow: inset 0 1px 2px rgba(15, 23, 42, 0.04);
        display: flex;
        flex-direction: column;
        gap: 4px;
        -webkit-app-region: no-drag;
      }
      .mode-thumb {
        position: absolute;
        top: 4px;
        left: 4px;
        right: 4px;
        height: calc(50% - 6px);
        border-radius: 16px;
        background: var(--dock-thumb);
        box-shadow: var(--dock-thumb-shadow);
        pointer-events: none;
        transition: transform 240ms cubic-bezier(0.22, 1, 0.36, 1), background-color 180ms ease, box-shadow 180ms ease;
      }
      .mode-dock[data-active="star"] .mode-thumb { transform: translateY(0); }
      .mode-dock[data-active="bayclaw"] .mode-thumb { transform: translateY(calc(100% + 4px)); }
      button {
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 0;
        border: 0;
        background: transparent;
        color: var(--ink-secondary);
        font: inherit;
        cursor: pointer;
        -webkit-app-region: no-drag;
      }
      button:focus-visible {
        outline: 2px solid var(--star-accent);
        outline-offset: 1px;
      }
      .mode-btn {
        position: relative;
        z-index: 1;
        flex: 1 1 0;
        width: 100%;
        min-height: 62px;
        border-radius: 16px;
        flex-direction: column;
        gap: 8px;
        transition: color 180ms ease;
      }
      .mode-btn:not([aria-current="true"]):hover { color: var(--ink); }
      .mode-btn[aria-current="true"] { color: var(--ink); font-weight: 600; }
      .mode-label { font-size: 12px; line-height: 1.1; letter-spacing: 0.04em; }
      .star-logo {
        width: 34px;
        height: 34px;
        object-fit: contain;
        pointer-events: none;
        transition: opacity 180ms ease, filter 180ms ease;
      }
      .star-logo-light { display: block; }
      .star-logo-dark { display: none; }
      :root[data-theme="dark"] .star-logo-light { display: none; }
      :root[data-theme="dark"] .star-logo-dark { display: block; }
      .star:not([aria-current="true"]) .star-logo {
        opacity: 0.58;
        filter: saturate(0.45);
      }
      .star:not([aria-current="true"]):hover .star-logo {
        opacity: 0.9;
        filter: saturate(0.85);
      }
      .star[aria-current="true"] .star-logo {
        opacity: 1;
        filter: none;
      }
      .bayclaw[aria-current="true"] svg { stroke: var(--bayclaw-accent); }
      .bayclaw[aria-current="true"] .shell-body { fill: var(--bayclaw-fill); }
      @media (prefers-reduced-motion: reduce) {
        .rail, .mode-thumb, .mode-btn, .star-logo { transition: none !important; }
      }
      .dot {
        position: absolute;
        top: 10px;
        left: 10px;
        width: 6px;
        height: 6px;
        border-radius: 50%;
        box-shadow: 0 0 0 2px var(--dock-track);
      }
      .mode-btn[aria-current="true"] .dot { box-shadow: 0 0 0 2px var(--dock-thumb); }
      .dot[data-tone="live"] { background: var(--ok); }
      .dot[data-tone="danger"] { background: var(--danger); }
      .badge {
        position: absolute;
        top: 8px;
        right: 8px;
        min-width: 16px;
        height: 16px;
        padding: 0 4.5px;
        border-radius: 999px;
        background: var(--badge-bg);
        color: var(--badge-fg);
        box-shadow: 0 0 0 1.5px var(--dock-track);
        font-size: 10px;
        font-weight: 600;
        line-height: 16px;
        text-align: center;
      }
      .mode-btn[aria-current="true"] .badge { box-shadow: 0 0 0 1.5px var(--dock-thumb); }
      .rail-bottom {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 8px;
      }
      .sep {
        width: 28px;
        height: 1px;
        background: var(--rail-border);
        margin-bottom: 2px;
      }
      #account-button {
        position: relative;
        width: 34px;
        height: 34px;
        border-radius: 999px;
        background: var(--control-bg);
        border: 1px solid var(--control-border);
      }
      #account-initials { color: var(--ink); font-size: 12px; font-weight: 600; }
      #account-dot {
        position: absolute;
        right: 0;
        bottom: 0;
        width: 7px;
        height: 7px;
        border-radius: 50%;
        background: var(--ink-muted);
        box-shadow: 0 0 0 2px var(--rail-bg);
      }
      #account-dot[data-tone="ok"] { background: var(--ok); }
      .utility-row {
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
      }
      .rail-bottom button:hover { color: var(--ink); }
      .utility-row button:hover { background: var(--hover-bg); }
      #settings-button { width: 28px; height: 28px; border-radius: 8px; }
      #network-indicator { width: 24px; height: 24px; border-radius: 50%; }
      .network-dot {
        width: 8px;
        height: 8px;
        border-radius: 50%;
        background: var(--net-offline);
      }
      .network-dot[data-state="lan"] { background: var(--net-lan); }
      .network-dot[data-state="tsnet_p2p"] { background: var(--net-p2p); }
      .network-dot[data-state="tsnet_derp"] { background: var(--net-derp); }
      .network-dot[data-state="offline"] { background: var(--net-offline); }
      .network-dot[data-state="starting"] { background: var(--net-offline); }
      .network-dot[data-state="error"] { background: var(--net-error); }
      .sr-only {
        position: absolute;
        width: 1px;
        height: 1px;
        padding: 0;
        margin: -1px;
        overflow: hidden;
        clip: rect(0, 0, 0, 0);
        white-space: nowrap;
        border: 0;
      }
    </style>
  </head>
  <body>
    <nav class="rail" data-mac-inset="false" aria-label="BayClaw 视图">
      <div class="mode-dock" data-active="star">
        <div class="mode-thumb" aria-hidden="true"></div>
        <button
          class="mode-btn star"
          type="button"
          data-view="star"
          aria-current="true"
          aria-label="星舵 Star"
          title="星舵 (⌘1)"
        >
          <img class="star-logo star-logo-light" src="${XINGDUO_MARK_LIGHT}" width="34" height="34" alt="" aria-hidden="true" draggable="false" />
          <img class="star-logo star-logo-dark" src="${XINGDUO_MARK_DARK}" width="34" height="34" alt="" aria-hidden="true" draggable="false" />
          <span class="mode-label">星舵</span>
          <span class="dot" data-star-dot hidden></span>
          <span class="badge" data-star-badge hidden></span>
        </button>

        <button
          class="mode-btn bayclaw"
          type="button"
          data-view="bayclaw"
          aria-current="false"
          aria-label="贝壳 BayClaw"
          title="贝壳 (⌘2)"
        >
          <svg viewBox="0 0 28 28" width="32" height="32" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path class="shell-body" d="M5.5 15.6C5.5 9.8 9.3 5.8 14 5.8C18.7 5.8 22.5 9.8 22.5 15.6C22.5 17.8 21.2 19.6 19.1 20.3L16.7 21.2H11.3L8.9 20.3C6.8 19.6 5.5 17.8 5.5 15.6Z" />
            <path d="M14 6.2V20.8M10.1 7.4L12.4 20.8M17.9 7.4L15.6 20.8" />
            <path d="M10.2 21.2H17.8" />
          </svg>
          <span class="mode-label">贝壳</span>
          <span class="badge" data-bayclaw-badge hidden></span>
        </button>
      </div>

      <div class="rail-bottom">
        <div class="sep" aria-hidden="true"></div>
        <button
          id="account-button"
          type="button"
          aria-label="账户 Account"
          title="账户 Account"
        >
          <span id="account-initials" hidden></span>
          <svg id="account-silhouette" viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true">
            <circle cx="12" cy="8" r="3.4" />
            <path d="M5 20c0-3.6 3.1-6 7-6s7 2.4 7 6" />
          </svg>
          <span id="account-dot" data-tone="idle" hidden></span>
        </button>
        <div class="utility-row">
          <button
            id="settings-button"
            type="button"
            aria-label="设置 Settings"
            title="设置 (⌘,)"
          >
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <circle cx="12" cy="12" r="3" />
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.604.852.997 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
            </svg>
          </button>
          <button
            id="network-indicator"
            type="button"
            aria-label="网络状态：当前离线"
            title="当前离线"
            hidden
          >
            <span class="network-dot" id="network-dot" data-state="offline"></span>
          </button>
        </div>
      </div>
      <p class="sr-only" id="bridge-status" role="status"></p>
    </nav>

    <script>
      (function () {
        var api = window.shellChromeAPI;
        var status = document.getElementById("bridge-status");
        var rail = document.querySelector(".rail");
        var dock = document.querySelector(".mode-dock");
        var buttons = {
          star: document.querySelector('[data-view="star"]'),
          bayclaw: document.querySelector('[data-view="bayclaw"]')
        };
        var starDot = document.querySelector("[data-star-dot]");
        var starBadge = document.querySelector("[data-star-badge]");
        var bayclawBadge = document.querySelector("[data-bayclaw-badge]");
        var accountInitials = document.getElementById("account-initials");
        var accountSilhouette = document.getElementById("account-silhouette");
        var accountDot = document.getElementById("account-dot");
        var accountButton = document.getElementById("account-button");
        var networkIndicator = document.getElementById("network-indicator");
        var networkDot = document.getElementById("network-dot");
        var lastNetworkBlocked = false;

        function formatNetworkTooltip(net) {
          var mode = net && typeof net.state === "string" ? net.state : "offline";
          var rtt = net && typeof net.rttMs === "number" && isFinite(net.rttMs)
            ? Math.round(net.rttMs)
            : null;
          var relay = net && typeof net.relay === "string" && net.relay.trim()
            ? net.relay.trim()
            : "";
          var summary = "当前离线";
          if (mode === "lan") {
            summary = rtt !== null ? "内网直连（" + rtt + "ms）" : "内网直连";
          } else if (mode === "tsnet_p2p") {
            summary = rtt !== null ? "P2P 隧道直连（" + rtt + "ms）" : "P2P 隧道直连";
          } else if (mode === "tsnet_derp") {
            summary = relay ? "加密中继隧道（" + relay + "）" : "加密中继隧道";
          } else if (mode === "starting") {
            summary = "正在检测网络连接…";
          } else if (mode === "error") {
            summary = net && net.error ? "网络隧道异常：" + String(net.error) : "网络隧道异常";
          }
          if (net && net.lanBlockedByOSPermission === true) {
            summary += "\\n本地网络权限未开启，请在系统设置 → 隐私与安全性 → 本地网络中允许 BayClaw";
          }
          return summary;
        }

        function applyNetwork(state) {
          if (!networkIndicator || !networkDot) return;
          var enabled = state.tunnelEnabled === true;
          networkIndicator.hidden = !enabled;
          var net = state.networkTransport && typeof state.networkTransport === "object"
            ? state.networkTransport
            : null;
          lastNetworkBlocked = enabled && net?.lanBlockedByOSPermission === true;
          if (!enabled) return;
          var mode = net && typeof net.state === "string" ? net.state : "offline";
          networkDot.setAttribute("data-state", mode);
          var tip = formatNetworkTooltip(net);
          networkIndicator.setAttribute("title", tip);
          networkIndicator.setAttribute("aria-label", tip);
        }

        function initialsFor(name) {
          var parts = String(name || "").trim().split(/\\s+/).filter(Boolean);
          if (parts.length === 0) return "";
          if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
          return (parts[0].charAt(0) + parts[parts.length - 1].charAt(0)).toUpperCase();
        }

        function applyAccount(state) {
          var signedIn = state.unifiedAuthStatus === "signed_in";
          var name = typeof state.unifiedUserName === "string" ? state.unifiedUserName : "";
          var email = typeof state.unifiedUserEmail === "string" ? state.unifiedUserEmail : "";
          var initials = initialsFor(name);
          if (accountInitials) {
            accountInitials.textContent = signedIn ? initials || "?" : "";
            accountInitials.hidden = !signedIn;
          }
          if (accountSilhouette) {
            accountSilhouette.toggleAttribute("hidden", signedIn);
          }
          if (accountDot) {
            accountDot.hidden = false;
            accountDot.setAttribute("data-tone", signedIn ? "ok" : "idle");
          }
          if (accountButton) {
            var label = signedIn
              ? (name || email ? "账户 Account — " + (name || email) : "账户 Account")
              : "登录团队账号 Sign in";
            accountButton.setAttribute("aria-label", label);
            accountButton.setAttribute("title", label);
          }
        }

        function setBadge(element, count) {
          var value = typeof count === "number" && count > 0 ? count : 0;
          if (!element) return;
          if (value > 0) {
            element.textContent = value > 99 ? "99+" : String(value);
            element.hidden = false;
          } else {
            element.textContent = "";
            element.hidden = true;
          }
        }

        function applyTheme(state) {
          document.documentElement.setAttribute("data-theme", state.theme === "dark" ? "dark" : "light");
        }

        function applyLayoutInset(state) {
          rail.setAttribute("data-mac-inset", state.platform === "darwin" && state.isFullScreen !== true ? "true" : "false");
        }

        function setActive(viewId) {
          var active = viewId === "bayclaw" ? "bayclaw" : "star";
          dock.setAttribute("data-active", active);
          Object.keys(buttons).forEach(function (key) {
            buttons[key].setAttribute("aria-current", key === active ? "true" : "false");
          });
        }

        function applyState(state) {
          if (!state || typeof state !== "object") return;
          applyTheme(state);
          applyLayoutInset(state);
          setActive(state.activeView);
          var starUnread = typeof state.starUnread === "number" && state.starUnread > 0 ? state.starUnread : 0;
          var activeAgents = typeof state.activeAgentCount === "number" && state.activeAgentCount > 0 ? state.activeAgentCount : 0;
          var blockedAgents = typeof state.blockedAgentCount === "number" && state.blockedAgentCount > 0 ? state.blockedAgentCount : 0;
          var starBadgeCount = state.starEnabled === true ? starUnread + activeAgents : starUnread;
          setBadge(starBadge, starBadgeCount);
          setBadge(bayclawBadge, state.bayclawUnread);

          var starState = state.starState;
          var starLive = starState === "running" || starState === "starting";
          var starAlert = starState === "error" || (state.starEnabled === true && blockedAgents > 0);
          starDot.hidden = !(starLive || starAlert);
          starDot.setAttribute("data-tone", starAlert ? "danger" : "live");
          buttons.star.setAttribute("data-live", starLive && !starAlert ? "true" : "false");
          applyAccount(state);
          applyNetwork(state);
        }

        Object.keys(buttons).forEach(function (key) {
          var button = buttons[key];
          if (!button) return;
          button.addEventListener("click", function () {
            if (api && typeof api.selectView === "function") {
              api.selectView(key);
            }
          });
        });

        var settings = document.getElementById("settings-button");
        if (settings) {
          settings.addEventListener("click", function () {
            if (api && typeof api.openSettings === "function") {
              api.openSettings();
            }
          });
        }

        if (networkIndicator) {
          networkIndicator.addEventListener("click", function () {
            if (api && typeof api.openSettings === "function") {
              api.openSettings(lastNetworkBlocked ? "permissions" : "network");
            }
          });
        }

        if (accountButton) {
          accountButton.addEventListener("click", function () {
            if (!api) return;
            if (typeof api.openAccount === "function") {
              api.openAccount();
            } else if (typeof api.openSettings === "function") {
              api.openSettings("account");
            }
          });
        }

        if (!api) {
          if (status) status.textContent = "Shell bridge unavailable";
          return;
        }
        if (typeof api.onStateChanged === "function") {
          api.onStateChanged(applyState);
        }
        if (typeof api.getState === "function") {
          Promise.resolve(api.getState()).then(applyState).catch(function (error) {
            if (status) status.textContent = String(error);
          });
        }
      })();
    </script>
  </body>
</html>
`;
}

/** Writes the navigation rail to a private file and returns its absolute path. */
export async function writeRailPageFile(directory: string): Promise<string> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const filePath = join(directory, FILE_NAME);
  await writeFile(filePath, renderRailPageHtml(), { encoding: "utf8", mode: 0o600 });
  return filePath;
}
