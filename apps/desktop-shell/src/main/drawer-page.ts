import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { renderAnsiScriptSnippet } from "./ansi-renderer";
import { renderLocalAgentDisplayScriptSnippet } from "./local-agent-display";

const FILE_NAME = "bayclaw-shell-drawer.html";

/**
 * Layer 2 — Right-Side Slide-Out Live Execution Drawer (460px).
 * Talks only to `window.drawerAPI`, loads no remote assets, and renders all
 * terminal output, spec text, and paths strictly via `textContent`.
 */
export function renderDrawerPageHtml(): string {
  return `<!doctype html>
<html lang="zh-Hans" data-theme="light">
  <head>
    <meta charset="utf-8" />
    <meta
      http-equiv="Content-Security-Policy"
      content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'"
    />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>本机实时执行</title>
    <style>
      :root, :root[data-theme="light"] {
        color-scheme: light;
        --bg: #f4f4f6;
        --panel: #ffffff;
        --panel-2: #eceef3;
        --border: #dadde5;
        --hover: #e8e9ee;
        --text: #0b0c10;
        --muted: #5a6070;
        --accent: #5b3df5;
        --manual: #1a58b5;
        --working: #047857;
        --blocked: #92400e;
        --done: #64748b;
        --error: #be123c;
        --shadow: 0 4px 14px rgba(15, 23, 42, 0.14);
      }
      :root[data-theme="dark"] {
        color-scheme: dark;
        --bg: #111216;
        --panel: #1b1d25;
        --panel-2: #161820;
        --border: #303442;
        --hover: #252834;
        --text: #f4f6fb;
        --muted: #a3aabd;
        --accent: #b5a8ff;
        --manual: #93c5fd;
        --working: #6ee7b7;
        --blocked: #f5b971;
        --done: #94a3b8;
        --error: #fda4af;
        --shadow: 0 4px 14px rgba(0, 0, 0, 0.45);
      }
      * { box-sizing: border-box; }
      html, body {
        margin: 0;
        padding: 0;
        height: 100vh;
        overflow: hidden;
        background: var(--bg);
        color: var(--text);
        font: 12px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      }
      .shell {
        display: flex;
        flex-direction: column;
        height: 100vh;
        border-left: 1px solid var(--border);
        background: var(--bg);
      }
      header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 10px 12px;
        border-bottom: 1px solid var(--border);
        background: var(--panel);
        flex: 0 0 auto;
      }
      .header-title {
        display: flex;
        align-items: center;
        gap: 8px;
        min-width: 0;
      }
      h1 {
        margin: 0;
        font-size: 13px;
        font-weight: 600;
        white-space: nowrap;
      }
      .header-actions {
        display: flex;
        align-items: center;
        gap: 6px;
        flex: 0 0 auto;
      }
      button {
        border: 1px solid var(--border);
        border-radius: 6px;
        background: var(--panel-2);
        color: var(--text);
        font: 11px/1.2 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        padding: 5px 9px;
        cursor: pointer;
        white-space: nowrap;
      }
      button:hover:not(:disabled) { background: var(--hover); }
      button:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
      button:disabled { opacity: 0.45; cursor: default; }
      button.close-btn {
        width: 26px;
        height: 26px;
        padding: 0;
        font-size: 15px;
        color: var(--muted);
        background: transparent;
        border-color: transparent;
      }
      button.close-btn:hover { background: var(--hover); color: var(--text); }
      button.danger {
        border-color: color-mix(in srgb, var(--error) 35%, var(--panel));
        background: color-mix(in srgb, var(--error) 12%, var(--panel));
        color: var(--error);
      }
      button.danger:hover:not(:disabled) { background: color-mix(in srgb, var(--error) 18%, var(--panel)); }
      button.amber {
        border-color: color-mix(in srgb, var(--blocked) 45%, var(--panel));
        background: color-mix(in srgb, var(--blocked) 14%, var(--panel));
        color: var(--blocked);
        font-weight: 600;
      }
      button.amber:hover:not(:disabled) { background: color-mix(in srgb, var(--blocked) 20%, var(--panel)); }
      .task-strip {
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 8px 12px;
        border-bottom: 1px solid var(--border);
        background: var(--panel-2);
        overflow-x: auto;
        flex: 0 0 auto;
      }
      .task-strip[hidden] { display: none; }
      .task-pill {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        max-width: 190px;
        padding: 4px 8px;
        border-radius: 999px;
        border: 1px solid var(--border);
        background: var(--panel);
        color: var(--muted);
        font-size: 11px;
        cursor: pointer;
        flex: 0 0 auto;
      }
      .task-pill[data-selected="true"] {
        border-color: color-mix(in srgb, var(--accent) 40%, var(--panel));
        background: color-mix(in srgb, var(--accent) 12%, var(--panel));
        color: var(--text);
        font-weight: 600;
      }
      .pill-label {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .dot {
        width: 7px;
        height: 7px;
        border-radius: 50%;
        flex: 0 0 auto;
        background: var(--done);
      }
      .dot[data-status="working"] { background: var(--working); }
      .dot[data-status="blocked"] { background: var(--blocked); }
      .dot[data-status="error"] { background: var(--error); }
      .dot[data-status="done"] { background: var(--done); }
      .meta-strip {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 6px 8px;
        padding: 8px 12px;
        border-bottom: 1px solid var(--border);
        background: var(--panel-2);
        flex: 0 0 auto;
      }
      .meta-strip[hidden] { display: none; }
      .badge {
        display: inline-flex;
        align-items: center;
        padding: 2px 7px;
        border-radius: 999px;
        border: 1px solid color-mix(in srgb, var(--working) 32%, transparent);
        background: color-mix(in srgb, var(--working) 12%, transparent);
        color: var(--working);
        font-size: 11px;
        font-weight: 600;
      }
      .source-badge {
        display: inline-flex;
        align-items: center;
        padding: 2px 7px;
        border-radius: 999px;
        border: 1px solid var(--border);
        background: color-mix(in srgb, var(--muted) 12%, transparent);
        color: var(--text);
        font-size: 11px;
        font-weight: 600;
      }
      .source-badge[data-source="star"] {
        border-color: color-mix(in srgb, var(--accent) 32%, transparent);
        background: color-mix(in srgb, var(--accent) 12%, transparent);
        color: var(--accent);
      }
      .source-badge[data-source="manual"] {
        border-color: color-mix(in srgb, var(--manual) 32%, transparent);
        background: color-mix(in srgb, var(--manual) 12%, transparent);
        color: var(--manual);
      }
      .source-badge[data-source="local"] {
        border-color: var(--border);
        background: color-mix(in srgb, var(--muted) 12%, transparent);
        color: var(--muted);
      }
      .status-pill {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        padding: 2px 7px;
        border-radius: 999px;
        border: 1px solid var(--border);
        font-size: 11px;
        color: var(--muted);
      }
      .status-pill[data-status="working"] {
        border-color: color-mix(in srgb, var(--working) 35%, var(--panel));
        color: var(--working);
        background: color-mix(in srgb, var(--working) 10%, var(--panel));
      }
      .status-pill[data-status="blocked"] {
        border-color: color-mix(in srgb, var(--blocked) 35%, var(--panel));
        color: var(--blocked);
        background: color-mix(in srgb, var(--blocked) 10%, var(--panel));
      }
      .status-pill[data-status="exited"] {
        border-color: color-mix(in srgb, var(--error) 35%, var(--panel));
        color: var(--error);
      }
      .meta-text {
        color: var(--muted);
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 11px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        max-width: 170px;
      }
      .meta-spacer { flex: 1; }
      .tabs {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 0 12px;
        border-bottom: 1px solid var(--border);
        background: var(--panel);
        flex: 0 0 auto;
      }
      .tab-group {
        display: flex;
        align-items: center;
        gap: 4px;
      }
      .tab-btn {
        border: none;
        border-bottom: 2px solid transparent;
        border-radius: 0;
        background: transparent;
        color: var(--muted);
        padding: 8px 10px;
        font-size: 12px;
        font-weight: 500;
      }
      .tab-btn:hover { background: transparent; color: var(--text); }
      .tab-btn[data-active="true"] {
        color: var(--text);
        border-bottom-color: var(--accent);
        font-weight: 600;
      }
      .pane-wrap {
        position: relative;
        flex: 1;
        min-height: 0;
        display: flex;
        flex-direction: column;
      }
      .terminal-pane {
        position: relative;
        flex: 1;
        min-height: 0;
        display: flex;
        flex-direction: column;
      }
      .terminal-pane[hidden], .spec-pane[hidden] { display: none; }
      /* The ANSI renderer uses a palette tuned for a dark console. */
      .terminal-output {
        color-scheme: dark;
        flex: 1;
        min-height: 0;
        margin: 0;
        padding: 12px;
        overflow: auto;
        background: #16161a;
        color: #e6edf5;
        font: 11.5px/1.55 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        white-space: pre-wrap;
        word-break: break-word;
      }
      .follow-btn {
        position: absolute;
        right: 14px;
        bottom: 12px;
        background: var(--panel);
        color: var(--text);
        border-radius: 999px;
        padding: 4px 10px;
        box-shadow: var(--shadow);
      }
      .spec-pane {
        flex: 1;
        min-height: 0;
        overflow: auto;
        padding: 12px;
        background: var(--bg);
      }
      .spec-section-title {
        font-size: 11px;
        font-weight: 600;
        color: var(--muted);
        margin: 0 0 6px;
        letter-spacing: 0.04em;
      }
      .spec-pre {
        margin: 0 0 14px;
        padding: 10px;
        border: 1px solid var(--border);
        border-radius: 8px;
        background: var(--panel-2);
        color: var(--text);
        font: 11.5px/1.55 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        white-space: pre-wrap;
        word-break: break-word;
      }
      .artifact-list {
        display: flex;
        flex-direction: column;
        gap: 6px;
      }
      .artifact-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 7px 10px;
        border: 1px solid var(--border);
        border-radius: 7px;
        background: var(--panel);
      }
      .artifact-name {
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 11.5px;
      }
      .empty-hint {
        padding: 20px 14px;
        color: var(--muted);
        text-align: center;
        line-height: 1.6;
      }
      .controls {
        flex: 0 0 auto;
        border-top: 1px solid var(--border);
        background: var(--panel);
        padding: 8px 12px 10px;
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      .controls[data-blocked="true"] {
        background: color-mix(in srgb, var(--blocked) 8%, var(--panel));
        border-top-color: color-mix(in srgb, var(--blocked) 34%, var(--panel));
      }
      .quick-row {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 6px;
      }
      .input-form {
        display: flex;
        align-items: center;
        gap: 6px;
      }
      .input-form input {
        flex: 1;
        min-width: 0;
        height: 30px;
        padding: 0 10px;
        border-radius: 7px;
        border: 1px solid var(--border);
        background: var(--bg);
        color: var(--text);
        font: 12px/1.2 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      }
      .input-form input:focus {
        outline: none;
        border-color: var(--accent);
      }
      .toast {
        font-size: 11px;
        color: var(--muted);
        min-height: 15px;
      }
      .toast[data-tone="error"] { color: var(--error); }
      .toast[data-tone="ok"] { color: var(--working); }
    </style>
  </head>
  <body>
    <div class="shell">
      <header>
        <div class="header-title">
          <h1>本机实时执行</h1>
        </div>
        <div class="header-actions">
          <button id="expand-btn" type="button">在星舵展开</button>
          <button id="close-btn" class="close-btn" type="button" title="收起抽屉" aria-label="收起抽屉">×</button>
        </div>
      </header>

      <div id="task-strip" class="task-strip" hidden></div>

      <div id="meta-strip" class="meta-strip" hidden>
        <span id="meta-agent" class="badge"></span>
        <span id="meta-source" class="source-badge" data-source="star"></span>
        <span id="meta-status" class="status-pill"></span>
        <span id="meta-elapsed" class="meta-text"></span>
        <span id="meta-cwd" class="meta-text"></span>
        <span class="meta-spacer"></span>
        <button id="reveal-cwd-btn" type="button">打开目录</button>
        <button id="herdr-btn" type="button" hidden>Herdr</button>
      </div>

      <div class="tabs">
        <div class="tab-group">
          <button id="tab-terminal" class="tab-btn" type="button" data-active="true">实时终端</button>
          <button id="tab-spec" class="tab-btn" type="button" data-active="false">任务规格 spec.md</button>
        </div>
        <button id="copy-btn" type="button">复制输出</button>
      </div>

      <div class="pane-wrap">
        <div id="terminal-pane" class="terminal-pane">
          <pre id="terminal-output" class="terminal-output"></pre>
          <button id="follow-btn" class="follow-btn" type="button" hidden>↓ 回到底部</button>
        </div>
        <div id="spec-pane" class="spec-pane" hidden>
          <div class="spec-section-title">任务规格 spec.md</div>
          <pre id="spec-content" class="spec-pre"></pre>
          <div class="spec-section-title">运行目录产物</div>
          <div id="artifact-list" class="artifact-list"></div>
        </div>
      </div>

      <div id="controls" class="controls" data-blocked="false">
        <div id="quick-row" class="quick-row">
          <button id="btn-yes" type="button">确认 (y)</button>
          <button id="btn-no" type="button">取消 (n)</button>
          <button id="btn-enter" type="button">Enter</button>
          <button id="btn-interrupt" type="button">Ctrl+C 中断</button>
          <button id="btn-kill" class="danger" type="button">终止</button>
        </div>
        <form id="input-form" class="input-form">
          <input
            id="input-box"
            type="text"
            placeholder="输入回复或指令，按 Enter 发送到终端…"
            autocomplete="off"
          />
          <button id="send-btn" type="submit">发送</button>
        </form>
        <div id="toast" class="toast" role="status"></div>
      </div>
    </div>

    <script>
      (function () {
        var api = window.drawerAPI;
        ${renderAnsiScriptSnippet()}
        ${renderLocalAgentDisplayScriptSnippet()}

        var expandBtn = document.getElementById("expand-btn");
        var closeBtn = document.getElementById("close-btn");
        var taskStrip = document.getElementById("task-strip");
        var metaStrip = document.getElementById("meta-strip");
        var metaAgent = document.getElementById("meta-agent");
        var metaSource = document.getElementById("meta-source");
        var metaStatus = document.getElementById("meta-status");
        var metaElapsed = document.getElementById("meta-elapsed");
        var metaCwd = document.getElementById("meta-cwd");
        var revealCwdBtn = document.getElementById("reveal-cwd-btn");
        var herdrBtn = document.getElementById("herdr-btn");
        var tabTerminal = document.getElementById("tab-terminal");
        var tabSpec = document.getElementById("tab-spec");
        var copyBtn = document.getElementById("copy-btn");
        var terminalPane = document.getElementById("terminal-pane");
        var terminalOutput = document.getElementById("terminal-output");
        var followBtn = document.getElementById("follow-btn");
        var specPane = document.getElementById("spec-pane");
        var specContent = document.getElementById("spec-content");
        var artifactList = document.getElementById("artifact-list");
        var controlsEl = document.getElementById("controls");
        var btnYes = document.getElementById("btn-yes");
        var btnNo = document.getElementById("btn-no");
        var btnEnter = document.getElementById("btn-enter");
        var btnInterrupt = document.getElementById("btn-interrupt");
        var btnKill = document.getElementById("btn-kill");
        var inputForm = document.getElementById("input-form");
        var inputBox = document.getElementById("input-box");
        var sendBtn = document.getElementById("send-btn");
        var toastEl = document.getElementById("toast");

        var snapshot = { herdrAvailable: false, herdrAppAvailable: false, agents: [], terminals: [] };
        var selectedAddress = null;
        var activeTab = "terminal";
        var autoFollow = true;
        var lastRawOutput = "";
        var lastSpecRunId = "";
        var readNonce = 0;

        function statusLabel(status) {
          if (status === "working") return "运行中";
          if (status === "blocked") return "待确认";
          if (status === "done") return "已完成";
          if (status === "idle") return "空闲";
          if (status === "exited") return "已退出";
          return "未知";
        }

        function baseName(p) {
          if (!p) return "";
          var cleaned = String(p).replace(/[\\\\/]+$/, "");
          var idx = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\\\"));
          return idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
        }

        function formatElapsed(startIso, endIso) {
          if (!startIso) return "";
          var start = Date.parse(startIso);
          if (!isFinite(start)) return "";
          var end = endIso ? Date.parse(endIso) : Date.now();
          if (!isFinite(end)) end = Date.now();
          var secs = Math.max(0, Math.floor((end - start) / 1000));
          var mins = Math.floor(secs / 60);
          var rem = secs % 60;
          return String(mins).padStart(2, "0") + ":" + String(rem).padStart(2, "0");
        }

        function showToast(msg, tone) {
          toastEl.textContent = msg || "";
          toastEl.setAttribute("data-tone", tone || "");
        }

        function visibleTasks() {
          var list = Array.isArray(snapshot.terminals) ? snapshot.terminals : [];
          var managed = list.filter(function (t) { return t && t.managedByBayclaw; });
          if (managed.length > 0) return managed;
          return list.filter(function (t) { return t && t.alive !== false; });
        }

        function findTerminal(addr) {
          var list = Array.isArray(snapshot.terminals) ? snapshot.terminals : [];
          for (var i = 0; i < list.length; i += 1) {
            if (list[i] && list[i].address === addr) return list[i];
          }
          return null;
        }

        function ensureSelected() {
          if (selectedAddress && findTerminal(selectedAddress)) return;
          if (snapshot.drawerAddress && findTerminal(snapshot.drawerAddress)) {
            selectedAddress = snapshot.drawerAddress;
            return;
          }
          var tasks = visibleTasks();
          var blocked = tasks.find(function (t) { return t.alive !== false && t.status === "blocked"; });
          var working = tasks.find(function (t) { return t.alive !== false && t.status === "working"; });
          var picked = blocked || working || tasks[0] || (snapshot.terminals && snapshot.terminals[0]) || null;
          selectedAddress = picked ? picked.address : null;
        }

        function renderTaskStrip() {
          while (taskStrip.firstChild) taskStrip.removeChild(taskStrip.firstChild);
          var tasks = visibleTasks();
          if (tasks.length === 0) {
            taskStrip.hidden = true;
            return;
          }
          taskStrip.hidden = false;
          tasks.forEach(function (t) {
            var btn = document.createElement("button");
            btn.type = "button";
            btn.className = "task-pill";
            btn.setAttribute("data-selected", t.address === selectedAddress ? "true" : "false");
            var dot = document.createElement("span");
            dot.className = "dot";
            var dotStatus = t.status;
            if (t.alive === false && typeof t.exitCode === "number" && t.exitCode !== 0) {
              dotStatus = "error";
            }
            dot.setAttribute("data-status", dotStatus || "done");
            var label = document.createElement("span");
            label.className = "pill-label";
            label.textContent = t.title || t.name || t.address;
            btn.appendChild(dot);
            btn.appendChild(label);
            btn.addEventListener("click", function () {
              selectTask(t.address);
            });
            taskStrip.appendChild(btn);
          });
        }

        function renderMetaAndControls() {
          var t = selectedAddress ? findTerminal(selectedAddress) : null;
          if (!t) {
            metaStrip.hidden = true;
            controlsEl.setAttribute("data-blocked", "false");
            btnYes.disabled = true;
            btnNo.disabled = true;
            btnEnter.disabled = true;
            btnInterrupt.disabled = true;
            btnKill.disabled = true;
            inputBox.disabled = true;
            sendBtn.disabled = true;
            return;
          }
          metaStrip.hidden = false;
          metaAgent.textContent = resolveAgentBadgeLabel(t, "Shell");
          var sourceBadge = resolveTriggerSourceBadge(t, "local");
          metaSource.textContent = sourceBadge.label;
          metaSource.setAttribute("data-source", sourceBadge.tone);
          metaStatus.textContent = statusLabel(t.status);
          metaStatus.setAttribute("data-status", t.status || "unknown");
          var elapsed = formatElapsed(t.createdAt || t.updatedAt, t.alive === false ? t.finishedAt : null);
          var extra = [];
          if (elapsed) extra.push(elapsed);
          if (typeof t.turn === "number") extra.push("轮次 " + t.turn);
          if (typeof t.exitCode === "number" && t.alive === false) extra.push("退出码 " + t.exitCode);
          metaElapsed.textContent = extra.join(" · ");
          metaCwd.textContent = t.cwd ? baseName(t.cwd) : "";
          metaCwd.title = t.cwd || "";
          revealCwdBtn.hidden = !t.cwd;
          herdrBtn.hidden = !snapshot.herdrAppAvailable;

          var alive = t.alive !== false;
          var blocked = alive && t.status === "blocked";
          controlsEl.setAttribute("data-blocked", blocked ? "true" : "false");
          btnYes.className = blocked ? "amber" : "";
          btnYes.disabled = !alive;
          btnNo.disabled = !alive;
          btnEnter.disabled = !alive;
          btnInterrupt.disabled = !alive;
          btnKill.disabled = !alive;
          inputBox.disabled = !alive;
          sendBtn.disabled = !alive;
        }

        function refreshOutput() {
          if (!api || typeof api.readOutput !== "function" || !selectedAddress) {
            renderAnsiToElement(terminalOutput, "当前未选中本机任务。");
            return;
          }
          var addr = selectedAddress;
          var nonce = ++readNonce;
          Promise.resolve(api.readOutput(addr, 300))
            .then(function (res) {
              if (nonce !== readNonce || addr !== selectedAddress) return;
              if (res && res.ok === false) {
                renderAnsiToElement(terminalOutput, res.error || "无法读取终端输出。");
                return;
              }
              var out = res && typeof res.output === "string" ? res.output : "";
              lastRawOutput = out;
              if (!out) {
                renderAnsiToElement(terminalOutput, "（终端暂无输出，等待任务写入…）");
              } else {
                renderAnsiToElement(terminalOutput, out);
              }
              if (autoFollow) {
                terminalOutput.scrollTop = terminalOutput.scrollHeight;
                followBtn.hidden = true;
              }
            })
            .catch(function (err) {
              if (nonce !== readNonce) return;
              renderAnsiToElement(terminalOutput, String(err));
            });
        }

        function refreshSpec(force) {
          var t = selectedAddress ? findTerminal(selectedAddress) : null;
          var runId = t ? (t.runId || t.name || "") : "";
          if (!runId || !api || typeof api.readSpec !== "function") {
            specContent.textContent = "该任务没有关联的本地运行规格文件（spec.md）。";
            while (artifactList.firstChild) artifactList.removeChild(artifactList.firstChild);
            return;
          }
          if (!force && runId === lastSpecRunId) return;
          lastSpecRunId = runId;
          specContent.textContent = "正在读取 spec.md…";
          Promise.resolve(api.readSpec(runId))
            .then(function (res) {
              if (!res || !res.ok) {
                specContent.textContent = (res && res.error) ? res.error : "无法读取任务规格。";
                return;
              }
              if (!res.specExists) {
                specContent.textContent = "未找到 ~/.bayclaw/runs/" + runId + "/spec.md。该任务可能未写入本地规格文件。";
              } else {
                specContent.textContent = res.specContent + (res.truncated ? "\\n\\n[内容已截断，仅展示前 64 KB]" : "");
              }
              while (artifactList.firstChild) artifactList.removeChild(artifactList.firstChild);
              var artifacts = Array.isArray(res.artifacts) ? res.artifacts : [];
              if (artifacts.length === 0) {
                var empty = document.createElement("div");
                empty.className = "empty-hint";
                empty.textContent = "暂无可展示的运行产物。";
                artifactList.appendChild(empty);
                return;
              }
              artifacts.forEach(function (item) {
                var row = document.createElement("div");
                row.className = "artifact-row";
                var name = document.createElement("span");
                name.className = "artifact-name";
                name.textContent = item.isDirectory ? item.name + "/" : item.name;
                var btn = document.createElement("button");
                btn.type = "button";
                btn.textContent = item.isDirectory ? "打开目录" : "在访达中显示";
                btn.addEventListener("click", function () {
                  if (api && typeof api.revealPath === "function") {
                    api.revealPath(item.path);
                  }
                });
                row.appendChild(name);
                row.appendChild(btn);
                artifactList.appendChild(row);
              });
            })
            .catch(function (err) {
              specContent.textContent = String(err);
            });
        }

        function setTab(nextTab) {
          activeTab = nextTab;
          var isTerm = activeTab === "terminal";
          tabTerminal.setAttribute("data-active", isTerm ? "true" : "false");
          tabSpec.setAttribute("data-active", isTerm ? "false" : "true");
          terminalPane.hidden = !isTerm;
          specPane.hidden = isTerm;
          copyBtn.hidden = !isTerm;
          if (!isTerm) refreshSpec(true);
        }

        function selectTask(address, focusIfBlocked) {
          selectedAddress = address;
          lastSpecRunId = "";
          autoFollow = true;
          renderTaskStrip();
          renderMetaAndControls();
          refreshOutput();
          if (activeTab === "spec") refreshSpec(true);
          var t = findTerminal(address);
          if (focusIfBlocked && t && t.alive !== false && t.status === "blocked") {
            inputBox.focus();
          }
        }

        function render(next) {
          document.documentElement.setAttribute("data-theme", next && next.theme === "dark" ? "dark" : "light");
          snapshot = next && typeof next === "object" ? next : snapshot;
          ensureSelected();
          renderTaskStrip();
          renderMetaAndControls();
          refreshOutput();
          if (activeTab === "spec") refreshSpec(false);
        }

        terminalOutput.addEventListener("scroll", function () {
          var distanceFromBottom =
            terminalOutput.scrollHeight - terminalOutput.scrollTop - terminalOutput.clientHeight;
          autoFollow = distanceFromBottom <= 40;
          followBtn.hidden = autoFollow;
        });

        followBtn.addEventListener("click", function () {
          autoFollow = true;
          terminalOutput.scrollTop = terminalOutput.scrollHeight;
          followBtn.hidden = true;
        });

        tabTerminal.addEventListener("click", function () { setTab("terminal"); });
        tabSpec.addEventListener("click", function () { setTab("spec"); });

        copyBtn.addEventListener("click", function () {
          if (!lastRawOutput) return;
          var plain = parseAnsiToSegments(lastRawOutput).map(function (s) { return s.text; }).join("");
          if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
            navigator.clipboard.writeText(plain).then(function () {
              showToast("已复制当前终端输出", "ok");
            }).catch(function () {
              showToast("复制失败", "error");
            });
          }
        });

        expandBtn.addEventListener("click", function () {
          if (api && typeof api.expandToMonitor === "function") {
            api.expandToMonitor(selectedAddress || undefined);
          }
        });
        closeBtn.addEventListener("click", function () {
          if (api && typeof api.close === "function") api.close();
        });
        revealCwdBtn.addEventListener("click", function () {
          var t = selectedAddress ? findTerminal(selectedAddress) : null;
          if (t && t.cwd && api && typeof api.revealPath === "function") {
            api.revealPath(t.cwd);
          }
        });
        herdrBtn.addEventListener("click", function () {
          if (selectedAddress && api && typeof api.openInHerdr === "function") {
            api.openInHerdr(selectedAddress);
          }
        });

        function handleQuickResult(promise, okText) {
          Promise.resolve(promise)
            .then(function (res) {
              if (res && res.ok === false) {
                showToast(res.error || "操作失败", "error");
              } else {
                showToast(okText, "ok");
                setTimeout(refreshOutput, 180);
              }
            })
            .catch(function (err) {
              showToast(String(err), "error");
            });
        }

        btnYes.addEventListener("click", function () {
          if (!selectedAddress || !api || typeof api.sendInput !== "function") return;
          handleQuickResult(api.sendInput(selectedAddress, "y", true), "已发送确认 (y)");
        });
        btnNo.addEventListener("click", function () {
          if (!selectedAddress || !api || typeof api.sendInput !== "function") return;
          handleQuickResult(api.sendInput(selectedAddress, "n", true), "已发送取消 (n)");
        });
        btnEnter.addEventListener("click", function () {
          if (!selectedAddress || !api || typeof api.sendKeys !== "function") return;
          handleQuickResult(api.sendKeys(selectedAddress, ["enter"]), "已发送 Enter");
        });
        btnInterrupt.addEventListener("click", function () {
          if (!selectedAddress || !api || typeof api.interrupt !== "function") return;
          handleQuickResult(api.interrupt(selectedAddress), "已发送 Ctrl+C 中断");
        });
        btnKill.addEventListener("click", function () {
          if (!selectedAddress || !api || typeof api.kill !== "function") return;
          handleQuickResult(api.kill(selectedAddress), "已终止任务");
        });

        inputForm.addEventListener("submit", function (event) {
          event.preventDefault();
          var text = inputBox.value;
          if (!selectedAddress || !text || !api || typeof api.sendInput !== "function") return;
          var t = findTerminal(selectedAddress);
          var force = Boolean(t && t.status === "blocked");
          inputBox.value = "";
          handleQuickResult(api.sendInput(selectedAddress, text, force), "已发送到终端");
        });

        setInterval(function () {
          renderMetaAndControls();
          var t = selectedAddress ? findTerminal(selectedAddress) : null;
          if (activeTab === "terminal" && t && t.alive !== false && (t.status === "working" || t.status === "blocked")) {
            refreshOutput();
          }
        }, 1200);

        if (api) {
          if (typeof api.onSnapshotChanged === "function") {
            api.onSnapshotChanged(render);
          }
          if (typeof api.onSelectTask === "function") {
            api.onSelectTask(function (addr) {
              selectTask(addr, true);
            });
          }
          if (typeof api.getSnapshot === "function") {
            Promise.resolve(api.getSnapshot()).then(render).catch(function (err) {
              showToast(String(err), "error");
            });
          }
        }
      })();
    </script>
  </body>
</html>
`;
}

/** Writes the live execution drawer HTML to a private file and returns its path. */
export async function writeDrawerPageFile(directory: string): Promise<string> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const filePath = join(directory, FILE_NAME);
  await writeFile(filePath, renderDrawerPageHtml(), {
    encoding: "utf8",
    mode: 0o600,
  });
  return filePath;
}
