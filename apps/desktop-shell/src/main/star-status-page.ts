import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { StarStatusSnapshot } from "../shared/types";
import { XINGDUO_MARK_DARK, XINGDUO_MARK_LIGHT } from "./xingduo-logo-data";

export type { StarStatusSnapshot };

const FILE_NAME = "bayclaw-shell-star-status.html";
const STARTUP_DETAIL = "正在连接本机个人助理，首次启动可能需要几分钟。";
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
      body::before {
        content: "";
        position: fixed;
        inset: 0 0 auto;
        height: 28px;
        -webkit-app-region: drag;
      }
      main {
        position: relative;
        -webkit-app-region: no-drag;
        width: 100%;
        max-width: 400px;
        padding: 32px 28px;
        text-align: center;
        border: 1px solid var(--border);
        border-radius: 16px;
        background: var(--panel);
        box-shadow: var(--shadow);
      }
      .brand {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: center;
        gap: 10px;
        margin-bottom: 20px;
      }
      .star-logo {
        width: 36px;
        height: 36px;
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
      h2 { margin: 0; font-size: 17px; font-weight: 600; }
      .version { color: var(--muted); font-size: 12px; overflow-wrap: anywhere; }
      .detail, .feedback { margin: 6px 0 0; color: var(--muted); text-wrap: balance; }
      .progress {
        margin: 18px 0 0;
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
        transition: width 160ms cubic-bezier(0.23, 1, 0.32, 1);
      }
      .progress.indeterminate > span {
        width: 35%;
        animation: slide 1.2s ease-in-out infinite;
      }
      @keyframes slide {
        0% { transform: translateX(-100%); }
        100% { transform: translateX(320%); }
      }
      button {
        padding: 0;
        border: 0;
        background: transparent;
        color: inherit;
        font: inherit;
        cursor: pointer;
      }
      button:focus-visible, summary:focus-visible {
        outline: 2px solid var(--accent);
        outline-offset: 2px;
      }
      button.primary {
        margin-top: 20px;
        min-width: 148px;
        padding: 10px 22px;
        border-radius: 9px;
        background: var(--accent);
        color: var(--on-accent);
        font-weight: 600;
      }
      button.primary:hover:not(:disabled) { background: var(--accent-strong); }
      button:disabled { opacity: 0.55; cursor: default; }
      .links { margin-top: 18px; color: var(--muted); font-size: 12px; }
      .links button:hover:not(:disabled), summary:hover { text-decoration: underline; }
      .links button:not([hidden]) ~ button:not([hidden])::before {
        content: "·" / "";
        display: inline-block;
        margin: 0 8px;
      }
      details { margin-top: 14px; color: var(--muted); font-size: 12px; }
      summary { display: list-item; width: fit-content; margin: 0 auto; cursor: pointer; }
      details::details-content {
        block-size: 0;
        opacity: 0;
        overflow: clip;
        interpolate-size: allow-keywords;
        transition: block-size 150ms cubic-bezier(0.4, 0, 1, 1),
          opacity 150ms cubic-bezier(0.4, 0, 1, 1), content-visibility 150ms allow-discrete;
      }
      details[open]::details-content {
        block-size: auto;
        opacity: 1;
        transition: block-size 180ms cubic-bezier(0.23, 1, 0.32, 1),
          opacity 180ms cubic-bezier(0.23, 1, 0.32, 1);
      }
      pre {
        max-height: 160px;
        margin: 8px 0 0;
        padding: 10px;
        overflow: auto;
        overflow-wrap: anywhere;
        border-radius: 8px;
        background: var(--panel-2);
        text-align: left;
        white-space: pre-wrap;
      }
      pre:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
      @media (prefers-reduced-motion: reduce) {
        .progress > span, details::details-content, details[open]::details-content { transition: none; }
        .progress.indeterminate > span { animation: none; }
      }
      [hidden] { display: none !important; }
    </style>
  </head>
  <body>
    <main>
      <div class="brand">
        <img class="star-logo star-logo-light" src="${XINGDUO_MARK_LIGHT}" width="36" height="36" alt="" aria-hidden="true" draggable="false" />
        <img class="star-logo star-logo-dark" src="${XINGDUO_MARK_DARK}" width="36" height="36" alt="" aria-hidden="true" draggable="false" />
        <h1>星舵 Star</h1>
        <span id="version" class="version" hidden></span>
      </div>

      <div role="status">
        <h2 id="headline">正在启动星舵…</h2>
        <p id="detail" class="detail">${STARTUP_DETAIL}</p>
      </div>
      <div id="progress" class="progress indeterminate" role="progressbar" aria-labelledby="headline">
        <span id="progress-bar"></span>
      </div>

      <button id="install" class="primary" type="button" hidden>安装并启动星舵</button>
      <button id="use-local" class="primary" type="button" hidden>切换为内置托管并启动</button>
      <button id="retry" class="primary" type="button" hidden>重新启动</button>
      <button id="open-team-login" class="primary" type="button" hidden>登录团队账号</button>
      <p id="feedback" class="feedback" role="status" hidden></p>

      <details id="tech-details" hidden>
        <summary>查看技术详情</summary>
        <pre id="tech-error"></pre>
      </details>

      <footer class="links">
        <button id="rollback" type="button" hidden>回滚上一版本</button>
        <button id="open-bayclaw" type="button">先前往团队空间</button>
        <button id="open-settings" type="button" hidden>设置</button>
      </footer>
    </main>

    <script>
      (function () {
        const api = window.starStatusAPI;
        const headline = document.getElementById("headline");
        const detail = document.getElementById("detail");
        const version = document.getElementById("version");
        const progress = document.getElementById("progress");
        const progressBar = document.getElementById("progress-bar");
        const techDetails = document.getElementById("tech-details");
        const techError = document.getElementById("tech-error");
        const feedback = document.getElementById("feedback");
        const installButton = document.getElementById("install");
        const useLocalButton = document.getElementById("use-local");
        const retryButton = document.getElementById("retry");
        const rollbackButton = document.getElementById("rollback");
        const bayclawButton = document.getElementById("open-bayclaw");
        const teamLoginButton = document.getElementById("open-team-login");
        const settingsButton = document.getElementById("open-settings");
        let currentSnapshot;
        let initialProgress;

        const stages = new Map([
          ["checking", "正在检查运行环境"],
          ["downloading", "正在下载"],
          ["verifying", "正在校验"],
          ["extracting", "正在解压安装"],
          ["switching", "正在切换版本"],
          ["ready", "正在启动星舵"]
        ]);

        function friendlyError(error) {
          if (error.includes("No running HelixHelm instance")) {
            return "当前处于附着模式，未发现正在运行的外部星舵。";
          }
          if (error.includes("Star gateway")) {
            return "本机星舵核心服务启动超时或异常退出，可点击下方按钮重试。";
          }
          if (error.includes("Star workbench")) {
            return "星舵界面服务响应超时，可点击下方按钮重试。";
          }
          if (error.includes("无法加载星舵页面")) {
            return "星舵界面暂时无法打开，请重试。";
          }
          return "启动过程中遇到问题，可点击下方按钮重试。";
        }

        function renderProgress(busy, percent) {
          progress.hidden = !busy;
          progress.classList.toggle("indeterminate", busy && percent === null);
          progressBar.style.width = percent === null ? "" : percent + "%";
          if (percent === null) {
            progress.removeAttribute("aria-valuenow");
          } else {
            progress.setAttribute("aria-valuenow", String(percent));
          }
        }

        function renderInstallation(update) {
          const stage = update?.stage;
          const label = stages.get(stage);
          const percent = stage !== "extracting" && stage !== "switching" &&
            stage !== "ready" && Number.isFinite(update?.percent)
            ? Math.round(Math.max(0, Math.min(100, update.percent)))
            : null;
          const installVersion = typeof update?.version === "string" && update.version
            ? " v" + update.version
            : "";
          headline.textContent = "正在准备星舵运行环境…";
          detail.textContent = label
            ? label + installVersion + (percent === null ? "…" : " · " + percent + "%")
            : "";
          detail.hidden = !label;
          renderProgress(true, percent);
        }

        function render(snapshot, update = snapshot.progress) {
          currentSnapshot = snapshot;
          const status = snapshot.status || {};
          const installInfo = snapshot.install || {};
          const state = status.state;
          const local = status.mode === "local";
          const installing = state === "installing";
          const busy = installing || state === "starting" || state === "stopping";
          const idleFailure = state === "error" || state === "stopped" || state === "degraded";
          const attachedStopped = status.mode === "attached" &&
            (state === "stopped" || state === "degraded");
          const error = typeof status.error === "string" ? status.error.trim() : "";

          if (installing) {
            renderInstallation(update);
          } else {
            let title = "星舵暂时无法启动";
            let description = friendlyError(error);
            if (state === "starting") {
              title = "正在启动星舵…";
              description = "${STARTUP_DETAIL}";
            } else if (state === "stopping") {
              title = "正在重启星舵…";
              description = "";
            } else if (state === "running") {
              title = "星舵已就绪";
              description = "";
            } else if (state === "not_installed") {
              title = "首次使用需准备运行环境";
              description = "安装完成后，星舵会自动启动。";
            } else if (attachedStopped) {
              title = "未检测到运行中的外部星舵";
              description = "当前处于附着模式，可一键切换为内置托管运行，无需手动启动外部服务。";
            }
            headline.textContent = title;
            detail.textContent = description;
            detail.hidden = !description;
            renderProgress(busy, null);
          }

          const managedVersion = installInfo.managedInstalled === false ? null : installInfo.managedVersion;
          const displayVersion = state === "running" ? managedVersion || status.version : managedVersion;
          const showVersion = local && (busy || state === "running") && !installing;
          version.hidden = !showVersion || typeof displayVersion !== "string" || !displayVersion;
          version.textContent = version.hidden ? "" : "v" + displayVersion;

          techDetails.hidden = !idleFailure || !error;
          if (techDetails.hidden) techDetails.open = false;
          techError.textContent = techDetails.hidden ? "" : error;

          const showPrimary = !busy && state !== "running";
          const needsLogin = snapshot.unifiedAuth?.status === "signed_out";
          const showRecovery = showPrimary && !needsLogin;
          teamLoginButton.hidden = !showPrimary || !needsLogin;
          installButton.hidden = !showRecovery || state !== "not_installed";
          useLocalButton.hidden = !showRecovery || !attachedStopped;
          retryButton.hidden = !showRecovery ||
            !(state === "error" || ((state === "stopped" || state === "degraded") && !attachedStopped));
          rollbackButton.hidden = !idleFailure || !local || installInfo.canRollback !== true;
          bayclawButton.textContent = busy ? "先前往团队空间" : "前往团队空间";
          settingsButton.hidden = busy;
          feedback.hidden = true;
        }

        function bind(button, name) {
          button.addEventListener("click", async function () {
            if (button.hidden || button.disabled || typeof api?.[name] !== "function") return;
            const snapshotAtClick = currentSnapshot;
            button.disabled = true;
            feedback.hidden = true;
            try {
              const result = await api[name]();
              if (result?.ok === false) throw new Error("Star status action failed");
            } catch {
              if (currentSnapshot === snapshotAtClick || (currentSnapshot && !currentSnapshot.status?.error)) {
                feedback.textContent = "操作未完成，请稍后重试。";
                feedback.hidden = false;
              }
            } finally {
              button.disabled = false;
            }
          });
        }

        bind(installButton, "installRuntime");
        bind(useLocalButton, "useLocalRuntime");
        bind(retryButton, "retryStart");
        bind(rollbackButton, "rollbackRuntime");
        bind(bayclawButton, "openBayClaw");
        bind(teamLoginButton, "openTeamLogin");
        bind(settingsButton, "openSettings");

        function showUnavailable() {
          headline.textContent = "暂时无法获取星舵状态";
          detail.textContent = "请稍后重试，或先前往团队空间。";
          renderProgress(false, null);
        }

        if (typeof api?.getStatus !== "function") {
          showUnavailable();
          return;
        }
        api.onChanged?.(render);
        api.onProgress?.(function (update) {
          if (!currentSnapshot) {
            initialProgress = update;
          } else if (currentSnapshot.status?.state === "installing") {
            renderInstallation(update);
          }
        });
        api.getStatus().then(function (snapshot) {
          if (currentSnapshot) return;
          if (snapshot) {
            render(snapshot, initialProgress ?? snapshot.progress);
          } else {
            showUnavailable();
          }
        }).catch(function () {
          if (!currentSnapshot) showUnavailable();
        });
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
