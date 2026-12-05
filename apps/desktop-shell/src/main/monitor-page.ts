import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type {
  MonitorAgentPill,
  MonitorSnapshot,
  MonitorTerminalView,
} from "../shared/types";

const FILE_NAME = "bayclaw-shell-monitor.html";

/**
 * A self-contained local Agent monitor. It talks only to `window.monitorAPI`,
 * loads no remote assets, and writes terminal output with `textContent` so
 * untrusted screen text can never become markup.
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
    <title>本机执行监控 · Local Agents</title>
    <style>
      :root {
        color-scheme: dark;
        --bg: #0b0f14;
        --panel: #111923;
        --panel-2: #0d141c;
        --border: #22303f;
        --text: #e6edf5;
        --muted: #8fa2b8;
        --accent: #5aa9ff;
        --working: #57d6a4;
        --blocked: #ffb357;
        --done: #8b9bb0;
        --idle: #64748b;
      }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        min-height: 100vh;
        background: var(--bg);
        color: var(--text);
        font: 13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      }
      header {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 10px 16px;
        padding: 14px 18px;
        border-bottom: 1px solid var(--border);
        background: var(--panel);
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
        background: #16202b;
        color: var(--text);
        font: inherit;
        cursor: pointer;
      }
      button:hover { background: #1c2936; }
      button:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
      button:disabled { opacity: 0.5; cursor: default; }
      .refresh { padding: 5px 11px; font-size: 12px; }
      main {
        display: grid;
        grid-template-columns: minmax(280px, 42%) 1fr;
        gap: 14px;
        padding: 14px 18px 18px;
        min-height: calc(100vh - 62px);
      }
      section {
        min-width: 0;
        border: 1px solid var(--border);
        border-radius: 10px;
        background: var(--panel);
        overflow: hidden;
        display: flex;
        flex-direction: column;
      }
      .section-head {
        padding: 9px 12px;
        border-bottom: 1px solid var(--border);
        color: var(--muted);
        font-size: 11px;
        text-transform: uppercase;
        letter-spacing: 0.08em;
      }
      .terminals { overflow-y: auto; }
      .terminal-row {
        display: grid;
        grid-template-columns: 1fr auto;
        gap: 8px;
        padding: 10px 12px;
        border-bottom: 1px solid #17222e;
      }
      .terminal-row[data-selected="true"] { background: #152232; }
      .terminal-main { min-width: 0; }
      .terminal-title {
        display: flex;
        align-items: center;
        gap: 8px;
        font-weight: 600;
        overflow: hidden;
      }
      .terminal-name {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .status-pill {
        flex: 0 0 auto;
        padding: 1px 7px;
        border-radius: 999px;
        font-size: 10px;
        color: #0b0f14;
        background: var(--idle);
      }
      .status-pill[data-status="working"] { background: var(--working); }
      .status-pill[data-status="blocked"] { background: var(--blocked); }
      .status-pill[data-status="done"] { background: var(--done); }
      .status-pill[data-status="idle"] { background: #9fb0c4; }
      .status-pill[data-status="exited"] { background: #526071; color: var(--text); }
      .status-pill[data-status="unknown"] { background: #3c4a5c; color: var(--text); }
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
        align-items: flex-start;
        flex-wrap: wrap;
        justify-content: flex-end;
        gap: 5px;
        max-width: 180px;
      }
      .terminal-actions button { padding: 3px 7px; font-size: 11px; }
      .terminal-actions button.danger { border-color: #5c3030; color: #ffb0b0; }
      .empty {
        margin: 0;
        padding: 22px 16px;
        color: var(--muted);
        font-size: 12px;
        line-height: 1.7;
      }
      .output-head {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 9px 12px;
        border-bottom: 1px solid var(--border);
      }
      .output-title {
        color: var(--muted);
        font-size: 11px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      pre {
        margin: 0;
        padding: 12px;
        flex: 1;
        min-height: 200px;
        overflow: auto;
        background: var(--panel-2);
        color: #cfe0f1;
        font: 12px/1.55 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        white-space: pre-wrap;
        word-break: break-word;
      }
      .bridge-note {
        padding: 8px 12px;
        border-top: 1px solid var(--border);
        color: var(--muted);
        font-size: 11px;
      }
      @media (max-width: 760px) {
        main { grid-template-columns: 1fr; }
        .terminal-actions { max-width: none; }
      }
    </style>
  </head>
  <body>
    <header>
      <h1>本机执行监控 · Local Agents</h1>
      <div class="pill-row" id="herdr-pill"></div>
      <div class="pill-row" id="agents-pills"></div>
      <div class="spacer"></div>
      <button class="refresh" id="refresh-button" type="button">刷新 · Refresh</button>
    </header>

    <main>
      <section aria-label="Active and recent terminals">
        <div class="section-head">执行中 / 最近任务 · Active &amp; Recent</div>
        <div class="terminals" id="terminal-list"></div>
      </section>

      <section aria-label="Terminal output">
        <div class="output-head">
          <span class="section-head" style="padding: 0; border: 0">终端输出 · Output</span>
          <span class="output-title" id="output-title">未选择任务</span>
        </div>
        <pre id="output" tabindex="0">选择一个执行中的任务查看最近输出。</pre>
        <div class="bridge-note" id="bridge-note" hidden></div>
      </section>
    </main>

    <script>
      (function () {
        var api = window.monitorAPI;
        var herdrPill = document.getElementById("herdr-pill");
        var agentsPills = document.getElementById("agents-pills");
        var terminalList = document.getElementById("terminal-list");
        var output = document.getElementById("output");
        var outputTitle = document.getElementById("output-title");
        var refreshButton = document.getElementById("refresh-button");
        var bridgeNote = document.getElementById("bridge-note");
        var selectedAddress = null;
        var selectedName = "";
        var snapshot = null;

        var STATUS_LABELS = {
          working: "运行中 working",
          blocked: "待确认 blocked",
          done: "已完成 done",
          idle: "空闲 idle",
          exited: "已退出 exited",
          unknown: "未知 unknown"
        };
        var STATUS_VALUES = ["working", "blocked", "done", "idle", "exited", "unknown"];

        function statusLabel(value) {
          var key = STATUS_VALUES.indexOf(value) === -1 ? "unknown" : value;
          return STATUS_LABELS[key];
        }

        function setNote(message) {
          bridgeNote.textContent = message || "";
          bridgeNote.hidden = !message;
        }

        function buildPill(label, ok) {
          var pill = document.createElement("span");
          pill.className = "pill";
          pill.setAttribute("data-ok", ok ? "true" : "false");
          pill.textContent = label;
          return pill;
        }

        function renderHerdr(state) {
          herdrPill.textContent = "";
          herdrPill.appendChild(
            buildPill(state.herdrAvailable ? "herdr-core 已连接" : "herdr-core 未连接", !!state.herdrAvailable)
          );
          if (state.herdrAppAvailable) {
            herdrPill.appendChild(buildPill("Herdr.app 可用", true));
          }
        }

        function renderAgents(agents) {
          agentsPills.textContent = "";
          var list = Array.isArray(agents) ? agents : [];
          list.forEach(function (agent) {
            var label = agent.label || agent.id || "Agent";
            var pill = buildPill(label + (agent.available ? "" : " · 未安装"), !!agent.available);
            pill.title = agent.available
              ? label + " 可用"
              : agent.hint || label + " 未安装";
            agentsPills.appendChild(pill);
          });
        }

        function makeActionButton(label, disabled, onClick) {
          var button = document.createElement("button");
          button.type = "button";
          button.textContent = label;
          button.disabled = !!disabled;
          button.addEventListener("click", onClick);
          return button;
        }

        function readOutput(address, name) {
          selectedAddress = address;
          selectedName = name;
          outputTitle.textContent = name || address;
          if (!api || typeof api.readOutput !== "function") return;
          Promise.resolve(api.readOutput(address))
            .then(function (result) {
              var text =
                typeof result === "string"
                  ? result
                  : result && typeof result.output === "string"
                    ? result.output
                    : "";
              if (selectedAddress === address) output.textContent = text;
            })
            .catch(function (error) {
              if (selectedAddress === address) {
                output.textContent = String(error);
              }
            });
        }

        function renderTerminals(terminals, herdrAppAvailable) {
          terminalList.textContent = "";
          var list = Array.isArray(terminals) ? terminals : [];
          if (list.length === 0) {
            var empty = document.createElement("p");
            empty.className = "empty";
            empty.textContent =
              "当前没有本机 Agent 任务。星舵会通过 hc 在后台派发任务；任务开始后会在这里显示实时状态、工作目录与输出。";
            terminalList.appendChild(empty);
            return;
          }

          list.forEach(function (terminal) {
            var row = document.createElement("div");
            row.className = "terminal-row";
            row.setAttribute("data-selected", terminal.address === selectedAddress ? "true" : "false");

            var main = document.createElement("div");
            main.className = "terminal-main";

            var title = document.createElement("div");
            title.className = "terminal-title";
            var name = document.createElement("span");
            name.className = "terminal-name";
            name.textContent = terminal.name || terminal.address || "未命名任务";
            var pill = document.createElement("span");
            pill.className = "status-pill";
            var status = STATUS_VALUES.indexOf(terminal.status) === -1 ? "unknown" : terminal.status;
            pill.setAttribute("data-status", status);
            pill.textContent = statusLabel(status);
            title.appendChild(name);
            title.appendChild(pill);

            var meta = document.createElement("div");
            meta.className = "terminal-meta";
            var parts = [];
            if (terminal.agentId) parts.push(terminal.agentId);
            if (terminal.cwd) parts.push(terminal.cwd);
            if (terminal.command) parts.push(terminal.command);
            meta.textContent = parts.join(" · ");

            main.appendChild(title);
            main.appendChild(meta);

            var actions = document.createElement("div");
            actions.className = "terminal-actions";
            actions.appendChild(
              makeActionButton("查看输出", false, function () {
                selectedAddress = terminal.address;
                renderTerminals(list, herdrAppAvailable);
                readOutput(terminal.address, terminal.name || terminal.address);
              })
            );
            actions.appendChild(
              makeActionButton("中断", !terminal.address, function () {
                if (api && typeof api.interrupt === "function") api.interrupt(terminal.address);
              })
            );
            var killButton = makeActionButton("终止", !terminal.address, function () {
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
              selectedName = terminal.name || terminal.address;
              renderTerminals(list, herdrAppAvailable);
              readOutput(terminal.address, terminal.name || terminal.address);
            });
            terminalList.appendChild(row);
          });
        }

        function render(state) {
          snapshot = state && typeof state === "object" ? state : {};
          renderHerdr(snapshot);
          renderAgents(snapshot.agents);
          renderTerminals(snapshot.terminals, !!snapshot.herdrAppAvailable);
          if (selectedAddress) {
            readOutput(selectedAddress, selectedName);
          }
        }

        if (!api) {
          setNote("监控桥不可用，请重新安装 BayClaw 桌面端。");
          refreshButton.disabled = true;
          return;
        }

        if (typeof api.onSnapshotChanged === "function") {
          api.onSnapshotChanged(render);
        }
        if (typeof api.getSnapshot === "function") {
          Promise.resolve(api.getSnapshot()).then(render).catch(function (error) {
            setNote(String(error));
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
              setNote(String(error));
            })
            .then(function () {
              refreshButton.disabled = false;
            });
        });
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
