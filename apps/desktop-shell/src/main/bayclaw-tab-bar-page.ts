import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const FILE_NAME = "bayclaw-shell-tab-bar.html";

/**
 * Self-contained 40px native-chrome tab bar for the BayClaw view.
 * Loads no remote assets, talks solely to `window.bayclawTabBarAPI`, and writes
 * all dynamic titles strictly through `textContent`.
 */
export function renderBayClawTabBarPageHtml(): string {
  return `<!doctype html>
<html lang="zh-Hans" data-theme="light">
  <head>
    <meta charset="utf-8" />
    <meta
      http-equiv="Content-Security-Policy"
      content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'"
    />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>BayClaw Tabs</title>
    <style>
      :root, :root[data-theme="light"] {
        color-scheme: light;
        --bg: #f4f4f6;
        --tab-active: #ffffff;
        --tab-active-shadow: 0 1px 3px rgba(15, 23, 42, 0.08), 0 0 0 1px rgba(15, 23, 42, 0.06);
        --tab-hover: rgba(15, 23, 42, 0.055);
        --border: rgba(15, 23, 42, 0.075);
        --text: #0b0c10;
        --muted: #646b7a;
        --accent: #1d6bf3;
        --error: #dc2626;
        --copied: #15803d;
        --close-hover: rgba(15, 23, 42, 0.09);
      }
      :root[data-theme="dark"] {
        color-scheme: dark;
        --bg: #111216;
        --tab-active: #222530;
        --tab-active-shadow: 0 2px 6px rgba(0, 0, 0, 0.35), inset 0 1px 0 rgba(255, 255, 255, 0.07), 0 0 0 1px rgba(255, 255, 255, 0.08);
        --tab-hover: rgba(255, 255, 255, 0.065);
        --border: rgba(255, 255, 255, 0.075);
        --text: #f4f6fb;
        --muted: #949cb0;
        --accent: #60a5fa;
        --error: #f87171;
        --copied: #86efac;
        --close-hover: rgba(255, 255, 255, 0.12);
      }
      * { box-sizing: border-box; }
      html, body {
        margin: 0;
        padding: 0;
        height: 40px;
        overflow: hidden;
        background: var(--bg);
        color: var(--text);
        font: 12px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        user-select: none;
        -webkit-user-select: none;
      }
      .bar {
        display: flex;
        align-items: center;
        height: 40px;
        width: 100%;
        padding: 0 8px;
        gap: 5px;
        background: var(--bg);
        border-bottom: 1px solid transparent;
        -webkit-app-region: drag;
      }
      .bar[data-traffic-light-inset="true"] { padding-left: 78px; }
      .nav-group {
        display: flex;
        align-items: center;
        gap: 2px;
        flex: 0 0 auto;
        padding-right: 4px;
        border-right: 1px solid var(--border);
        -webkit-app-region: no-drag;
      }
      .icon-btn {
        width: 26px;
        height: 26px;
        padding: 0;
        border: 0;
        border-radius: 6px;
        background: transparent;
        color: var(--muted);
        display: inline-flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        flex: 0 0 auto;
        -webkit-app-region: no-drag;
        transition: background 120ms ease, color 120ms ease;
      }
      .icon-btn:hover:not(:disabled) {
        background: var(--tab-hover);
        color: var(--text);
      }
      .icon-btn:focus-visible {
        outline: 2px solid var(--accent);
        outline-offset: -1px;
      }
      .icon-btn:disabled {
        opacity: 0.34;
        cursor: default;
      }
      .icon-btn svg {
        width: 14px;
        height: 14px;
        fill: none;
        stroke: currentColor;
        stroke-width: 1.7;
        stroke-linecap: round;
        stroke-linejoin: round;
      }
      .tab-strip {
        display: flex;
        align-items: center;
        gap: 3px;
        height: 40px;
        min-width: 0;
        flex: 0 1 auto;
        overflow-x: auto;
        overflow-y: hidden;
        scrollbar-width: none;
        padding: 0 2px;
        -webkit-app-region: no-drag;
      }
      .tab-strip::-webkit-scrollbar {
        display: none;
      }
      .tab {
        position: relative;
        display: inline-flex;
        align-items: center;
        gap: 6px;
        height: 30px;
        min-width: 100px;
        max-width: 196px;
        padding: 0 9px;
        border: 0;
        border-radius: 8px;
        background: transparent;
        color: var(--muted);
        cursor: pointer;
        flex: 0 0 auto;
        -webkit-app-region: no-drag;
        transition: background-color 120ms ease, color 120ms ease;
      }
      .tab:hover {
        background: var(--tab-hover);
        color: var(--text);
      }
      .tab[data-active="true"] {
        background: var(--tab-active);
        box-shadow: var(--tab-active-shadow);
        color: var(--text);
        font-weight: 500;
      }
      .tab[data-hibernated="true"]:not([data-active="true"]) {
        opacity: 0.72;
      }
      .tab[data-pinned="true"] {
        width: 34px;
        min-width: 34px;
        max-width: 34px;
        padding: 0;
        justify-content: center;
      }
      .tab.dragging {
        opacity: 0.45;
      }
      .tab.drop-before {
        box-shadow: inset 2px 0 0 0 var(--accent);
      }
      .tab.drop-after {
        box-shadow: inset -2px 0 0 0 var(--accent);
      }
      .tab-icon {
        position: relative;
        width: 14px;
        height: 14px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex: 0 0 auto;
        color: inherit;
      }
      .tab[data-active="true"] .tab-icon {
        color: var(--accent);
      }
      .tab-icon svg {
        width: 14px;
        height: 14px;
        fill: none;
        stroke: currentColor;
        stroke-width: 1.65;
        stroke-linecap: round;
        stroke-linejoin: round;
      }
      .pin-dot {
        position: absolute;
        right: -3px;
        top: -3px;
        width: 5px;
        height: 5px;
        border-radius: 50%;
        background: var(--accent);
      }
      .spinner {
        width: 12px;
        height: 12px;
        border-radius: 50%;
        border: 1.7px solid color-mix(in srgb, var(--accent) 28%, transparent);
        border-top-color: var(--accent);
        animation: tab-spin 720ms linear infinite;
      }
      @keyframes tab-spin {
        to { transform: rotate(360deg); }
      }
      .tab-title {
        min-width: 0;
        flex: 1 1 auto;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        font-size: 12px;
        line-height: 1.2;
      }
      .tab[data-pinned="true"] .tab-title,
      .tab[data-pinned="true"] .tab-close {
        display: none;
      }
      .tab-close {
        width: 16px;
        height: 16px;
        padding: 0;
        border: 0;
        border-radius: 4px;
        background: transparent;
        color: var(--muted);
        display: inline-flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        flex: 0 0 auto;
        opacity: 0;
        -webkit-app-region: no-drag;
        transition: opacity 100ms ease, background 100ms ease, color 100ms ease;
      }
      .tab:hover .tab-close,
      .tab[data-active="true"] .tab-close,
      .tab-close:focus-visible {
        opacity: 1;
      }
      .tab-close:hover {
        background: var(--close-hover);
        color: var(--text);
      }
      .tab-close svg {
        width: 10px;
        height: 10px;
        fill: none;
        stroke: currentColor;
        stroke-width: 1.9;
        stroke-linecap: round;
      }
      .spacer {
        flex: 1 0 24px;
        height: 100%;
        -webkit-app-region: drag;
      }
      .link-controls {
        display: flex;
        align-items: center;
        gap: 4px;
        flex: 0 0 auto;
        -webkit-app-region: no-drag;
      }
      .address-box {
        display: flex;
        align-items: center;
        gap: 5px;
        padding: 0 7px;
        height: 28px;
        width: 210px;
        min-width: 128px;
        max-width: 38vw;
        border-radius: 7px;
        border: 1px solid var(--border);
        background: var(--tab-active);
        transition: width 180ms cubic-bezier(0.23, 1, 0.32, 1), border-color 120ms ease, box-shadow 120ms ease;
      }
      .address-box:focus-within {
        width: 320px;
        border-color: var(--accent);
        box-shadow: 0 0 0 1px var(--accent);
      }
      .address-box[data-error="true"] {
        border-color: var(--error);
        box-shadow: 0 0 0 1px var(--error);
      }
      .address-box svg {
        flex: 0 0 13px;
        width: 13px;
        height: 13px;
        fill: none;
        stroke: var(--muted);
        stroke-width: 1.5;
        stroke-linecap: round;
      }
      #address-input {
        flex: 1;
        min-width: 0;
        padding: 0;
        border: 0;
        outline: none;
        background: transparent;
        color: var(--text);
        font: inherit;
        user-select: text;
        -webkit-user-select: text;
      }
      #address-input::placeholder { color: var(--muted); }
      #copy-share-link[data-copied="true"] { color: var(--copied); }
      @media (max-width: 720px) {
        .address-box { width: 148px; }
        .address-box:focus-within { width: 220px; }
      }
      @media (prefers-reduced-motion: reduce) {
        .icon-btn, .tab, .tab-close, .address-box { transition: none; }
        .spinner { animation: none; }
      }
    </style>
  </head>
  <body>
    <div id="bar" class="bar" role="toolbar" aria-label="BayClaw 标签栏">
      <div class="nav-group">
        <button
          id="nav-back"
          class="icon-btn"
          type="button"
          title="后退"
          aria-label="后退"
          disabled
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M9.8 3.5L5.3 8l4.5 4.5" />
          </svg>
        </button>
        <button
          id="nav-forward"
          class="icon-btn"
          type="button"
          title="前进"
          aria-label="前进"
          disabled
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M6.2 3.5L10.7 8l-4.5 4.5" />
          </svg>
        </button>
        <button
          id="nav-reload"
          class="icon-btn"
          type="button"
          title="刷新"
          aria-label="刷新"
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M12.8 7.5A4.8 4.8 0 1 1 11.3 4.2" />
            <path d="M11.6 2.3v2.3H9.3" />
          </svg>
        </button>
      </div>

      <div id="tab-strip" class="tab-strip" role="tablist" aria-label="已打开的标签页"></div>

      <button
        id="new-tab-button"
        class="icon-btn"
        type="button"
        title="新建标签页 (⌘T / Ctrl+T)"
        aria-label="新建标签页"
      >
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M8 3.3v9.4M3.3 8h9.4" />
        </svg>
      </button>

      <div id="drag-spacer" class="spacer" aria-hidden="true"></div>

      <div class="link-controls">
        <div id="address-box" class="address-box">
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M6.1 9.9l3.8-3.8M5.6 6.9L4 8.5a2.5 2.5 0 0 0 3.5 3.5l1.6-1.6m-2.2-4.9L8.5 4A2.5 2.5 0 0 1 12 7.5l-1.6 1.6" />
          </svg>
          <input id="address-input" class="address-input" type="text" spellcheck="false" autocomplete="off" placeholder="粘贴链接或路径 (⌘L)" aria-label="打开 BayClaw 链接或路径" />
        </div>
        <button id="copy-share-link" class="icon-btn" type="button" title="复制 APP 分享链接" aria-label="复制 APP 分享链接" disabled>
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M10 3h3v3m0-3L7.5 8.5M13 8v4.5a.5.5 0 0 1-.5.5h-9a.5.5 0 0 1-.5-.5v-9a.5.5 0 0 1 .5-.5H8" />
          </svg>
        </button>
      </div>
    </div>

    <template id="icon-check">
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path d="M3.5 8.2l3 3L12.5 5" />
      </svg>
    </template>
    <template id="icon-home">
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path d="M2.5 7.4L8 2.8l5.5 4.6" />
        <path d="M4.2 6.8v6.2h7.6V6.8" />
      </svg>
    </template>
    <template id="icon-inbox">
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path d="M2.6 8.6L4.2 3.4h7.6l1.6 5.2v4.1H2.6z" />
        <path d="M2.6 8.6h3.1l1 1.6h2.6l1-1.6h3.1" />
      </svg>
    </template>
    <template id="icon-issues">
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="8" cy="8" r="5.3" />
        <path d="M5.7 8.1l1.5 1.6 3.1-3.3" />
      </svg>
    </template>
    <template id="icon-projects">
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <rect x="2.6" y="3" width="4.4" height="4.4" rx="1" />
        <rect x="9" y="3" width="4.4" height="4.4" rx="1" />
        <rect x="2.6" y="8.8" width="4.4" height="4.4" rx="1" />
        <rect x="9" y="8.8" width="4.4" height="4.4" rx="1" />
      </svg>
    </template>
    <template id="icon-cockpit">
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path d="M2.7 11.4a5.6 5.6 0 1 1 10.6 0" />
        <path d="M8 9.2l2.6-2.9" />
      </svg>
    </template>
    <template id="icon-chat">
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path d="M3 4.2h10a1 1 0 0 1 1 1v5.6a1 1 0 0 1-1 1H6.7L3.5 14v-2.2H3a1 1 0 0 1-1-1V5.2a1 1 0 0 1 1-1z" />
      </svg>
    </template>
    <template id="icon-agents">
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <rect x="3.2" y="4.5" width="9.6" height="7.6" rx="2.2" />
        <path d="M8 2.4v2.1M6.2 8.2h.1M9.8 8.2h.1" />
      </svg>
    </template>
    <template id="icon-settings">
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="8" cy="8" r="2.2" />
        <path d="M8 2.4v1.4M8 12.2v1.4M2.4 8h1.4M12.2 8h1.4M4.1 4.1l1 1M10.9 10.9l1 1M11.9 4.1l-1 1M5.1 10.9l-1 1" />
      </svg>
    </template>
    <template id="icon-docs">
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path d="M4.2 2.5h5.2l2.4 2.4v8.6H4.2z" />
        <path d="M6.2 7.5h3.6M6.2 10.2h3.6" />
      </svg>
    </template>
    <template id="icon-other">
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="8" cy="8" r="5.3" />
        <path d="M2.9 8h10.2M8 2.7a7.5 7.5 0 0 1 0 10.6M8 2.7a7.5 7.5 0 0 0 0 10.6" />
      </svg>
    </template>
    <template id="icon-close">
      <svg viewBox="0 0 12 12" aria-hidden="true">
        <path d="M3 3l6 6M9 3l-6 6" />
      </svg>
    </template>

    <script>
      (function () {
        var api = window.bayclawTabBarAPI;
        var barEl = document.getElementById("bar");
        var backBtn = document.getElementById("nav-back");
        var forwardBtn = document.getElementById("nav-forward");
        var reloadBtn = document.getElementById("nav-reload");
        var tabStrip = document.getElementById("tab-strip");
        var newTabBtn = document.getElementById("new-tab-button");
        var addressBox = document.getElementById("address-box");
        var addressInput = document.getElementById("address-input");
        var copyShareBtn = document.getElementById("copy-share-link");

        var currentState = null;
        var draggedTabId = null;
        var addressRevision = 0;
        var addressTitle = "粘贴 BayClaw 链接或路径 (⌘L)";

        function currentActivePath() {
          return (currentState && currentState.activePath) || "";
        }

        function setAddressError(error) {
          if (addressBox) {
            if (error) addressBox.setAttribute("data-error", "true");
            else addressBox.removeAttribute("data-error");
          }
          if (addressInput) {
            if (error) addressInput.setAttribute("aria-invalid", "true");
            else addressInput.removeAttribute("aria-invalid");
            addressInput.title = error || currentActivePath() || addressTitle;
          }
        }

        function restoreAddress() {
          addressRevision += 1;
          if (addressInput) addressInput.value = currentActivePath();
          setAddressError("");
        }

        function cloneTemplateIcon(templateId) {
          var tmpl = document.getElementById(templateId);
          if (!tmpl || !tmpl.content || !tmpl.content.firstElementChild) {
            return null;
          }
          return tmpl.content.firstElementChild.cloneNode(true);
        }

        function createTabIcon(tab) {
          var wrap = document.createElement("span");
          wrap.className = "tab-icon";
          if (tab.loading) {
            var spinner = document.createElement("span");
            spinner.className = "spinner";
            spinner.setAttribute("aria-hidden", "true");
            wrap.appendChild(spinner);
          } else {
            var kind = typeof tab.routeKind === "string" ? tab.routeKind : "other";
            var svg = cloneTemplateIcon("icon-" + kind) || cloneTemplateIcon("icon-other");
            if (svg) wrap.appendChild(svg);
          }
          if (tab.pinned) {
            var pinDot = document.createElement("span");
            pinDot.className = "pin-dot";
            pinDot.setAttribute("aria-hidden", "true");
            wrap.appendChild(pinDot);
          }
          return wrap;
        }

        function clearDropHints() {
          if (!tabStrip) return;
          var nodes = tabStrip.querySelectorAll(".drop-before, .drop-after, .dragging");
          for (var i = 0; i < nodes.length; i += 1) {
            nodes[i].classList.remove("drop-before", "drop-after", "dragging");
          }
        }

        function render(state) {
          if (!state || typeof state !== "object" || !Array.isArray(state.tabs)) return;
          currentState = state;
          document.documentElement.setAttribute("data-theme", state.theme === "dark" ? "dark" : "light");
          if (barEl) barEl.setAttribute("data-traffic-light-inset", state.trafficLightInset === true ? "true" : "false");

          if (addressInput && document.activeElement !== addressInput && !addressInput.hasAttribute("aria-invalid")) {
            addressInput.value = currentActivePath();
            addressInput.title = currentActivePath() || addressTitle;
          }
          if (copyShareBtn) copyShareBtn.disabled = state.canCopyShareLink !== true;
          if (backBtn) backBtn.disabled = !state.canGoBack;
          if (forwardBtn) forwardBtn.disabled = !state.canGoForward;
          if (!tabStrip) return;

          var fragment = document.createDocumentFragment();
          var tabs = state.tabs;
          var singleTab = tabs.length <= 1;
          var activeNode = null;

          for (var i = 0; i < tabs.length; i += 1) {
            (function (tab, index) {
              var el = document.createElement("div");
              el.className = "tab";
              el.setAttribute("role", "tab");
              el.setAttribute("tabindex", tab.active ? "0" : "-1");
              el.setAttribute("aria-selected", tab.active ? "true" : "false");
              el.setAttribute("data-tab-id", String(tab.id));
              el.setAttribute("data-route-kind", String(tab.routeKind || "other"));
              el.setAttribute("data-active", tab.active ? "true" : "false");
              el.setAttribute("data-pinned", tab.pinned ? "true" : "false");
              el.setAttribute("data-hibernated", tab.hibernated ? "true" : "false");
              el.setAttribute("draggable", "true");

              var safeTitle = typeof tab.title === "string" && tab.title ? tab.title : "贝壳";
              el.setAttribute("title", tab.pinned ? safeTitle + " (已固定)" : safeTitle);

              el.appendChild(createTabIcon(tab));

              var titleEl = document.createElement("span");
              titleEl.className = "tab-title";
              titleEl.textContent = safeTitle;
              el.appendChild(titleEl);

              if (!tab.pinned && !singleTab) {
                var closeBtn = document.createElement("button");
                closeBtn.className = "tab-close";
                closeBtn.type = "button";
                closeBtn.setAttribute("title", "关闭标签页");
                closeBtn.setAttribute("aria-label", "关闭标签页 " + safeTitle);
                var closeSvg = cloneTemplateIcon("icon-close");
                if (closeSvg) closeBtn.appendChild(closeSvg);
                closeBtn.addEventListener("click", function (event) {
                  event.stopPropagation();
                  if (api && typeof api.closeTab === "function") {
                    api.closeTab(tab.id);
                  }
                });
                el.appendChild(closeBtn);
              }

              el.addEventListener("click", function () {
                if (api && typeof api.activateTab === "function") {
                  api.activateTab(tab.id);
                }
              });

              el.addEventListener("auxclick", function (event) {
                if (event.button === 1 && !tab.pinned && !singleTab) {
                  event.preventDefault();
                  if (api && typeof api.closeTab === "function") {
                    api.closeTab(tab.id);
                  }
                }
              });

              el.addEventListener("contextmenu", function (event) {
                event.preventDefault();
                if (api && typeof api.openTabContextMenu === "function") {
                  api.openTabContextMenu(tab.id);
                }
              });

              el.addEventListener("dragstart", function (event) {
                draggedTabId = tab.id;
                el.classList.add("dragging");
                if (event.dataTransfer) {
                  event.dataTransfer.effectAllowed = "move";
                  event.dataTransfer.setData("text/plain", tab.id);
                }
              });

              el.addEventListener("dragover", function (event) {
                if (!draggedTabId || draggedTabId === tab.id) return;
                event.preventDefault();
                if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
                var rect = el.getBoundingClientRect();
                var after = event.clientX > rect.left + rect.width / 2;
                el.classList.toggle("drop-after", after);
                el.classList.toggle("drop-before", !after);
              });

              el.addEventListener("dragleave", function () {
                el.classList.remove("drop-before", "drop-after");
              });

              el.addEventListener("drop", function (event) {
                event.preventDefault();
                var sourceId =
                  draggedTabId ||
                  (event.dataTransfer ? event.dataTransfer.getData("text/plain") : "");
                clearDropHints();
                draggedTabId = null;
                if (!sourceId || sourceId === tab.id || !currentState) return;
                var fromIndex = -1;
                for (var j = 0; j < currentState.tabs.length; j += 1) {
                  if (currentState.tabs[j].id === sourceId) {
                    fromIndex = j;
                    break;
                  }
                }
                if (fromIndex < 0) return;
                var rect = el.getBoundingClientRect();
                var after = event.clientX > rect.left + rect.width / 2;
                var targetIndex = after ? index + 1 : index;
                if (fromIndex < targetIndex) targetIndex -= 1;
                if (api && typeof api.moveTab === "function") {
                  api.moveTab(sourceId, targetIndex);
                }
              });

              el.addEventListener("dragend", function () {
                draggedTabId = null;
                clearDropHints();
              });

              if (tab.active) activeNode = el;
              fragment.appendChild(el);
            })(tabs[i], i);
          }

          tabStrip.replaceChildren(fragment);
          if (activeNode && typeof activeNode.scrollIntoView === "function") {
            activeNode.scrollIntoView({ inline: "nearest", block: "nearest" });
          }
        }

        if (tabStrip) {
          tabStrip.addEventListener(
            "wheel",
            function (event) {
              if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
                event.preventDefault();
                tabStrip.scrollLeft += event.deltaY;
              }
            },
            { passive: false },
          );
          tabStrip.addEventListener("dblclick", function (event) {
            if (event.target === tabStrip && api && typeof api.newTab === "function") {
              api.newTab();
            }
          });
        }

        if (backBtn) {
          backBtn.addEventListener("click", function () {
            if (api && typeof api.goBack === "function") api.goBack();
          });
        }
        if (forwardBtn) {
          forwardBtn.addEventListener("click", function () {
            if (api && typeof api.goForward === "function") api.goForward();
          });
        }
        if (reloadBtn) {
          reloadBtn.addEventListener("click", function () {
            if (api && typeof api.reload === "function") api.reload();
          });
        }
        if (newTabBtn) {
          newTabBtn.addEventListener("click", function () {
            if (api && typeof api.newTab === "function") api.newTab();
          });
        }

        if (addressInput) {
          addressInput.addEventListener("focus", function () { addressInput.select(); });
          addressInput.addEventListener("blur", restoreAddress);
          addressInput.addEventListener("input", function () {
            addressRevision += 1;
            setAddressError("");
          });
          addressInput.addEventListener("keydown", async function (event) {
            if (event.isComposing) return;
            if (event.key === "Escape") {
              event.preventDefault();
              restoreAddress();
              addressInput.blur();
              return;
            }
            if (event.key !== "Enter" || !api || typeof api.openLink !== "function") return;
            event.preventDefault();
            var revision = ++addressRevision;
            var result;
            try {
              result = await api.openLink(addressInput.value, { newTab: event.metaKey || event.ctrlKey });
            } catch {
              result = { ok: false };
            }
            if (revision !== addressRevision) return;
            if (result.ok) {
              setAddressError("");
              addressInput.blur();
            } else {
              setAddressError(result.error || "无法打开链接");
            }
          });
        }
        if (copyShareBtn) {
          var shareIcon = copyShareBtn.firstElementChild;
          var copiedTimeout;
          copyShareBtn.addEventListener("click", async function () {
            if (copyShareBtn.disabled || !api || typeof api.copyShareLink !== "function") return;
            try {
              var result = await api.copyShareLink();
              if (!result.ok) return;
            } catch {
              return;
            }
            var checkIcon = cloneTemplateIcon("icon-check");
            if (checkIcon) copyShareBtn.replaceChildren(checkIcon);
            copyShareBtn.setAttribute("data-copied", "true");
            clearTimeout(copiedTimeout);
            copiedTimeout = setTimeout(function () {
              if (shareIcon) copyShareBtn.replaceChildren(shareIcon);
              copyShareBtn.removeAttribute("data-copied");
            }, 1500);
          });
        }

        if (!api) return;
        if (addressInput && typeof api.onFocusAddressBar === "function") {
          api.onFocusAddressBar(function () {
            addressInput.focus();
            addressInput.select();
          });
        }
        if (typeof api.onStateChanged === "function") {
          api.onStateChanged(render);
        }
        if (typeof api.getState === "function") {
          Promise.resolve(api.getState()).then(render).catch(function () {
            // Keep bar resilient if initial IPC state fetch fails.
          });
        }
      })();
    </script>
  </body>
</html>
`;
}

/** Writes the BayClaw tab bar to a private file and returns its absolute path. */
export async function writeBayClawTabBarPageFile(userDataDir: string): Promise<string> {
  await mkdir(userDataDir, { recursive: true, mode: 0o700 });
  const filePath = join(userDataDir, FILE_NAME);
  await writeFile(filePath, renderBayClawTabBarPageHtml(), {
    encoding: "utf8",
    mode: 0o600,
  });
  return filePath;
}
