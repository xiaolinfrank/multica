import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { StarStatusSnapshot } from "../shared/types";
import { XINGDUO_MARK_DARK, XINGDUO_MARK_LIGHT } from "./xingduo-logo-data";

export type { StarStatusSnapshot };

const FILE_NAME = "bayclaw-shell-star-status.html";
const STAR_STATUS_DARK_TOKENS = `
        --scheme: dark;
        --bg: #0e1015;
        --panel: #161922;
        --panel-2: #1d202b;
        --border: #323746;
        --text: #f4f6fb;
        --muted: #a3aabd;
        --accent: #a393ff;
        --accent-strong: #b5a8ff;
        --on-accent: #171126;
        --ok: #6ee7b7;
        --danger: #fda4af;
        --warn: #f5b971;
        --shadow: 0 18px 50px rgba(0, 0, 0, 0.32);
      `;

/**
 * A self-contained local status screen for the managed Star (HelixHelm)
 * runtime. It is served from a private `file://` path with a strict CSP, loads
 * no remote assets, and writes every dynamic value with `textContent` so a
 * runtime error message can never become markup.
 */
export function renderStarStatusPageHtml(): string {
  return `<!doctype html>
<html lang="zh-Hans">
  <head>
    <meta charset="utf-8" />
    <meta
      http-equiv="Content-Security-Policy"
      content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'"
    />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>星舵 Star · 运行状态</title>
    <style>
      :root, :root[data-theme="light"] {
        --scheme: light;
        --bg: #f8f9fb;
        --panel: #ffffff;
        --panel-2: #f4f4f6;
        --border: #dfe2ea;
        --text: #0b0c10;
        --muted: #5a6070;
        --accent: #5b3df5;
        --accent-strong: #4b2fd2;
        --on-accent: #ffffff;
        --ok: #047857;
        --danger: #be123c;
        --warn: #92400e;
        --shadow: 0 12px 40px rgba(15, 23, 42, 0.08);
      }
      :root[data-theme="dark"] {
        ${STAR_STATUS_DARK_TOKENS}
      }
      @media (prefers-color-scheme: dark) {
        :root:not([data-theme]) {
          ${STAR_STATUS_DARK_TOKENS}
        }
      }
      :root { color-scheme: var(--scheme); }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        min-height: 100vh;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 32px;
        background: var(--bg);
        color: var(--text);
        font: 14px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      }
      main {
        width: 100%;
        max-width: 520px;
        padding: 28px;
        border: 1px solid var(--border);
        border-radius: 16px;
        background: var(--panel);
        box-shadow: var(--shadow);
      }
      .brand { display: flex; align-items: center; gap: 10px; margin-bottom: 6px; }
      .star-logo {
        width: 30px;
        height: 30px;
        object-fit: contain;
        flex: 0 0 auto;
      }
      .star-logo-light { display: block; }
      .star-logo-dark { display: none; }
      :root[data-theme="dark"] .star-logo-light { display: none; }
      :root[data-theme="dark"] .star-logo-dark { display: block; }
      @media (prefers-color-scheme: dark) {
        :root:not([data-theme]) .star-logo-light { display: none; }
        :root:not([data-theme]) .star-logo-dark { display: block; }
      }
      h1 { margin: 0; font-size: 19px; font-weight: 600; }
      .subtitle { margin: 0 0 22px; color: var(--muted); font-size: 12px; }
      .state-row {
        display: flex;
        align-items: center;
        gap: 10px;
        margin-bottom: 18px;
      }
      .pill {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 4px 11px;
        border: 1px solid var(--border);
        border-radius: 999px;
        background: var(--panel-2);
        color: var(--accent);
        font-weight: 600;
        font-size: 12px;
      }
      .pill[data-tone="ok"] {
        color: var(--ok);
        border-color: color-mix(in srgb, var(--ok) 35%, var(--panel));
      }
      .pill[data-tone="danger"] {
        color: var(--danger);
        border-color: color-mix(in srgb, var(--danger) 35%, var(--panel));
      }
      .pill .dot {
        width: 7px;
        height: 7px;
        border-radius: 50%;
        background: currentColor;
      }
      .version { color: var(--muted); font-size: 12px; }
      .unified {
        margin: -8px 0 18px;
        color: var(--muted);
        font-size: 12px;
      }
      .unified[data-tone="ok"] { color: var(--ok); }
      .unified[data-tone="warn"] { color: var(--warn); }
      .detail { margin: 0 0 18px; color: var(--muted); white-space: pre-wrap; }
      .banner {
        margin: 0 0 18px;
        padding: 10px 12px;
        border: 1px solid color-mix(in srgb, var(--warn) 28%, var(--panel));
        border-radius: 10px;
        background: color-mix(in srgb, var(--warn) 8%, var(--panel));
        color: var(--warn);
        font-size: 12px;
      }
      .progress {
        margin: 0 0 18px;
        overflow: hidden;
        height: 6px;
        border-radius: 999px;
        background: var(--border);
      }
      .progress > span {
        display: block;
        height: 100%;
        width: 0;
        border-radius: inherit;
        background: linear-gradient(90deg, var(--accent), var(--accent-strong));
        transition: width 160ms ease-out;
      }
      .progress.indeterminate > span {
        width: 35%;
        animation: slide 1.2s ease-in-out infinite;
      }
      @keyframes slide {
        0% { transform: translateX(-100%); }
        100% { transform: translateX(320%); }
      }
      @media (prefers-reduced-motion: reduce) {
        .progress > span { transition: none; }
        .progress.indeterminate > span { animation: none; }
      }
      .progress-label { margin: -10px 0 16px; color: var(--muted); font-size: 12px; }
      .actions { display: flex; flex-direction: column; gap: 8px; }
      button {
        padding: 10px 14px;
        border: 1px solid var(--border);
        border-radius: 9px;
        background: var(--panel-2);
        color: var(--text);
        font: inherit;
        font-weight: 600;
        cursor: pointer;
        text-align: center;
      }
      button:hover:not(:disabled) {
        border-color: color-mix(in srgb, var(--text) 18%, var(--panel));
        background: var(--panel-2);
      }
      button:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
      button.primary {
        border-color: transparent;
        background: var(--accent);
        color: var(--on-accent);
      }
      button.primary:hover:not(:disabled) { background: var(--accent-strong); }
      button.secondary { background: transparent; }
      button:disabled { opacity: 0.55; cursor: default; }
      .footer { margin: 18px 0 0; color: var(--muted); font-size: 11px; }
      [hidden] { display: none !important; }
    </style>
  </head>
  <body>
    <main>
      <div class="brand">
        <img class="star-logo star-logo-light" src="${XINGDUO_MARK_LIGHT}" width="30" height="30" alt="" aria-hidden="true" draggable="false" />
        <img class="star-logo star-logo-dark" src="${XINGDUO_MARK_DARK}" width="30" height="30" alt="" aria-hidden="true" draggable="false" />
        <h1>星舵 Star</h1>
      </div>
      <p class="subtitle">本机个人助理运行时 · Local personal-assistant runtime</p>

      <div class="state-row">
        <span id="state-pill" class="pill" data-tone="idle">
          <span class="dot" aria-hidden="true"></span>
          <span id="state-label">未安装</span>
        </span>
        <span id="version" class="version"></span>
      </div>

      <p id="unified-auth" class="unified" role="status" hidden></p>

      <p id="detail" class="detail" role="status"></p>
      <div id="progress" class="progress" hidden><span id="progress-bar"></span></div>
      <p id="progress-label" class="progress-label" hidden></p>
      <p id="detected" class="banner" hidden></p>

      <div class="actions">
        <button id="install" class="primary" type="button">
          一键下载并安装星舵运行时
        </button>
        <button id="attach" class="secondary" type="button" hidden>
          附着本机已有星舵
        </button>
        <button id="retry" class="secondary" type="button">重试启动</button>
        <button id="rollback" class="secondary" type="button" hidden>
          回滚上一版本
        </button>
        <button id="open-bayclaw" class="secondary" type="button">前往团队空间</button>
        <button id="open-team-login" class="secondary" type="button" hidden>
          登录团队账号
        </button>
        <button id="open-settings" class="secondary" type="button">打开设置</button>
      </div>

      <p class="footer">Shell-managed runtime · 页面完全本地渲染，无远程资源。</p>
    </main>

    <script>
      (function () {
        var api = window.starStatusAPI;
        var pill = document.getElementById("state-pill");
        var stateLabel = document.getElementById("state-label");
        var version = document.getElementById("version");
        var detail = document.getElementById("detail");
        var progress = document.getElementById("progress");
        var progressBar = document.getElementById("progress-bar");
        var progressLabel = document.getElementById("progress-label");
        var detected = document.getElementById("detected");
        var unifiedAuth = document.getElementById("unified-auth");
        var installButton = document.getElementById("install");
        var attachButton = document.getElementById("attach");
        var retryButton = document.getElementById("retry");
        var rollbackButton = document.getElementById("rollback");
        var bayclawButton = document.getElementById("open-bayclaw");
        var teamLoginButton = document.getElementById("open-team-login");
        var settingsButton = document.getElementById("open-settings");

        var STATE_LABELS = {
          not_installed: "未安装",
          installing: "正在安装",
          stopped: "已停止",
          starting: "正在启动",
          running: "已运行",
          degraded: "运行受限",
          stopping: "正在停止",
          error: "连接失败"
        };

        var STAGE_HINTS = {
          checking: "正在检查更新",
          downloading: "正在下载",
          verifying: "正在校验",
          extracting: "正在解压",
          switching: "正在切换版本",
          ready: "安装完成"
        };

        function setText(element, value) {
          if (!element) return;
          element.textContent = value == null ? "" : String(value);
        }

        function toneFor(state, install) {
          if (state === "error") return "danger";
          if (state === "running") return "ok";
          if (state === "starting" || state === "installing") return "live";
          if (install && install.canInstall) return "idle";
          return "idle";
        }

        function renderUnifiedAuth(info) {
          if (!unifiedAuth) return;
          if (!info || typeof info !== "object") {
            unifiedAuth.hidden = true;
            if (teamLoginButton) teamLoginButton.hidden = true;
            return;
          }
          var signedIn = info.status === "signed_in";
          var user = info.user && typeof info.user === "object" ? info.user : null;
          var name = user && typeof user.name === "string" ? user.name : "";
          var email = user && typeof user.email === "string" ? user.email : "";
          var label = name || email;
          var handshake = info.starHandshake === "ok"
            ? " · 星舵已同步"
            : info.starHandshake === "fallback"
              ? " · 星舵需登录"
              : "";
          unifiedAuth.hidden = false;
          unifiedAuth.setAttribute("data-tone", signedIn ? "ok" : "warn");
          setText(
            unifiedAuth,
            signedIn
              ? "统一登录 · " + (label || "已登录") + handshake
              : "统一登录 · 未登录团队账号"
          );
          if (teamLoginButton) teamLoginButton.hidden = signedIn;
        }

        function render(snapshot) {
          if (!snapshot || typeof snapshot !== "object") return;
          var status = snapshot.status || {};
          var installInfo = snapshot.install || {};
          var state = typeof status.state === "string" ? status.state : "stopped";

          renderUnifiedAuth(snapshot.unifiedAuth);

          setText(stateLabel, STATE_LABELS[state] || state);
          pill.setAttribute("data-tone", toneFor(state, installInfo));
          setText(
            version,
            typeof status.version === "string" && status.version
              ? "v" + status.version
              : ""
          );

          var detailText = "";
          if (typeof status.error === "string" && status.error) {
            detailText = status.error;
          } else if (state === "not_installed") {
            detailText =
              "未安装本机星舵运行环境。下载并安装后即可在本机使用。\\n" +
              "No local Star runtime is installed yet.";
          } else if (state === "running" && typeof status.entryUrl === "string") {
            detailText = status.entryUrl;
          } else if (typeof installInfo.reason === "string" && installInfo.reason) {
            detailText = installInfo.reason;
          }
          setText(detail, detailText);

          var progressInfo = snapshot.progress;
          var installing =
            state === "installing" ||
            (progressInfo &&
              (progressInfo.stage === "downloading" ||
                progressInfo.stage === "verifying" ||
                progressInfo.stage === "extracting" ||
                progressInfo.stage === "switching"));
          if (installing) {
            progress.hidden = false;
            var percent =
              progressInfo && typeof progressInfo.percent === "number"
                ? progressInfo.percent
                : null;
            if (percent === null) {
              progress.classList.add("indeterminate");
              progressBar.style.width = "";
            } else {
              progress.classList.remove("indeterminate");
              progressBar.style.width = Math.max(0, Math.min(100, percent)) + "%";
            }
            progressLabel.hidden = false;
            var hint = progressInfo && progressInfo.stage
              ? STAGE_HINTS[progressInfo.stage] || "正在安装"
              : "正在安装";
            var message = progressInfo && progressInfo.message ? progressInfo.message : "";
            setText(
              progressLabel,
              percent === null ? hint : hint + " · " + percent + "%" + (message ? " — " + message : "")
            );
          } else {
            progress.hidden = true;
            progress.classList.remove("indeterminate");
            progressBar.style.width = "0";
            progressLabel.hidden = true;
          }

          if (snapshot.helixhelmDetected && state !== "running") {
            detected.hidden = false;
            setText(detected, "检测到本机已安装星舵。可直接附着使用，无需重复下载。");
          } else {
            detected.hidden = true;
          }

          installButton.hidden = installInfo.canInstall !== true;
          installButton.disabled = installing || state === "starting";
          if (typeof installInfo.availableVersion === "string" && installInfo.availableVersion) {
            setText(
              installButton,
              "一键下载并安装星舵运行时 v" + installInfo.availableVersion
            );
          } else {
            setText(installButton, "一键下载并安装星舵运行时");
          }
          attachButton.hidden = state === "running" || !snapshot.helixhelmDetected;
          retryButton.disabled = state === "starting" || state === "installing";
          rollbackButton.hidden = installInfo.canRollback !== true;
        }

        function call(name) {
          if (!api || typeof api[name] !== "function") return Promise.resolve();
          return Promise.resolve(api[name]()).catch(function (error) {
            setText(detail, String(error));
          });
        }

        function bind(element, name) {
          if (!element) return;
          element.addEventListener("click", function () {
            void call(name);
          });
        }

        bind(installButton, "installRuntime");
        bind(attachButton, "attachExisting");
        bind(retryButton, "retryStart");
        bind(rollbackButton, "rollbackRuntime");
        bind(bayclawButton, "openBayClaw");
        bind(teamLoginButton, "openTeamLogin");
        bind(settingsButton, "openSettings");

        if (!api) {
          setText(detail, "桌面桥接不可用，请重新安装 BayClaw。");
          return;
        }
        if (typeof api.onChanged === "function") {
          api.onChanged(render);
        }
        if (typeof api.getStatus === "function") {
          Promise.resolve(api.getStatus()).then(render).catch(function (error) {
            setText(detail, String(error));
          });
        }
      })();
    </script>
  </body>
</html>
`;
}

/** Writes the Star status page to a private file and returns its absolute path. */
export async function writeStarStatusPageFile(directory: string): Promise<string> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const filePath = join(directory, FILE_NAME);
  await writeFile(filePath, renderStarStatusPageHtml(), {
    encoding: "utf8",
    mode: 0o600,
  });
  return filePath;
}
