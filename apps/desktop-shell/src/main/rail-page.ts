import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const FILE_NAME = "bayclaw-shell-rail.html";

/**
 * A self-contained 52px navigation rail. It never loads remote assets and only
 * talks to the shell's `window.shellChromeAPI` bridge. Dynamic values are
 * written with `textContent`, never `innerHTML`.
 */
export function renderRailPageHtml(): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta
      http-equiv="Content-Security-Policy"
      content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'"
    />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>BayClaw</title>
    <style>
      :root {
        color-scheme: dark;
        --rail-bg: #122e32;
        --rail-border: #254347;
        --icon: #9cb5b2;
        --icon-active: #edefe7;
        --star: #f4ad82;
        --bayclaw: #7cc4fa;
        --monitor: #87d8cd;
        --danger: #f4ad82;
        --auth-ok: #87d8cd;
        --auth-amber: #f4ad82;
        --net-lan: #34d399;
        --net-p2p: #5aa9ff;
        --net-derp: #f59e0b;
        --net-offline: #64748b;
        --net-error: #ff7a7a;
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
        color: var(--icon);
        user-select: none;
        -webkit-user-select: none;
      }
      .rail {
        width: 52px;
        height: 100vh;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: space-between;
        padding: 10px 0;
        border-right: 1px solid var(--rail-border);
        background: var(--rail-bg);
        -webkit-app-region: drag;
      }
      .rail-top,
      .rail-bottom {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 8px;
      }
      .rail-button {
        position: relative;
        width: 38px;
        height: 38px;
        display: flex;
        align-items: center;
        justify-content: center;
        border: 0;
        border-radius: 10px;
        background: transparent;
        color: var(--icon);
        cursor: pointer;
        -webkit-app-region: no-drag;
      }
      .rail-button:hover { background: #1d3c40; color: var(--icon-active); }
      .rail-button:focus-visible {
        outline: 2px solid var(--star);
        outline-offset: 1px;
      }
      .rail-button[aria-current="true"] {
        background: #24474b;
        color: var(--icon-active);
      }
      .rail-button.star[aria-current="true"] { color: var(--star); }
      .rail-button.bayclaw[aria-current="true"] { color: var(--bayclaw); }
      .rail-button.monitor[aria-current="true"] { color: var(--monitor); }
      .rail-button svg {
        width: 21px;
        height: 21px;
        fill: none;
        stroke: currentColor;
        stroke-width: 1.7;
        stroke-linecap: round;
        stroke-linejoin: round;
      }
      .rail-button.star svg { fill: currentColor; stroke: none; }
      .dot {
        position: absolute;
        top: 6px;
        right: 7px;
        width: 6px;
        height: 6px;
        border-radius: 50%;
        background: var(--monitor);
      }
      .dot[data-tone="live"] { background: var(--monitor); }
      .dot[data-tone="danger"] { background: var(--danger); }
      .dot[data-tone="idle"] { background: #35555a; }
      .badge {
        position: absolute;
        right: 3px;
        bottom: 3px;
        min-width: 14px;
        height: 14px;
        padding: 0 4px;
        border-radius: 7px;
        background: #24474b;
        color: #edefe7;
        font-size: 9px;
        line-height: 14px;
        text-align: center;
      }
      .monitor-alert {
        position: absolute;
        left: 5px;
        bottom: 7px;
        width: 5px;
        height: 5px;
        border-radius: 50%;
        background: var(--danger);
      }
      .sep {
        width: 22px;
        height: 1px;
        background: var(--rail-border);
        margin: 2px 0;
      }
      .account-initials {
        font-size: 13px;
        font-weight: 600;
        letter-spacing: 0.04em;
        color: var(--icon-active);
      }
      .rail-button .account-silhouette { width: 19px; height: 19px; }
      .account-dot {
        position: absolute;
        right: 5px;
        bottom: 5px;
        width: 7px;
        height: 7px;
        border-radius: 50%;
        background: var(--auth-amber);
      }
      .account-dot[data-tone="ok"] { background: var(--auth-ok); }
      .network-indicator {
        width: 24px;
        height: 24px;
        padding: 0;
        border: 0;
        border-radius: 50%;
        background: transparent;
        display: flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        -webkit-app-region: no-drag;
      }
      .network-indicator[hidden] { display: none; }
      .network-indicator:hover { background: #17202b; }
      .network-indicator:focus-visible {
        outline: 2px solid var(--bayclaw);
        outline-offset: 1px;
      }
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
    <nav class="rail" aria-label="BayClaw views">
      <div class="rail-top">
        <button
          class="rail-button star"
          type="button"
          data-view="star"
          aria-label="星舵 Star"
          title="星舵 Star"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M12 2.5l2.6 6.4 6.9.6-5.2 4.5 1.6 6.7L12 17.1 6.1 20.7l1.6-6.7-5.2-4.5 6.9-.6z" />
          </svg>
          <span class="dot" data-star-dot hidden></span>
          <span class="badge" data-star-badge hidden></span>
        </button>

        <button
          class="rail-button bayclaw"
          type="button"
          data-view="bayclaw"
          aria-label="团队空间 Team Space"
          title="团队空间 Team Space"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="9" cy="8" r="3" />
            <path d="M3.5 19c0-3 2.5-5 5.5-5s5.5 2 5.5 5" />
            <circle cx="17" cy="9" r="2.3" />
            <path d="M15.2 14.2c2.6.2 4.8 2 4.8 4.8" />
          </svg>
          <span class="badge" data-bayclaw-badge hidden></span>
        </button>

        <button
          class="rail-button monitor"
          type="button"
          data-view="monitor"
          aria-label="本机执行监控 Local Agents"
          title="本机执行监控 Local Agents"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <rect x="3" y="4" width="18" height="13" rx="2" />
            <path d="M8 21h8M12 17v4" />
            <path d="M7 12l3-3 2.5 2.5L17 8" />
          </svg>
          <span class="badge" data-monitor-badge hidden></span>
          <span class="monitor-alert" data-monitor-alert hidden></span>
        </button>
      </div>

      <div class="rail-bottom">
        <div class="sep" aria-hidden="true"></div>
        <button
          class="rail-button account"
          id="account-button"
          type="button"
          aria-label="账户 Account"
          title="账户 Account"
        >
          <span class="account-initials" id="account-initials" hidden></span>
          <svg class="account-silhouette" id="account-silhouette" viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="12" cy="8" r="3.4" />
            <path d="M5 20c0-3.6 3.1-6 7-6s7 2.4 7 6" />
          </svg>
          <span class="account-dot" id="account-dot" data-tone="idle" hidden></span>
        </button>
        <button
          class="rail-button settings"
          id="settings-button"
          type="button"
          aria-label="设置 Settings"
          title="设置 Settings"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="12" cy="12" r="3" />
            <path d="M12 3v2.2M12 18.8V21M3 12h2.2M18.8 12H21M5.6 5.6l1.6 1.6M16.8 16.8l1.6 1.6M18.4 5.6l-1.6 1.6M7.2 16.8l-1.6 1.6" />
          </svg>
        </button>
        <button
          class="network-indicator"
          id="network-indicator"
          type="button"
          aria-label="网络状态：当前离线"
          title="当前离线"
          hidden
        >
          <span class="network-dot" id="network-dot" data-state="offline"></span>
        </button>
      </div>
      <p class="sr-only" id="bridge-status" role="status"></p>
    </nav>

    <script>
      (function () {
        var api = window.shellChromeAPI;
        var status = document.getElementById("bridge-status");
        var buttons = {
          star: document.querySelector('[data-view="star"]'),
          bayclaw: document.querySelector('[data-view="bayclaw"]'),
          monitor: document.querySelector('[data-view="monitor"]')
        };
        var starDot = document.querySelector("[data-star-dot]");
        var starBadge = document.querySelector("[data-star-badge]");
        var bayclawBadge = document.querySelector("[data-bayclaw-badge]");
        var monitorBadge = document.querySelector("[data-monitor-badge]");
        var monitorAlert = document.querySelector("[data-monitor-alert]");
        var accountInitials = document.getElementById("account-initials");
        var accountSilhouette = document.getElementById("account-silhouette");
        var accountDot = document.getElementById("account-dot");
        var accountButton = document.getElementById("account-button");
        var networkIndicator = document.getElementById("network-indicator");
        var networkDot = document.getElementById("network-dot");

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
          if (!enabled) return;
          var net = state.networkTransport && typeof state.networkTransport === "object"
            ? state.networkTransport
            : null;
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
            accountSilhouette.hidden = signedIn;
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

        function setActive(viewId) {
          Object.keys(buttons).forEach(function (key) {
            var button = buttons[key];
            if (!button) return;
            button.setAttribute("aria-current", key === viewId ? "true" : "false");
          });
        }

        function applyState(state) {
          if (!state || typeof state !== "object") return;
          setActive(state.activeView);
          var starUnread = typeof state.starUnread === "number" && state.starUnread > 0 ? state.starUnread : 0;
          var activeAgents = typeof state.activeAgentCount === "number" && state.activeAgentCount > 0 ? state.activeAgentCount : 0;
          var blockedAgents = typeof state.blockedAgentCount === "number" && state.blockedAgentCount > 0 ? state.blockedAgentCount : 0;
          var starBadgeCount = state.starEnabled === true ? starUnread + activeAgents : starUnread;
          setBadge(starBadge, starBadgeCount);
          setBadge(bayclawBadge, state.bayclawUnread);
          setBadge(monitorBadge, activeAgents);

          if (starDot) {
            var starState = state.starState;
            var starAlert = starState === "error" || (state.starEnabled === true && blockedAgents > 0);
            starDot.hidden = !(starState === "running" || starState === "starting" || starAlert);
            starDot.setAttribute("data-tone", starAlert ? "danger" : "live");
          }
          if (monitorAlert) {
            monitorAlert.hidden = !(blockedAgents > 0);
          }
          if (buttons.star) {
            buttons.star.hidden = state.starEnabled === false;
          }
          if (buttons.monitor) {
            buttons.monitor.hidden = state.starEnabled === true;
          }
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
              api.openSettings();
            }
          });
        }

        if (accountButton) {
          accountButton.addEventListener("click", function () {
            if (!api) return;
            if (typeof api.openAccount === "function") {
              api.openAccount();
            } else if (typeof api.openSettings === "function") {
              api.openSettings();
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
