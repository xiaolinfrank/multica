import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { renderLocalAgentDisplayScriptSnippet } from "./local-agent-display";

export type { ActivityBarSnapshot } from "../shared/types";

const FILE_NAME = "bayclaw-shell-activity-bar.html";

/**
 * Layer 1 — Global Bottom Activity Bar (38px).
 * Talks only to `window.activityBarAPI`, loads no remote assets, and renders
 * all dynamic text strictly through `textContent`.
 */
export function renderActivityBarPageHtml(): string {
  return `<!doctype html>
<html lang="zh-Hans">
  <head>
    <meta charset="utf-8" />
    <meta
      http-equiv="Content-Security-Policy"
      content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'"
    />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>本机执行状态栏</title>
    <style>
      :root {
        color-scheme: dark;
        --bg: #10282b;
        --panel: #163438;
        --border: #28494d;
        --text: #edefe7;
        --muted: #9cb5b2;
        --accent: #f4ad82;
        --working: #87d8cd;
        --blocked: #f4ad82;
        --done: #9cb5b2;
        --error: #f88989;
      }
      * { box-sizing: border-box; }
      html, body {
        margin: 0;
        padding: 0;
        height: 38px;
        overflow: hidden;
        background: var(--bg);
        color: var(--text);
        font: 12px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        user-select: none;
      }
      .bar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        height: 38px;
        padding: 0 12px;
        border-top: 1px solid var(--border);
        background: var(--bg);
        transition: background 140ms ease, border-color 140ms ease;
      }
      .bar[data-blocked="true"] {
        background: #2b2219;
        border-top-color: #8c5a37;
      }
      .left {
        display: flex;
        align-items: center;
        gap: 8px;
        min-width: 0;
        flex: 1;
      }
      .dot {
        width: 8px;
        height: 8px;
        border-radius: 50%;
        flex: 0 0 auto;
        background: var(--done);
      }
      .dot[data-tone="working"] {
        background: var(--working);
        box-shadow: 0 0 0 0 rgba(135, 216, 205, 0.55);
        animation: pulse-working 1.8s infinite;
      }
      .dot[data-tone="blocked"] {
        background: var(--blocked);
        box-shadow: 0 0 0 0 rgba(244, 173, 130, 0.65);
        animation: pulse-blocked 1.4s infinite;
      }
      .dot[data-tone="error"] { background: var(--error); }
      .dot[data-tone="done"] { background: var(--done); }
      @keyframes pulse-working {
        0% { box-shadow: 0 0 0 0 rgba(135, 216, 205, 0.55); }
        70% { box-shadow: 0 0 0 6px rgba(135, 216, 205, 0); }
        100% { box-shadow: 0 0 0 0 rgba(135, 216, 205, 0); }
      }
      @keyframes pulse-blocked {
        0% { box-shadow: 0 0 0 0 rgba(244, 173, 130, 0.65); }
        70% { box-shadow: 0 0 0 6px rgba(244, 173, 130, 0); }
        100% { box-shadow: 0 0 0 0 rgba(244, 173, 130, 0); }
      }
      .summary {
        display: inline-flex;
        align-items: center;
        padding: 3px 8px;
        border-radius: 999px;
        border: 1px solid var(--border);
        background: var(--panel);
        color: var(--text);
        font-size: 11px;
        font-weight: 600;
        white-space: nowrap;
        flex: 0 0 auto;
      }
      .bar[data-blocked="true"] .summary {
        border-color: #8c5a37;
        background: rgba(244, 173, 130, 0.16);
        color: #ffd7bd;
      }
      .task-chip {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        min-width: 0;
        max-width: 420px;
        padding: 3px 8px;
        border-radius: 6px;
        background: var(--panel);
        border: 1px solid var(--border);
        cursor: pointer;
      }
      .task-chip:hover {
        border-color: var(--working);
        background: #1d4045;
      }
      .agent-badge {
        padding: 1px 6px;
        border-radius: 999px;
        border: 1px solid rgba(135, 216, 205, 0.35);
        background: rgba(135, 216, 205, 0.14);
        color: var(--working);
        font-size: 10px;
        font-weight: 600;
        white-space: nowrap;
        flex: 0 0 auto;
      }
      .source-badge {
        padding: 1px 6px;
        border-radius: 999px;
        border: 1px solid var(--border);
        background: rgba(156, 181, 178, 0.12);
        color: var(--text);
        font-size: 10px;
        font-weight: 600;
        white-space: nowrap;
        flex: 0 0 auto;
      }
      .source-badge[data-source="star"] {
        border-color: rgba(244, 173, 130, 0.45);
        background: rgba(244, 173, 130, 0.16);
        color: var(--accent);
      }
      .source-badge[data-source="manual"] {
        border-color: rgba(124, 196, 250, 0.4);
        background: rgba(124, 196, 250, 0.14);
        color: #9cd4fc;
      }
      .source-badge[data-source="local"] {
        border-color: var(--border);
        background: rgba(156, 181, 178, 0.12);
        color: var(--muted);
      }
      .task-title {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        color: var(--text);
        font-weight: 500;
      }
      .timer {
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 11px;
        color: var(--muted);
        white-space: nowrap;
        flex: 0 0 auto;
      }
      .preview {
        min-width: 0;
        flex: 1;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        color: var(--muted);
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 11px;
      }
      .actions {
        display: flex;
        align-items: center;
        gap: 6px;
        flex: 0 0 auto;
      }
      button {
        height: 24px;
        padding: 0 9px;
        border-radius: 6px;
        border: 1px solid var(--border);
        background: var(--panel);
        color: var(--text);
        font: 11px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        font-weight: 500;
        cursor: pointer;
        white-space: nowrap;
      }
      button:hover { background: #1e4146; }
      button:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
      button.primary-amber {
        border-color: var(--accent);
        background: rgba(244, 173, 130, 0.22);
        color: #ffe3d1;
        font-weight: 600;
      }
      button.primary-amber:hover { background: rgba(244, 173, 130, 0.32); }
      button.active-drawer {
        border-color: rgba(135, 216, 205, 0.55);
        background: rgba(135, 216, 205, 0.16);
        color: #d6f7f2;
      }
      button.dismiss {
        width: 24px;
        padding: 0;
        border-color: transparent;
        background: transparent;
        color: var(--muted);
        font-size: 14px;
      }
      button.dismiss:hover {
        background: rgba(255, 255, 255, 0.08);
        color: var(--text);
      }
      @media (max-width: 760px) {
        .preview { display: none; }
      }
      @media (max-width: 520px) {
        .task-chip { max-width: 180px; }
      }
    </style>
  </head>
  <body>
    <div id="bar" class="bar" data-blocked="false">
      <div class="left">
        <span id="dot" class="dot" data-tone="done" aria-hidden="true"></span>
        <span id="summary" class="summary">本机执行状态</span>
        <div id="task-chip" class="task-chip" role="button" tabindex="0" hidden>
          <span id="agent-badge" class="agent-badge">Shell</span>
          <span id="source-badge" class="source-badge" data-source="star">星舵触发</span>
          <span id="task-title" class="task-title"></span>
          <span id="task-timer" class="timer"></span>
        </div>
        <span id="preview" class="preview"></span>
      </div>
      <div class="actions">
        <button id="blocked-cta" class="primary-amber" type="button" hidden>回复确认</button>
        <button id="drawer-btn" type="button">实时抽屉</button>
        <button id="monitor-btn" type="button">执行中心</button>
        <button
          id="dismiss-btn"
          class="dismiss"
          type="button"
          title="暂时收起，有新任务或需确认时自动出现"
          aria-label="暂时收起"
        >×</button>
      </div>
    </div>

    <script>
      (function () {
        var api = window.activityBarAPI;
        var barEl = document.getElementById("bar");
        var dotEl = document.getElementById("dot");
        var summaryEl = document.getElementById("summary");
        var taskChipEl = document.getElementById("task-chip");
        var agentBadgeEl = document.getElementById("agent-badge");
        var sourceBadgeEl = document.getElementById("source-badge");
        var taskTitleEl = document.getElementById("task-title");
        var taskTimerEl = document.getElementById("task-timer");
        var previewEl = document.getElementById("preview");
        var blockedCtaBtn = document.getElementById("blocked-cta");
        var drawerBtn = document.getElementById("drawer-btn");
        var monitorBtn = document.getElementById("monitor-btn");
        var dismissBtn = document.getElementById("dismiss-btn");

        var current = null;

        ${renderLocalAgentDisplayScriptSnippet()}

        function formatElapsed(startIso, endIso) {
          if (!startIso) return "";
          var start = Date.parse(startIso);
          if (!isFinite(start)) return "";
          var end = endIso ? Date.parse(endIso) : Date.now();
          if (!isFinite(end)) end = Date.now();
          var secs = Math.max(0, Math.floor((end - start) / 1000));
          var mins = Math.floor(secs / 60);
          var rem = secs % 60;
          var hours = Math.floor(mins / 60);
          if (hours > 0) {
            return String(hours) + ":" + String(mins % 60).padStart(2, "0") + ":" + String(rem).padStart(2, "0");
          }
          return String(mins).padStart(2, "0") + ":" + String(rem).padStart(2, "0");
        }

        function findPrimaryBlocked(snapshot) {
          var list = Array.isArray(snapshot && snapshot.tasks) ? snapshot.tasks : [];
          for (var i = 0; i < list.length; i += 1) {
            if (list[i] && list[i].alive !== false && list[i].status === "blocked") {
              return list[i];
            }
          }
          return snapshot ? snapshot.primaryTask : null;
        }

        function updateTimer() {
          var task = current && current.primaryTask;
          if (!task) {
            taskTimerEl.textContent = "";
            return;
          }
          var running = task.alive !== false && (task.status === "working" || task.status === "blocked");
          var startIso = task.createdAt || task.updatedAt;
          if (running) {
            taskTimerEl.textContent = formatElapsed(startIso);
          } else if (task.createdAt && task.finishedAt) {
            taskTimerEl.textContent = formatElapsed(task.createdAt, task.finishedAt);
          } else {
            taskTimerEl.textContent = "";
          }
        }

        function render(snapshot) {
          current = snapshot && typeof snapshot === "object" ? snapshot : null;
          var activeCount = Number(current && current.activeCount) || 0;
          var blockedCount = Number(current && current.blockedCount) || 0;
          var recentCompletedCount = Number(current && current.recentCompletedCount) || 0;
          var drawerOpen = Boolean(current && current.drawerOpen);
          var primary = current && current.primaryTask ? current.primaryTask : null;

          barEl.setAttribute("data-blocked", blockedCount > 0 ? "true" : "false");

          var tone = "done";
          if (blockedCount > 0) {
            tone = "blocked";
          } else if (activeCount > 0) {
            tone = "working";
          } else if (primary && typeof primary.exitCode === "number" && primary.exitCode !== 0) {
            tone = "error";
          }
          dotEl.setAttribute("data-tone", tone);

          if (blockedCount > 0) {
            summaryEl.textContent = blockedCount + " 个任务待确认";
          } else if (activeCount > 0) {
            summaryEl.textContent = activeCount + " 个本机任务运行中";
          } else if (recentCompletedCount > 0) {
            summaryEl.textContent = "最近完成 " + recentCompletedCount + " 个任务";
          } else {
            summaryEl.textContent = "本机实时执行";
          }

          if (primary) {
            taskChipEl.hidden = false;
            agentBadgeEl.textContent = resolveAgentBadgeLabel(primary, "Shell");
            var sourceInfo = resolveTriggerSourceBadge(primary, "star");
            sourceBadgeEl.textContent = sourceInfo.label;
            sourceBadgeEl.setAttribute("data-source", sourceInfo.tone);
            taskTitleEl.textContent = primary.title || primary.name || primary.address || "";
            updateTimer();
          } else {
            taskChipEl.hidden = true;
            taskTitleEl.textContent = "";
            taskTimerEl.textContent = "";
          }

          previewEl.textContent = (current && current.latestLine) ? String(current.latestLine) : "";

          blockedCtaBtn.hidden = blockedCount <= 0;
          drawerBtn.textContent = drawerOpen ? "收起抽屉" : "实时抽屉";
          drawerBtn.className = drawerOpen ? "active-drawer" : "";
        }

        blockedCtaBtn.addEventListener("click", function () {
          if (!api || typeof api.toggleDrawer !== "function") return;
          var target = findPrimaryBlocked(current);
          api.toggleDrawer(target ? target.address : undefined);
        });

        taskChipEl.addEventListener("click", function () {
          if (!api || typeof api.toggleDrawer !== "function") return;
          var target = current && current.primaryTask;
          api.toggleDrawer(target ? target.address : undefined);
        });

        taskChipEl.addEventListener("keydown", function (event) {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            taskChipEl.click();
          }
        });

        drawerBtn.addEventListener("click", function () {
          if (!api || typeof api.toggleDrawer !== "function") return;
          var target = current && current.primaryTask;
          api.toggleDrawer(target ? target.address : undefined);
        });

        monitorBtn.addEventListener("click", function () {
          if (!api || typeof api.openMonitor !== "function") return;
          var target = current && current.primaryTask;
          api.openMonitor(target ? target.address : undefined);
        });

        dismissBtn.addEventListener("click", function () {
          if (!api || typeof api.dismiss !== "function") return;
          api.dismiss();
        });

        setInterval(updateTimer, 1000);

        if (api) {
          if (typeof api.onSnapshotChanged === "function") {
            api.onSnapshotChanged(render);
          }
          if (typeof api.getSnapshot === "function") {
            Promise.resolve(api.getSnapshot()).then(render).catch(function () {});
          }
        }
      })();
    </script>
  </body>
</html>
`;
}

/** Writes the bottom activity bar HTML to a private file and returns its path. */
export async function writeActivityBarPageFile(directory: string): Promise<string> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const filePath = join(directory, FILE_NAME);
  await writeFile(filePath, renderActivityBarPageHtml(), {
    encoding: "utf8",
    mode: 0o600,
  });
  return filePath;
}
