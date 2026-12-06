import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { renderAnsiScriptSnippet } from "./ansi-renderer";
import { renderLocalAgentDisplayScriptSnippet } from "./local-agent-display";

export type {
  MonitorAgentPill,
  MonitorSnapshot,
  MonitorTerminalView,
} from "../shared/types";

const FILE_NAME = "bayclaw-shell-monitor.html";

/**
 * Layer 3 — Fullscreen「本机执行中心 · Local Agents」.
 * Talks only to `window.monitorAPI`, loads no remote assets, and writes all
 * terminal output, spec text, paths, and metadata strictly via `textContent`.
 */
export function renderMonitorPageHtml(): string {
  return `<!doctype html>
<html lang="zh-Hans">
  <head>
    <meta charset="utf-8" />
    <meta
      http-equiv="Content-Security-Policy"
      content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'"
    />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>本机执行中心 · Local Agents</title>
    <style>
      :root {
        color-scheme: dark;
        --bg: #10282b;
        --panel: #163438;
        --panel-2: #122e32;
        --border: #28494d;
        --text: #edefe7;
        --muted: #9cb5b2;
        --accent: #f4ad82;
        --working: #87d8cd;
        --blocked: #f4ad82;
        --done: #9cb5b2;
        --idle: #6f8f8c;
        --error: #f88989;
      }
      * { box-sizing: border-box; }
      html, body {
        margin: 0;
        padding: 0;
        height: 100vh;
        overflow: hidden;
        background: var(--bg);
        color: var(--text);
        font: 13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      }
      .app {
        display: flex;
        flex-direction: column;
        height: 100vh;
      }
      header {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 8px 12px;
        padding: 12px 16px;
        border-bottom: 1px solid var(--border);
        background: var(--panel);
        flex: 0 0 auto;
      }
      h1 {
        margin: 0;
        font-size: 15px;
        font-weight: 600;
        white-space: nowrap;
      }
      .pill-row {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 6px;
      }
      .pill {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 3px 9px;
        border: 1px solid var(--border);
        border-radius: 999px;
        color: var(--muted);
        background: var(--panel-2);
        font-size: 11px;
        white-space: nowrap;
      }
      .pill::before {
        content: "";
        width: 6px;
        height: 6px;
        border-radius: 50%;
        background: var(--idle);
      }
      .pill[data-ok="true"]::before { background: var(--working); }
      .pill[data-ok="false"]::before { background: var(--blocked); }
      .spacer { flex: 1; }
      button {
        border: 1px solid var(--border);
        border-radius: 7px;
        background: #1b3d42;
        color: var(--text);
        font: 12px/1.2 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        padding: 5px 10px;
        cursor: pointer;
        white-space: nowrap;
      }
      button:hover { background: #224a50; }
      button:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
      button:disabled { opacity: 0.45; cursor: default; }
      button.primary {
        border-color: var(--accent);
        background: rgba(244, 173, 130, 0.22);
        color: #ffe3d1;
        font-weight: 600;
      }
      button.primary:hover { background: rgba(244, 173, 130, 0.32); }
      button.amber {
        border-color: var(--accent);
        background: rgba(244, 173, 130, 0.24);
        color: #ffe3d1;
        font-weight: 600;
      }
      button.amber:hover { background: rgba(244, 173, 130, 0.34); }
      button.danger {
        border-color: #6f3535;
        background: #361c1f;
        color: #fbb4b4;
      }
      button.danger:hover { background: #462327; }
      .dispatch-panel {
        border-bottom: 1px solid var(--border);
        background: var(--panel-2);
        padding: 12px 16px;
        flex: 0 0 auto;
      }
      .dispatch-panel[hidden] { display: none; }
      .dispatch-grid {
        display: grid;
        grid-template-columns: 180px 1fr 1fr;
        gap: 8px 10px;
        margin-bottom: 8px;
      }
      .field {
        display: flex;
        flex-direction: column;
        gap: 4px;
      }
      .field label {
        font-size: 11px;
        color: var(--muted);
      }
      input, select, textarea {
        border: 1px solid var(--border);
        border-radius: 7px;
        background: #0d2225;
        color: var(--text);
        font: 12px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        padding: 6px 9px;
      }
      input:focus, select:focus, textarea:focus {
        outline: none;
        border-color: var(--accent);
      }
      textarea {
        resize: vertical;
        min-height: 58px;
      }
      .dispatch-actions {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        margin-top: 8px;
      }
      .dispatch-note {
        font-size: 11px;
        color: var(--muted);
      }
      .dispatch-note[data-tone="error"] { color: var(--error); }
      .dispatch-note[data-tone="ok"] { color: var(--working); }
      main {
        display: grid;
        grid-template-columns: minmax(320px, 38%) 1fr;
        gap: 12px;
        padding: 12px 16px 14px;
        flex: 1;
        min-height: 0;
      }
      section {
        min-width: 0;
        min-height: 0;
        border: 1px solid var(--border);
        border-radius: 10px;
        background: var(--panel);
        overflow: hidden;
        display: flex;
        flex-direction: column;
      }
      .list-toolbar {
        display: flex;
        flex-direction: column;
        gap: 8px;
        padding: 10px 12px;
        border-bottom: 1px solid var(--border);
        background: var(--panel-2);
        flex: 0 0 auto;
      }
      .segmented {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 4px;
        padding: 3px;
        border-radius: 8px;
        border: 1px solid var(--border);
        background: #0d2225;
      }
      .seg-btn {
        border: none;
        background: transparent;
        color: var(--muted);
        padding: 5px 8px;
        border-radius: 6px;
        font-size: 12px;
        font-weight: 500;
      }
      .seg-btn:hover { background: rgba(255, 255, 255, 0.04); color: var(--text); }
      .seg-btn[data-active="true"] {
        background: #1e464b;
        color: var(--text);
        font-weight: 600;
      }
      .filter-row {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 5px;
      }
      .chip {
        padding: 3px 8px;
        border-radius: 999px;
        font-size: 11px;
        background: #143034;
        color: var(--muted);
      }
      .chip[data-active="true"] {
        border-color: rgba(135, 216, 205, 0.55);
        background: #1e464b;
        color: var(--text);
      }
      .search-input {
        width: 100%;
        height: 28px;
        padding: 0 9px;
        font-size: 12px;
      }
      .terminals {
        flex: 1;
        min-height: 0;
        overflow-y: auto;
      }
      .terminal-row {
        display: grid;
        grid-template-columns: 1fr auto;
        gap: 8px;
        padding: 10px 12px;
        border-bottom: 1px solid #1e3c40;
        cursor: pointer;
        position: relative;
      }
      .terminal-row:hover { background: #1a3d42; }
      .terminal-row[data-selected="true"] { background: #1f484e; }
      .terminal-row[data-child="true"] {
        padding-left: 28px;
      }
      .terminal-row[data-child="true"]::before {
        content: "";
        position: absolute;
        left: 14px;
        top: 0;
        bottom: 50%;
        width: 9px;
        border-left: 1px solid #355e63;
        border-bottom: 1px solid #355e63;
        border-bottom-left-radius: 4px;
      }
      .terminal-main { min-width: 0; }
      .terminal-title {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 5px 6px;
        font-weight: 600;
        overflow: hidden;
      }
      .terminal-name {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        max-width: 100%;
      }
      .agent-badge {
        display: inline-flex;
        align-items: center;
        padding: 1px 7px;
        border-radius: 999px;
        border: 1px solid rgba(135, 216, 205, 0.35);
        background: rgba(135, 216, 205, 0.14);
        color: var(--working);
        font-size: 10.5px;
        font-weight: 600;
        white-space: nowrap;
        flex: 0 0 auto;
      }
      .source-badge {
        display: inline-flex;
        align-items: center;
        padding: 1px 7px;
        border-radius: 999px;
        border: 1px solid var(--border);
        background: rgba(156, 181, 178, 0.12);
        color: var(--text);
        font-size: 10.5px;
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
      .status-pill {
        display: inline-flex;
        align-items: center;
        padding: 1px 7px;
        border-radius: 999px;
        border: 1px solid var(--border);
        font-size: 10.5px;
        font-weight: 500;
        color: var(--muted);
        white-space: nowrap;
        flex: 0 0 auto;
      }
      .status-pill[data-status="working"] { border-color: rgba(135, 216, 205, 0.4); color: var(--working); background: rgba(135, 216, 205, 0.1); }
      .status-pill[data-status="blocked"] { border-color: rgba(244, 173, 130, 0.5); color: var(--blocked); background: rgba(244, 173, 130, 0.14); }
      .status-pill[data-status="done"] { border-color: var(--border); color: #c7dad7; }
      .status-pill[data-status="idle"] { border-color: var(--border); color: var(--muted); }
      .status-pill[data-status="exited"] { border-color: #6f3535; color: #fbb4b4; }
      .terminal-meta {
        margin-top: 3px;
        color: var(--muted);
        font-size: 11px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .terminal-actions {
        display: flex;
        align-items: center;
        gap: 4px;
        flex-wrap: wrap;
        justify-content: flex-end;
      }
      .terminal-actions button {
        padding: 3px 7px;
        font-size: 11px;
      }
      .empty-state {
        padding: 28px 18px;
        text-align: center;
        color: var(--muted);
        line-height: 1.7;
      }
      .empty-title {
        color: var(--text);
        font-weight: 600;
        margin-bottom: 6px;
      }
      .empty-actions {
        display: flex;
        flex-wrap: wrap;
        justify-content: center;
        gap: 8px;
        margin-top: 12px;
      }
      .workspace-head {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 8px;
        padding: 10px 14px;
        border-bottom: 1px solid var(--border);
        background: var(--panel-2);
        flex: 0 0 auto;
      }
      .ws-title-block {
        min-width: 0;
        flex: 1;
      }
      .ws-title-row {
        display: flex;
        align-items: center;
        gap: 8px;
        min-width: 0;
      }
      .ws-title {
        font-size: 14px;
        font-weight: 600;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .ws-sub {
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 11px;
        color: var(--muted);
        margin-top: 2px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .ws-actions {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-wrap: wrap;
      }
      .tabs-bar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 0 14px;
        border-bottom: 1px solid var(--border);
        background: var(--panel);
        flex: 0 0 auto;
      }
      .tab-buttons {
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
        padding: 9px 11px;
        font-size: 12px;
      }
      .tab-btn:hover { background: transparent; color: var(--text); }
      .tab-btn[data-active="true"] {
        color: var(--text);
        border-bottom-color: var(--accent);
        font-weight: 600;
      }
      .tab-tools {
        display: flex;
        align-items: center;
        gap: 6px;
      }
      .tab-tools select {
        height: 25px;
        padding: 0 6px;
        font-size: 11px;
      }
      .tab-body {
        position: relative;
        flex: 1;
        min-height: 0;
        display: flex;
        flex-direction: column;
      }
      .pane {
        position: relative;
        flex: 1;
        min-height: 0;
        display: flex;
        flex-direction: column;
      }
      .pane[hidden] { display: none; }
      .terminal-screen {
        flex: 1;
        min-height: 0;
        margin: 0;
        padding: 12px 14px;
        overflow: auto;
        background: #0b1e21;
        color: var(--text);
        font: 12px/1.55 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        white-space: pre-wrap;
        word-break: break-word;
      }
      .follow-btn {
        position: absolute;
        right: 16px;
        bottom: 14px;
        border-color: rgba(135, 216, 205, 0.55);
        background: rgba(22, 52, 56, 0.94);
        color: #d6f7f2;
        border-radius: 999px;
        padding: 4px 10px;
      }
      .send-bar {
        flex: 0 0 auto;
        border-top: 1px solid var(--border);
        background: var(--panel);
        padding: 8px 12px 10px;
        display: flex;
        flex-direction: column;
        gap: 7px;
      }
      .send-bar[data-blocked="true"] {
        background: #2b2219;
        border-top-color: #8c5a37;
      }
      .quick-keys {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 6px;
      }
      .send-form {
        display: flex;
        align-items: center;
        gap: 6px;
      }
      .send-form input {
        flex: 1;
        min-width: 0;
        height: 30px;
      }
      .scroll-pane {
        flex: 1;
        min-height: 0;
        overflow: auto;
        padding: 14px;
        background: #0d2225;
      }
      .spec-pre {
        margin: 0 0 14px;
        padding: 12px;
        border: 1px solid var(--border);
        border-radius: 8px;
        background: var(--panel-2);
        font: 12px/1.55 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        white-space: pre-wrap;
        word-break: break-word;
      }
      .artifact-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 8px 10px;
        margin-bottom: 6px;
        border: 1px solid var(--border);
        border-radius: 7px;
        background: var(--panel);
      }
      .artifact-name {
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 12px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .detail-table {
        width: 100%;
        border-collapse: collapse;
        font-size: 12px;
      }
      .detail-table th, .detail-table td {
        padding: 7px 10px;
        border-bottom: 1px solid #1e3c40;
        text-align: left;
        vertical-align: top;
      }
      .detail-table th {
        width: 130px;
        color: var(--muted);
        font-weight: 500;
      }
      .detail-table td {
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        word-break: break-all;
      }
      .note-bar {
        padding: 4px 16px 6px;
        font-size: 11px;
        color: var(--muted);
        min-height: 22px;
        flex: 0 0 auto;
      }
      .note-bar[data-tone="error"] { color: var(--error); }
      .note-bar[data-tone="ok"] { color: var(--working); }
      @media (max-width: 900px) {
        .dispatch-grid { grid-template-columns: 1fr; }
        main { grid-template-columns: 1fr; }
      }
    </style>
  </head>
  <body>
    <div class="app">
      <header>
        <h1>本机执行中心 · Local Agents</h1>
        <span id="herdr-pill" class="pill" data-ok="false">herdr-core 检测中</span>
        <div id="agent-pills" class="pill-row"></div>
        <span class="spacer"></span>
        <button id="toggle-dispatch-btn" class="primary" type="button">+ 发起任务</button>
        <button id="self-check-btn" type="button">自检 hc</button>
        <button id="refresh-btn" type="button">刷新</button>
      </header>

      <div id="dispatch-panel" class="dispatch-panel" hidden>
        <form id="dispatch-form">
          <div class="dispatch-grid">
            <div class="field">
              <label for="dispatch-agent">执行 Agent</label>
              <select id="dispatch-agent"></select>
            </div>
            <div class="field">
              <label for="dispatch-title">任务标题</label>
              <input id="dispatch-title" type="text" placeholder="例如：整理项目接口文档" />
            </div>
            <div class="field">
              <label for="dispatch-cwd">工作目录（可选，默认用户主目录）</label>
              <input id="dispatch-cwd" type="text" placeholder="/Users/..." />
            </div>
          </div>
          <div class="field">
            <label for="dispatch-prompt">任务指令 Prompt</label>
            <textarea id="dispatch-prompt" placeholder="输入清晰的任务目标与约束…"></textarea>
          </div>
          <div class="dispatch-actions">
            <span id="dispatch-note" class="dispatch-note"></span>
            <div>
              <button id="dispatch-cancel-btn" type="button">取消</button>
              <button id="dispatch-submit-btn" class="primary" type="submit">启动执行</button>
            </div>
          </div>
        </form>
      </div>

      <main>
        <section>
          <div class="list-toolbar">
            <div class="segmented">
              <button id="scope-managed" class="seg-btn" type="button" data-active="true">星舵派发 (0)</button>
              <button id="scope-all" class="seg-btn" type="button" data-active="false">全部终端 (0)</button>
            </div>
            <div class="filter-row">
              <button class="chip" type="button" data-filter="all" data-active="true">全部</button>
              <button class="chip" type="button" data-filter="working" data-active="false">运行中</button>
              <button class="chip" type="button" data-filter="blocked" data-active="false">待确认</button>
              <button class="chip" type="button" data-filter="completed" data-active="false">已完成</button>
            </div>
            <input id="search-input" class="search-input" type="search" placeholder="搜索任务名、Agent、目录…" />
          </div>
          <div id="terminal-list" class="terminals"></div>
        </section>

        <section>
          <div id="workspace-head" class="workspace-head">
            <div class="ws-title-block">
              <div class="ws-title-row">
                <span id="ws-agent" class="agent-badge" hidden></span>
                <span id="ws-source" class="source-badge" data-source="star" hidden></span>
                <span id="ws-title" class="ws-title">请选择一个本机任务</span>
                <span id="ws-status" class="status-pill" hidden></span>
              </div>
              <div id="ws-sub" class="ws-sub">左侧选择任务后可查看实时终端输出、任务规格与详情</div>
            </div>
            <div class="ws-actions">
              <button id="ws-reveal-cwd" type="button" hidden>打开目录</button>
              <button id="ws-herdr" type="button" hidden>在 Herdr 中打开</button>
              <button id="ws-interrupt" type="button" hidden>中断</button>
              <button id="ws-kill" class="danger" type="button" hidden>终止</button>
              <button id="ws-remove" type="button" hidden>清除记录</button>
            </div>
          </div>

          <div class="tabs-bar">
            <div class="tab-buttons">
              <button id="tab-terminal" class="tab-btn" type="button" data-active="true">实时终端</button>
              <button id="tab-spec" class="tab-btn" type="button" data-active="false">任务规格与产物</button>
              <button id="tab-detail" class="tab-btn" type="button" data-active="false">任务详情</button>
            </div>
            <div class="tab-tools" id="terminal-tools">
              <select id="lines-select" aria-label="输出行数">
                <option value="200">200 行</option>
                <option value="500" selected>500 行</option>
                <option value="1000">1000 行</option>
              </select>
              <button id="copy-output-btn" type="button">复制输出</button>
            </div>
          </div>

          <div class="tab-body">
            <div id="pane-terminal" class="pane">
              <pre id="output-screen" class="terminal-screen"></pre>
              <button id="follow-btn" class="follow-btn" type="button" hidden>↓ 回到底部</button>
              <div id="send-bar" class="send-bar" data-blocked="false">
                <div class="quick-keys">
                  <button id="qk-yes" type="button">确认 y</button>
                  <button id="qk-no" type="button">取消 n</button>
                  <button id="qk-enter" type="button">Enter</button>
                  <button id="qk-esc" type="button">Esc</button>
                  <button id="qk-ctrlc" type="button">Ctrl+C</button>
                </div>
                <form id="send-form" class="send-form">
                  <input id="send-input" type="text" placeholder="向终端发送回复或指令（hc send）…" autocomplete="off" />
                  <button id="send-submit" type="submit">发送</button>
                </form>
              </div>
            </div>

            <div id="pane-spec" class="pane" hidden>
              <div class="scroll-pane">
                <pre id="spec-pre" class="spec-pre"></pre>
                <div id="artifact-list"></div>
              </div>
            </div>

            <div id="pane-detail" class="pane" hidden>
              <div class="scroll-pane">
                <table class="detail-table">
                  <tbody id="detail-tbody"></tbody>
                </table>
              </div>
            </div>
          </div>
        </section>
      </main>

      <div id="note-bar" class="note-bar" role="status"></div>
    </div>

    <script>
      (function () {
        var api = window.monitorAPI;
        ${renderAnsiScriptSnippet()}
        ${renderLocalAgentDisplayScriptSnippet()}

        var herdrPill = document.getElementById("herdr-pill");
        var agentPills = document.getElementById("agent-pills");
        var toggleDispatchBtn = document.getElementById("toggle-dispatch-btn");
        var selfCheckBtn = document.getElementById("self-check-btn");
        var refreshButton = document.getElementById("refresh-btn");
        var dispatchPanel = document.getElementById("dispatch-panel");
        var dispatchForm = document.getElementById("dispatch-form");
        var dispatchAgent = document.getElementById("dispatch-agent");
        var dispatchTitle = document.getElementById("dispatch-title");
        var dispatchCwd = document.getElementById("dispatch-cwd");
        var dispatchPrompt = document.getElementById("dispatch-prompt");
        var dispatchNote = document.getElementById("dispatch-note");
        var dispatchCancelBtn = document.getElementById("dispatch-cancel-btn");
        var dispatchSubmitBtn = document.getElementById("dispatch-submit-btn");

        var scopeManagedBtn = document.getElementById("scope-managed");
        var scopeAllBtn = document.getElementById("scope-all");
        var filterChips = Array.prototype.slice.call(document.querySelectorAll(".chip[data-filter]"));
        var searchInput = document.getElementById("search-input");
        var terminalList = document.getElementById("terminal-list");

        var wsAgent = document.getElementById("ws-agent");
        var wsSource = document.getElementById("ws-source");
        var wsTitle = document.getElementById("ws-title");
        var wsStatus = document.getElementById("ws-status");
        var wsSub = document.getElementById("ws-sub");
        var wsRevealCwd = document.getElementById("ws-reveal-cwd");
        var wsHerdr = document.getElementById("ws-herdr");
        var wsInterrupt = document.getElementById("ws-interrupt");
        var wsKill = document.getElementById("ws-kill");
        var wsRemove = document.getElementById("ws-remove");

        var tabTerminal = document.getElementById("tab-terminal");
        var tabSpec = document.getElementById("tab-spec");
        var tabDetail = document.getElementById("tab-detail");
        var terminalTools = document.getElementById("terminal-tools");
        var linesSelect = document.getElementById("lines-select");
        var copyOutputBtn = document.getElementById("copy-output-btn");
        var paneTerminal = document.getElementById("pane-terminal");
        var paneSpec = document.getElementById("pane-spec");
        var paneDetail = document.getElementById("pane-detail");
        var outputScreen = document.getElementById("output-screen");
        var followBtn = document.getElementById("follow-btn");
        var sendBar = document.getElementById("send-bar");
        var qkYes = document.getElementById("qk-yes");
        var qkNo = document.getElementById("qk-no");
        var qkEnter = document.getElementById("qk-enter");
        var qkEsc = document.getElementById("qk-esc");
        var qkCtrlC = document.getElementById("qk-ctrlc");
        var sendForm = document.getElementById("send-form");
        var sendInput = document.getElementById("send-input");
        var sendSubmit = document.getElementById("send-submit");
        var specPre = document.getElementById("spec-pre");
        var artifactList = document.getElementById("artifact-list");
        var detailTbody = document.getElementById("detail-tbody");
        var noteBar = document.getElementById("note-bar");

        var snapshot = { herdrAvailable: false, herdrAppAvailable: false, agents: [], terminals: [] };
        var scopeMode = "managed";
        var statusFilter = "all";
        var searchQuery = "";
        var selectedAddress = null;
        var selectedName = "";
        var activeTab = "terminal";
        var autoFollow = true;
        var lastRawOutput = "";
        var lastSpecRunId = "";
        var readNonce = 0;

        function setNote(text, tone) {
          noteBar.textContent = text || "";
          noteBar.setAttribute("data-tone", tone || "");
        }

        function statusLabel(status) {
          if (status === "working") return "运行中 working";
          if (status === "blocked") return "待确认 blocked";
          if (status === "done") return "已完成 done";
          if (status === "idle") return "空闲 idle";
          if (status === "exited") return "已退出 exited";
          return "未知 unknown";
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

        function makeActionButton(label, disabled, onClick) {
          var btn = document.createElement("button");
          btn.type = "button";
          btn.textContent = label;
          btn.disabled = !!disabled;
          btn.addEventListener("click", function (event) {
            event.stopPropagation();
            onClick();
          });
          return btn;
        }

        function findTerminal(addr) {
          var list = Array.isArray(snapshot.terminals) ? snapshot.terminals : [];
          for (var i = 0; i < list.length; i += 1) {
            if (list[i] && list[i].address === addr) return list[i];
          }
          return null;
        }

        function renderHerdr(state) {
          var ok = !!(state && state.herdrAvailable);
          herdrPill.setAttribute("data-ok", ok ? "true" : "false");
          if (ok) {
            var ver = state.hcVersion ? " · " + state.hcVersion : "";
            herdrPill.textContent = "herdr-core 已连接" + ver;
          } else {
            herdrPill.textContent = "herdr-core 未连接";
          }
        }

        function renderAgents(agents) {
          while (agentPills.firstChild) agentPills.removeChild(agentPills.firstChild);
          var list = Array.isArray(agents) ? agents : [];
          list.forEach(function (agent) {
            var pill = document.createElement("span");
            pill.className = "pill";
            pill.setAttribute("data-ok", agent.available ? "true" : "false");
            pill.textContent = agent.label || agent.id;
            var tipParts = [];
            if (agent.binaryPath) tipParts.push("路径: " + agent.binaryPath);
            if (Array.isArray(agent.capabilities) && agent.capabilities.length > 0) {
              tipParts.push("能力: " + agent.capabilities.join(", "));
            }
            if (agent.hint) tipParts.push(agent.hint);
            if (tipParts.length > 0) pill.title = tipParts.join("\\n");
            agentPills.appendChild(pill);
          });

          var prevVal = dispatchAgent.value;
          while (dispatchAgent.firstChild) dispatchAgent.removeChild(dispatchAgent.firstChild);
          var availableAgents = list.filter(function (a) { return a && a.available; });
          availableAgents.forEach(function (a) {
            var opt = document.createElement("option");
            opt.value = a.id;
            opt.textContent = a.label || a.id;
            dispatchAgent.appendChild(opt);
          });
          var selfOpt = document.createElement("option");
          selfOpt.value = "self-check";
          selfOpt.textContent = "hc 连通性自检";
          dispatchAgent.appendChild(selfOpt);
          if (prevVal) dispatchAgent.value = prevVal;
        }

        function orderWithHierarchy(items) {
          var byKey = {};
          items.forEach(function (item) {
            if (item.address) byKey[item.address] = item;
            if (item.runId) byKey[item.runId] = item;
            if (item.name) byKey[item.name] = item;
          });
          var childrenByParentAddr = {};
          var roots = [];
          items.forEach(function (item) {
            var parentObj = item.parent ? byKey[item.parent] : null;
            if (parentObj && parentObj.address !== item.address) {
              if (!childrenByParentAddr[parentObj.address]) {
                childrenByParentAddr[parentObj.address] = [];
              }
              childrenByParentAddr[parentObj.address].push(item);
            } else {
              roots.push(item);
            }
          });
          var ordered = [];
          var visited = {};
          function visit(node, isChild) {
            if (!node || visited[node.address]) return;
            visited[node.address] = true;
            ordered.push({ terminal: node, isChild: isChild });
            var kids = childrenByParentAddr[node.address] || [];
            kids.forEach(function (k) { visit(k, true); });
          }
          roots.forEach(function (r) { visit(r, false); });
          items.forEach(function (item) { visit(item, false); });
          return ordered;
        }

        function readOutput(address, name) {
          if (!address || !api || typeof api.readOutput !== "function") return;
          selectedName = name || address;
          var lines = parseInt(linesSelect.value, 10) || 500;
          var nonce = ++readNonce;
          Promise.resolve(api.readOutput(address, lines))
            .then(function (result) {
              if (nonce !== readNonce || address !== selectedAddress) return;
              var text = "";
              if (typeof result === "string") {
                text = result;
              } else if (result && typeof result === "object" && typeof result.output === "string") {
                text = result.output;
              }
              lastRawOutput = text;
              if (!text) {
                renderAnsiToElement(outputScreen, "（终端暂无输出，等待写入…）");
              } else {
                renderAnsiToElement(outputScreen, text);
              }
              if (autoFollow) {
                outputScreen.scrollTop = outputScreen.scrollHeight;
                followBtn.hidden = true;
              }
            })
            .catch(function (error) {
              if (nonce !== readNonce) return;
              renderAnsiToElement(outputScreen, String(error));
            });
        }

        function renderSpecTab(force) {
          var t = selectedAddress ? findTerminal(selectedAddress) : null;
          var runId = t ? (t.runId || t.name || "") : "";
          if (!runId || !api || typeof api.readSpec !== "function") {
            specPre.textContent = "未选中任务或该任务未关联本地 spec.md。";
            while (artifactList.firstChild) artifactList.removeChild(artifactList.firstChild);
            return;
          }
          if (!force && runId === lastSpecRunId) return;
          lastSpecRunId = runId;
          specPre.textContent = "正在加载 ~/.bayclaw/runs/" + runId + "/spec.md …";
          Promise.resolve(api.readSpec(runId))
            .then(function (res) {
              if (!res || !res.ok) {
                specPre.textContent = (res && res.error) ? res.error : "无法读取任务规格。";
                return;
              }
              specPre.textContent = res.specExists
                ? res.specContent + (res.truncated ? "\\n\\n[内容已截断，仅展示前 64 KB]" : "")
                : "未找到本地规格文件：" + res.specPath;
              while (artifactList.firstChild) artifactList.removeChild(artifactList.firstChild);
              var artifacts = Array.isArray(res.artifacts) ? res.artifacts : [];
              if (artifacts.length === 0) {
                var hint = document.createElement("div");
                hint.className = "empty-state";
                hint.textContent = "该运行目录暂无产物文件。";
                artifactList.appendChild(hint);
                return;
              }
              artifacts.forEach(function (item) {
                var row = document.createElement("div");
                row.className = "artifact-row";
                var nameEl = document.createElement("span");
                nameEl.className = "artifact-name";
                nameEl.textContent = item.isDirectory ? item.name + "/" : item.name;
                var btn = document.createElement("button");
                btn.type = "button";
                btn.textContent = item.isDirectory ? "打开目录" : "在访达中显示";
                btn.addEventListener("click", function () {
                  if (api && typeof api.revealPath === "function") api.revealPath(item.path);
                });
                row.appendChild(nameEl);
                row.appendChild(btn);
                artifactList.appendChild(row);
              });
            })
            .catch(function (err) {
              specPre.textContent = String(err);
            });
        }

        function renderDetailTab() {
          while (detailTbody.firstChild) detailTbody.removeChild(detailTbody.firstChild);
          var t = selectedAddress ? findTerminal(selectedAddress) : null;
          if (!t) return;
          var sourceBadge = resolveTriggerSourceBadge(t, "local");
          var rows = [
            ["address", t.address],
            ["name", t.name],
            ["title", t.title || ""],
            ["agent", resolveAgentBadgeLabel(t, "Shell")],
            ["agentId", t.agentId || ""],
            ["source", sourceBadge.label],
            ["status", t.status],
            ["exitCode", t.exitCode !== undefined && t.exitCode !== null ? String(t.exitCode) : ""],
            ["turn", typeof t.turn === "number" ? String(t.turn) : ""],
            ["parent", t.parent || ""],
            ["cwd", t.cwd || ""],
            ["command", t.command || ""],
            ["createdAt", t.createdAt || ""],
            ["updatedAt", t.updatedAt || ""],
            ["finishedAt", t.finishedAt || ""],
            ["labels", t.labels ? JSON.stringify(t.labels) : ""]
          ];
          rows.forEach(function (pair) {
            var tr = document.createElement("tr");
            var th = document.createElement("th");
            th.textContent = pair[0];
            var td = document.createElement("td");
            td.textContent = pair[1] || "—";
            tr.appendChild(th);
            tr.appendChild(td);
            detailTbody.appendChild(tr);
          });
        }

        function renderWorkspaceHeader() {
          var t = selectedAddress ? findTerminal(selectedAddress) : null;
          if (!t) {
            wsAgent.hidden = true;
            wsSource.hidden = true;
            wsTitle.textContent = "请选择一个本机任务";
            wsStatus.hidden = true;
            wsSub.textContent = "左侧选择任务后可查看实时终端输出、任务规格与详情";
            wsRevealCwd.hidden = true;
            wsHerdr.hidden = true;
            wsInterrupt.hidden = true;
            wsKill.hidden = true;
            wsRemove.hidden = true;
            sendBar.setAttribute("data-blocked", "false");
            qkYes.disabled = true;
            qkNo.disabled = true;
            qkEnter.disabled = true;
            qkEsc.disabled = true;
            qkCtrlC.disabled = true;
            sendInput.disabled = true;
            sendSubmit.disabled = true;
            return;
          }
          var agentLabel = resolveAgentBadgeLabel(t, "Shell");
          var sourceBadge = resolveTriggerSourceBadge(t, "local");
          wsAgent.hidden = false;
          wsAgent.textContent = agentLabel;
          wsSource.hidden = false;
          wsSource.textContent = sourceBadge.label;
          wsSource.setAttribute("data-source", sourceBadge.tone);
          wsTitle.textContent = t.title || t.name || t.address;
          wsStatus.hidden = false;
          wsStatus.textContent = statusLabel(t.status);
          wsStatus.setAttribute("data-status", t.status || "unknown");
          var meta = [t.address, agentLabel, sourceBadge.label];
          var elapsed = formatElapsed(t.createdAt || t.updatedAt, t.alive === false ? t.finishedAt : null);
          if (elapsed) meta.push("耗时 " + elapsed);
          if (t.cwd) meta.push(t.cwd);
          wsSub.textContent = meta.join(" · ");

          var alive = t.alive !== false;
          wsRevealCwd.hidden = !t.cwd;
          wsHerdr.hidden = !snapshot.herdrAppAvailable;
          wsInterrupt.hidden = !alive;
          wsKill.hidden = !alive;
          wsRemove.hidden = alive;

          var blocked = alive && t.status === "blocked";
          sendBar.setAttribute("data-blocked", blocked ? "true" : "false");
          qkYes.className = blocked ? "amber" : "";
          qkYes.disabled = !alive;
          qkNo.disabled = !alive;
          qkEnter.disabled = !alive;
          qkEsc.disabled = !alive;
          qkCtrlC.disabled = !alive;
          sendInput.disabled = !alive;
          sendSubmit.disabled = !alive;
        }

        function renderTerminals(terminals, herdrAppAvailable) {
          var list = Array.isArray(terminals) ? terminals : [];
          var managedAll = list.filter(function (t) { return t && t.managedByBayclaw; });
          scopeManagedBtn.textContent = "星舵派发 (" + managedAll.length + ")";
          scopeAllBtn.textContent = "全部终端 (" + list.length + ")";

          var scoped = scopeMode === "managed" ? managedAll : list;
          var q = searchQuery.trim().toLowerCase();
          var filtered = scoped.filter(function (t) {
            if (!t) return false;
            if (statusFilter === "working" && !(t.alive !== false && t.status === "working")) return false;
            if (statusFilter === "blocked" && !(t.alive !== false && t.status === "blocked")) return false;
            if (statusFilter === "completed" && !(t.alive === false || t.status === "done" || t.status === "exited")) return false;
            if (q) {
              var resolvedAgent = resolveAgentBadgeLabel(t, "Shell");
              var resolvedSource = resolveTriggerSourceBadge(t, "local").label;
              var hay = [t.title, t.name, t.address, t.agentId, resolvedAgent, resolvedSource, t.cwd, t.command].join(" ").toLowerCase();
              if (hay.indexOf(q) === -1) return false;
            }
            return true;
          });

          while (terminalList.firstChild) terminalList.removeChild(terminalList.firstChild);

          if (filtered.length === 0) {
            var empty = document.createElement("div");
            empty.className = "empty-state";
            var title = document.createElement("div");
            title.className = "empty-title";
            title.textContent = "当前没有本机 Agent 任务";
            var desc = document.createElement("div");
            desc.textContent = scopeMode === "managed"
              ? "当星舵（Star）通过 hc 派发本机任务，或点击右上角「+ 发起任务」后，这里会实时展示执行进度与终端流。"
              : "当前筛选条件下未匹配到本机 hc 终端。";
            empty.appendChild(title);
            empty.appendChild(desc);

            var emptyActions = document.createElement("div");
            emptyActions.className = "empty-actions";
            emptyActions.appendChild(makeActionButton("运行连通性自检", false, runSelfCheck));
            if (scopeMode === "managed" && list.length > 0) {
              emptyActions.appendChild(
                makeActionButton("查看全部本机终端 (" + list.length + ")", false, function () {
                  setScope("all");
                })
              );
            }
            empty.appendChild(emptyActions);
            terminalList.appendChild(empty);
            return;
          }

          var ordered = orderWithHierarchy(filtered);
          ordered.forEach(function (entry) {
            var terminal = entry.terminal;
            var row = document.createElement("div");
            row.className = "terminal-row";
            row.setAttribute("data-selected", terminal.address === selectedAddress ? "true" : "false");
            if (entry.isChild) row.setAttribute("data-child", "true");

            var main = document.createElement("div");
            main.className = "terminal-main";

            var title = document.createElement("div");
            title.className = "terminal-title";
            var rowAgentLabel = resolveAgentBadgeLabel(terminal, "Shell");
            var rowSourceBadge = resolveTriggerSourceBadge(terminal, "local");
            var agentEl = document.createElement("span");
            agentEl.className = "agent-badge";
            agentEl.textContent = rowAgentLabel;
            var sourceEl = document.createElement("span");
            sourceEl.className = "source-badge";
            sourceEl.setAttribute("data-source", rowSourceBadge.tone);
            sourceEl.textContent = rowSourceBadge.label;
            var name = document.createElement("span");
            name.className = "terminal-name";
            name.textContent = terminal.title || terminal.name || terminal.address;
            var status = terminal.status || "unknown";
            var pill = document.createElement("span");
            pill.className = "status-pill";
            pill.setAttribute("data-status", status);
            pill.textContent = statusLabel(status);
            title.appendChild(agentEl);
            title.appendChild(sourceEl);
            title.appendChild(name);
            title.appendChild(pill);

            var meta = document.createElement("div");
            meta.className = "terminal-meta";
            var parts = [];
            parts.push(rowAgentLabel);
            var el = formatElapsed(terminal.createdAt || terminal.updatedAt, terminal.alive === false ? terminal.finishedAt : null);
            if (el) parts.push(el);
            if (typeof terminal.turn === "number") parts.push("轮次 " + terminal.turn);
            if (terminal.alive === false && typeof terminal.exitCode === "number") parts.push("exit " + terminal.exitCode);
            if (terminal.cwd) parts.push(baseName(terminal.cwd));
            meta.textContent = parts.join(" · ");

            main.appendChild(title);
            main.appendChild(meta);

            var actions = document.createElement("div");
            actions.className = "terminal-actions";
            actions.appendChild(
              makeActionButton("查看输出", false, function () {
                selectedAddress = terminal.address;
                selectedName = terminal.title || terminal.name || terminal.address;
                renderTerminals(list, herdrAppAvailable);
                renderWorkspaceHeader();
                readOutput(terminal.address, selectedName);
                renderDetailTab();
                if (activeTab === "spec") renderSpecTab(true);
              })
            );
            actions.appendChild(
              makeActionButton("中断", !terminal.address || terminal.alive === false, function () {
                if (api && typeof api.interrupt === "function") api.interrupt(terminal.address);
              })
            );
            var killButton = makeActionButton("终止", !terminal.address || terminal.alive === false, function () {
              if (api && typeof api.kill === "function") api.kill(terminal.address);
            });
            killButton.className = "danger";
            actions.appendChild(killButton);
            if (herdrAppAvailable) {
              actions.appendChild(
                makeActionButton("在 Herdr 中打开", !terminal.address, function () {
                  if (api && typeof api.openInHerdr === "function") api.openInHerdr(terminal.address);
                })
              );
            }

            row.appendChild(main);
            row.appendChild(actions);
            row.addEventListener("click", function (event) {
              if (event.target && event.target.tagName === "BUTTON") return;
              selectedAddress = terminal.address;
              selectedName = terminal.title || terminal.name || terminal.address;
              lastSpecRunId = "";
              autoFollow = true;
              renderTerminals(list, herdrAppAvailable);
              renderWorkspaceHeader();
              readOutput(terminal.address, selectedName);
              renderDetailTab();
              if (activeTab === "spec") renderSpecTab(true);
            });
            terminalList.appendChild(row);
          });
        }

        function setScope(nextScope) {
          scopeMode = nextScope;
          scopeManagedBtn.setAttribute("data-active", scopeMode === "managed" ? "true" : "false");
          scopeAllBtn.setAttribute("data-active", scopeMode === "all" ? "true" : "false");
          renderTerminals(snapshot.terminals, !!snapshot.herdrAppAvailable);
        }

        function setTab(nextTab) {
          activeTab = nextTab;
          tabTerminal.setAttribute("data-active", activeTab === "terminal" ? "true" : "false");
          tabSpec.setAttribute("data-active", activeTab === "spec" ? "true" : "false");
          tabDetail.setAttribute("data-active", activeTab === "detail" ? "true" : "false");
          paneTerminal.hidden = activeTab !== "terminal";
          paneSpec.hidden = activeTab !== "spec";
          paneDetail.hidden = activeTab !== "detail";
          terminalTools.hidden = activeTab !== "terminal";
          if (activeTab === "spec") renderSpecTab(true);
          if (activeTab === "detail") renderDetailTab();
        }

        function runSelfCheck() {
          if (!api || typeof api.dispatchTask !== "function") return;
          setNote("正在启动 hc 连通性自检…", "");
          Promise.resolve(api.dispatchTask({ agentId: "self-check", title: "hc 连通性自检" }))
            .then(function (res) {
              if (res && res.ok) {
                setNote("已启动自检任务", "ok");
                if (res.address) {
                  selectedAddress = res.address;
                  lastSpecRunId = "";
                  autoFollow = true;
                }
                if (typeof api.getSnapshot === "function") {
                  Promise.resolve(api.getSnapshot()).then(render).catch(function () {});
                }
              } else {
                setNote((res && res.error) ? res.error : "自检启动失败", "error");
              }
            })
            .catch(function (err) {
              setNote(String(err), "error");
            });
        }

        function handleQuickAction(promise, okText) {
          Promise.resolve(promise)
            .then(function (res) {
              if (res && res.ok === false) setNote(res.error || "操作失败", "error");
              else {
                setNote(okText, "ok");
                setTimeout(function () {
                  if (selectedAddress) readOutput(selectedAddress, selectedName);
                }, 180);
              }
            })
            .catch(function (err) { setNote(String(err), "error"); });
        }

        function render(state) {
          snapshot = state && typeof state === "object" ? state : {};
          renderHerdr(snapshot);
          renderAgents(snapshot.agents);
          renderTerminals(snapshot.terminals, !!snapshot.herdrAppAvailable);
          renderWorkspaceHeader();
          renderDetailTab();
          if (selectedAddress) {
            readOutput(selectedAddress, selectedName);
            if (activeTab === "spec") renderSpecTab(false);
          }
        }

        scopeManagedBtn.addEventListener("click", function () { setScope("managed"); });
        scopeAllBtn.addEventListener("click", function () { setScope("all"); });
        filterChips.forEach(function (chip) {
          chip.addEventListener("click", function () {
            statusFilter = chip.getAttribute("data-filter") || "all";
            filterChips.forEach(function (c) {
              c.setAttribute("data-active", c === chip ? "true" : "false");
            });
            renderTerminals(snapshot.terminals, !!snapshot.herdrAppAvailable);
          });
        });
        searchInput.addEventListener("input", function () {
          searchQuery = searchInput.value || "";
          renderTerminals(snapshot.terminals, !!snapshot.herdrAppAvailable);
        });

        tabTerminal.addEventListener("click", function () { setTab("terminal"); });
        tabSpec.addEventListener("click", function () { setTab("spec"); });
        tabDetail.addEventListener("click", function () { setTab("detail"); });
        linesSelect.addEventListener("change", function () {
          if (selectedAddress) readOutput(selectedAddress, selectedName);
        });

        outputScreen.addEventListener("scroll", function () {
          var dist = outputScreen.scrollHeight - outputScreen.scrollTop - outputScreen.clientHeight;
          autoFollow = dist <= 40;
          followBtn.hidden = autoFollow;
        });
        followBtn.addEventListener("click", function () {
          autoFollow = true;
          outputScreen.scrollTop = outputScreen.scrollHeight;
          followBtn.hidden = true;
        });
        copyOutputBtn.addEventListener("click", function () {
          if (!lastRawOutput) return;
          var plain = parseAnsiToSegments(lastRawOutput).map(function (s) { return s.text; }).join("");
          if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
            navigator.clipboard.writeText(plain).then(function () {
              setNote("已复制终端输出", "ok");
            }).catch(function () {
              setNote("复制失败", "error");
            });
          }
        });

        wsRevealCwd.addEventListener("click", function () {
          var t = selectedAddress ? findTerminal(selectedAddress) : null;
          if (t && t.cwd && api && typeof api.revealPath === "function") api.revealPath(t.cwd);
        });
        wsHerdr.addEventListener("click", function () {
          if (selectedAddress && api && typeof api.openInHerdr === "function") api.openInHerdr(selectedAddress);
        });
        wsInterrupt.addEventListener("click", function () {
          if (selectedAddress && api && typeof api.interrupt === "function") {
            handleQuickAction(api.interrupt(selectedAddress), "已发送中断信号");
          }
        });
        wsKill.addEventListener("click", function () {
          if (selectedAddress && api && typeof api.kill === "function") {
            handleQuickAction(api.kill(selectedAddress), "已终止任务");
          }
        });
        wsRemove.addEventListener("click", function () {
          if (selectedAddress && api && typeof api.removeTerminal === "function") {
            var removing = selectedAddress;
            handleQuickAction(api.removeTerminal(removing), "已清除历史记录");
            selectedAddress = null;
          }
        });

        qkYes.addEventListener("click", function () {
          if (selectedAddress && api && typeof api.sendInput === "function") {
            handleQuickAction(api.sendInput(selectedAddress, "y", true), "已发送 y");
          }
        });
        qkNo.addEventListener("click", function () {
          if (selectedAddress && api && typeof api.sendInput === "function") {
            handleQuickAction(api.sendInput(selectedAddress, "n", true), "已发送 n");
          }
        });
        qkEnter.addEventListener("click", function () {
          if (selectedAddress && api && typeof api.sendKeys === "function") {
            handleQuickAction(api.sendKeys(selectedAddress, ["enter"]), "已发送 Enter");
          }
        });
        qkEsc.addEventListener("click", function () {
          if (selectedAddress && api && typeof api.sendKeys === "function") {
            handleQuickAction(api.sendKeys(selectedAddress, ["escape"]), "已发送 Esc");
          }
        });
        qkCtrlC.addEventListener("click", function () {
          if (selectedAddress && api && typeof api.interrupt === "function") {
            handleQuickAction(api.interrupt(selectedAddress), "已发送 Ctrl+C");
          }
        });

        sendForm.addEventListener("submit", function (event) {
          event.preventDefault();
          var text = sendInput.value;
          if (!selectedAddress || !text || !api || typeof api.sendInput !== "function") return;
          var t = findTerminal(selectedAddress);
          var force = Boolean(t && t.status === "blocked");
          sendInput.value = "";
          handleQuickAction(api.sendInput(selectedAddress, text, force), "已发送到终端");
        });

        toggleDispatchBtn.addEventListener("click", function () {
          dispatchPanel.hidden = !dispatchPanel.hidden;
          dispatchNote.textContent = "";
          if (!dispatchPanel.hidden) dispatchTitle.focus();
        });
        dispatchCancelBtn.addEventListener("click", function () {
          dispatchPanel.hidden = true;
        });
        dispatchForm.addEventListener("submit", function (event) {
          event.preventDefault();
          if (!api || typeof api.dispatchTask !== "function") return;
          var agentId = dispatchAgent.value;
          var title = dispatchTitle.value.trim();
          var cwd = dispatchCwd.value.trim();
          var prompt = dispatchPrompt.value.trim();
          if (agentId !== "self-check" && !prompt) {
            dispatchNote.textContent = "请填写任务指令 Prompt";
            dispatchNote.setAttribute("data-tone", "error");
            return;
          }
          dispatchSubmitBtn.disabled = true;
          dispatchNote.textContent = "正在启动任务…";
          dispatchNote.setAttribute("data-tone", "");
          Promise.resolve(
            api.dispatchTask({
              agentId: agentId,
              title: title || undefined,
              cwd: cwd || undefined,
              prompt: prompt || undefined
            })
          )
            .then(function (res) {
              if (res && res.ok) {
                dispatchPanel.hidden = true;
                dispatchTitle.value = "";
                dispatchPrompt.value = "";
                setNote("已启动本机任务", "ok");
                if (res.address) {
                  selectedAddress = res.address;
                  lastSpecRunId = "";
                  autoFollow = true;
                }
                if (typeof api.getSnapshot === "function") {
                  Promise.resolve(api.getSnapshot()).then(render).catch(function () {});
                }
              } else {
                dispatchNote.textContent = (res && res.error) ? res.error : "启动失败";
                dispatchNote.setAttribute("data-tone", "error");
              }
            })
            .catch(function (err) {
              dispatchNote.textContent = String(err);
              dispatchNote.setAttribute("data-tone", "error");
            })
            .then(function () {
              dispatchSubmitBtn.disabled = false;
            });
        });

        selfCheckBtn.addEventListener("click", runSelfCheck);

        if (!api) {
          setNote("监控桥不可用，请重新安装 BayClaw 桌面端。", "error");
          refreshButton.disabled = true;
          return;
        }

        if (typeof api.onSnapshotChanged === "function") {
          api.onSnapshotChanged(render);
        }
        if (typeof api.onSelectTask === "function") {
          api.onSelectTask(function (addr) {
            var found = findTerminal(addr);
            if (found && !found.managedByBayclaw && scopeMode === "managed") {
              setScope("all");
            }
            selectedAddress = addr;
            selectedName = found ? (found.title || found.name || addr) : addr;
            lastSpecRunId = "";
            autoFollow = true;
            renderTerminals(snapshot.terminals, !!snapshot.herdrAppAvailable);
            renderWorkspaceHeader();
            readOutput(addr, selectedName);
            renderDetailTab();
            if (activeTab === "spec") renderSpecTab(true);
          });
        }
        if (typeof api.getSnapshot === "function") {
          Promise.resolve(api.getSnapshot()).then(render).catch(function (error) {
            setNote(String(error), "error");
          });
        }

        refreshButton.addEventListener("click", function () {
          refreshButton.disabled = true;
          Promise.resolve()
            .then(function () {
              if (typeof api.refreshAgents === "function") return api.refreshAgents();
              return undefined;
            })
            .then(function () {
              if (typeof api.getSnapshot === "function") return api.getSnapshot();
              return snapshot;
            })
            .then(render)
            .catch(function (error) {
              setNote(String(error), "error");
            })
            .then(function () {
              refreshButton.disabled = false;
            });
        });

        setInterval(function () {
          var t = selectedAddress ? findTerminal(selectedAddress) : null;
          if (t && t.alive !== false) {
            renderWorkspaceHeader();
            if (activeTab === "terminal") {
              readOutput(selectedAddress, selectedName);
            }
          }
        }, 1200);
      })();
    </script>
  </body>
</html>
`;
}

/** Writes the local Agent monitor to a private file and returns its absolute path. */
export async function writeMonitorPageFile(directory: string): Promise<string> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const filePath = join(directory, FILE_NAME);
  await writeFile(filePath, renderMonitorPageHtml(), {
    encoding: "utf8",
    mode: 0o600,
  });
  return filePath;
}
