import type { StarLocalAgentCardSummary } from "../shared/types";
import { renderLocalAgentDisplayScriptSnippet } from "./local-agent-display";
import { isValidRunId } from "./local-run-reader";

/**
 * Extracts a validated `<runId>` from a Star local-agent deep link:
 *   - `http://127.0.0.1:<port>/local-agent/<runId>`
 *   - `http://localhost:<port>/local-agent/<runId>`
 *   - `bayclaw-local-agent://run/<runId>`
 */
export function extractLocalAgentRunIdFromUrl(rawUrl: string): string | null {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  const trimmed = rawUrl.trim();

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol === "bayclaw-local-agent:") {
    if (parsed.hostname.toLowerCase() !== "run") return null;
    const segments = parsed.pathname.split("/").filter(Boolean);
    if (segments.length !== 1) return null;
    const candidate = safeDecodeSegment(segments[0] ?? "");
    return candidate && isValidRunId(candidate) ? candidate : null;
  }

  if (parsed.protocol === "http:") {
    const host = parsed.hostname.toLowerCase();
    if (host !== "127.0.0.1" && host !== "localhost") return null;
    const segments = parsed.pathname.split("/").filter(Boolean);
    if (segments.length !== 2 || segments[0] !== "local-agent") return null;
    const candidate = safeDecodeSegment(segments[1] ?? "");
    return candidate && isValidRunId(candidate) ? candidate : null;
  }

  return null;
}

function safeDecodeSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/**
 * Extracts a validated `<runId>` from an `hc run ... --name <runId>` or
 * `--name=<runId>` command snippet inside Star tool-call / code blocks.
 */
export function extractHcRunNameFromCommand(text: string): string | null {
  if (typeof text !== "string" || !text) return null;
  if (!/\bhc\s+run\b/.test(text)) return null;

  const match = text.match(
    /(?:^|\s)--name(?:=|\s+)(?:"([^"\s]+)"|'([^'\s]+)'|([^\s"'`;|&<>]+))/,
  );
  if (!match) return null;
  const candidate = match[1] ?? match[2] ?? match[3] ?? "";
  return isValidRunId(candidate) ? candidate : null;
}

/**
 * Resolves a run identifier or address against the live read-only card list:
 * exact match on `address` / `runId` / `name`, with case-insensitive fallback.
 */
export function matchCardTerminal(
  runId: string,
  cards: readonly StarLocalAgentCardSummary[],
): StarLocalAgentCardSummary | null {
  if (typeof runId !== "string" || !runId.trim()) return null;
  const needle = runId.trim();

  for (const card of cards) {
    if (card.address === needle) return card;
  }
  for (const card of cards) {
    if (card.runId && card.runId === needle) return card;
  }
  for (const card of cards) {
    if (card.name === needle) return card;
  }

  const lower = needle.toLowerCase();
  for (const card of cards) {
    if (
      card.address.toLowerCase() === lower ||
      (card.runId && card.runId.toLowerCase() === lower) ||
      card.name.toLowerCase() === lower
    ) {
      return card;
    }
  }
  return null;
}

/**
 * Self-contained idempotent bootstrap IIFE injected into `starView` on
 * `did-finish-load`. Enhances local-agent links and `hc run --name` code blocks
 * with closed Shadow DOM live task cards backed solely by `window.starDesktopAPI`.
 */
export function renderStarChatCardBootstrapScript(): string {
  return `(function () {
  if (window.__bayclawNativeLocalAgentsPluginActive) return;
  if (window.__bayclawStarChatCardsInstalled) return;
  window.__bayclawStarChatCardsInstalled = true;

  var api = window.starDesktopAPI;
  if (!api || typeof api.openLocalAgentDrawer !== "function") return;

  var RUN_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
  var ENHANCED_ATTR = "data-bayclaw-hc-enhanced";
  var HOST_ATTR = "data-bayclaw-hc-card-host";
  var cardsCache = [];
  var mountedCards = [];
  var scanTimer = null;
  var observer = null;
  var refreshTimer = null;

  ${renderLocalAgentDisplayScriptSnippet()}

  var CARD_CSS = [
    ":host { display: block; margin: 8px 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; }",
    ".card {",
    "  display: flex; align-items: center; justify-content: space-between; gap: 10px;",
    "  padding: 10px 12px; border-radius: 10px; border: 1px solid var(--border, #dddcd1);",
    "  background: var(--popover, #fbf9f4); color: var(--foreground, #183a37); cursor: pointer;",
    "  transition: border-color 140ms ease, background 140ms ease, box-shadow 140ms ease;",
    "  width: 100%; text-align: left; font: inherit;",
    "}",
    ".card:hover { border-color: var(--accent, #f4ad82); box-shadow: 0 2px 10px rgba(18, 46, 50, 0.08); }",
    ".card[data-tone='blocked'] { border-color: var(--accent, #f4ad82); background: color-mix(in srgb, var(--accent, #f4ad82) 14%, var(--popover, #fbf9f4)); }",
    ".card[data-tone='blocked']:hover { border-color: var(--accent, #f4ad82); }",
    ".left { display: flex; align-items: center; gap: 9px; min-width: 0; flex: 1; }",
    ".dot { width: 8px; height: 8px; border-radius: 50%; flex: 0 0 auto; background: #7f9a97; }",
    ".dot[data-tone='working'] { background: #1d9a8a; box-shadow: 0 0 0 0 rgba(29, 154, 138, 0.45); animation: bc-pulse 1.8s infinite; }",
    ".dot[data-tone='blocked'] { background: var(--accent, #f4ad82); box-shadow: 0 0 0 0 rgba(244, 173, 130, 0.65); animation: bc-pulse-amber 1.4s infinite; }",
    ".dot[data-tone='done'] { background: #1d9a8a; }",
    ".dot[data-tone='error'] { background: #dc5b5b; }",
    ".dot[data-tone='archived'] { background: #7f9a97; }",
    "@keyframes bc-pulse { 0% { box-shadow: 0 0 0 0 rgba(29, 154, 138, 0.45); } 70% { box-shadow: 0 0 0 6px rgba(29, 154, 138, 0); } 100% { box-shadow: 0 0 0 0 rgba(29, 154, 138, 0); } }",
    "@keyframes bc-pulse-amber { 0% { box-shadow: 0 0 0 0 rgba(244, 173, 130, 0.65); } 70% { box-shadow: 0 0 0 6px rgba(244, 173, 130, 0); } 100% { box-shadow: 0 0 0 0 rgba(244, 173, 130, 0); } }",
    ".info { min-width: 0; flex: 1; display: flex; flex-direction: column; gap: 4px; }",
    ".top { display: flex; align-items: center; gap: 6px; min-width: 0; flex-wrap: nowrap; }",
    ".agent { padding: 1px 6px; border-radius: 999px; border: 1px solid rgba(18, 46, 50, 0.22); background: rgba(18, 46, 50, 0.1); color: var(--foreground, #183a37); font-size: 10.5px; font-weight: 600; white-space: nowrap; flex: 0 0 auto; }",
    ".source { padding: 1px 6px; border-radius: 999px; border: 1px solid var(--border, #dddcd1); font-size: 10.5px; font-weight: 600; white-space: nowrap; flex: 0 0 auto; }",
    ".source[data-source='star'] { border-color: rgba(244, 173, 130, 0.7); background: rgba(244, 173, 130, 0.22); color: #8c461f; }",
    ".source[data-source='manual'] { border-color: rgba(29, 154, 138, 0.4); background: rgba(135, 216, 205, 0.28); color: #124c46; }",
    ".source[data-source='local'] { border-color: var(--border, #dddcd1); background: rgba(18, 46, 50, 0.06); color: var(--foreground, #183a37); }",
    ".title { font-size: 12.5px; font-weight: 600; color: var(--foreground, #183a37); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }",
    ".sub { font-size: 11px; color: var(--muted-foreground, #5d7471); display: flex; align-items: center; gap: 8px; }",
    ".cta { padding: 4px 10px; border-radius: 7px; border: 1px solid var(--border, #dddcd1); background: rgba(18, 46, 50, 0.08); color: var(--foreground, #183a37); font-size: 11px; font-weight: 600; white-space: nowrap; flex: 0 0 auto; }",
    ".card[data-tone='blocked'] .cta { border-color: var(--accent, #f4ad82); background: var(--accent, #f4ad82); color: #122e32; }"
  ].join("\\n");

  var sharedSheet = null;
  try {
    if (typeof CSSStyleSheet === "function") {
      sharedSheet = new CSSStyleSheet();
      sharedSheet.replaceSync(CARD_CSS);
    }
  } catch (_e) {
    sharedSheet = null;
  }

  function yieldToNativePluginIfActive() {
    if (!window.__bayclawNativeLocalAgentsPluginActive) return false;
    if (observer) {
      try { observer.disconnect(); } catch (_e) {}
      observer = null;
    }
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
    if (scanTimer) {
      clearTimeout(scanTimer);
      scanTimer = null;
    }
    for (var i = 0; i < mountedCards.length; i += 1) {
      var entry = mountedCards[i];
      if (!entry) continue;
      if (entry.host && entry.host.parentNode) {
        entry.host.parentNode.removeChild(entry.host);
      }
      if (entry.anchor) {
        entry.anchor.style.display = "";
        entry.anchor.removeAttribute(ENHANCED_ATTR);
      }
      if (entry.sourceEl) {
        entry.sourceEl.removeAttribute(ENHANCED_ATTR);
      }
    }
    mountedCards = [];
    return true;
  }

  function validRunId(id) {
    if (typeof id !== "string" || !id) return false;
    if (id.indexOf("..") !== -1 || id.indexOf("/") !== -1 || id.indexOf("\\\\") !== -1) return false;
    return RUN_ID_RE.test(id);
  }

  function extractRunIdFromHref(rawHref) {
    if (typeof rawHref !== "string" || !rawHref.trim()) return null;
    try {
      var u = new URL(rawHref.trim(), window.location.href);
      if (u.protocol === "bayclaw-local-agent:") {
        if (u.hostname.toLowerCase() !== "run") return null;
        var parts = u.pathname.split("/").filter(Boolean);
        if (parts.length !== 1) return null;
        var decoded = decodeURIComponent(parts[0]);
        return validRunId(decoded) ? decoded : null;
      }
      if (u.protocol === "http:") {
        var host = u.hostname.toLowerCase();
        if (host !== "127.0.0.1" && host !== "localhost") return null;
        var segs = u.pathname.split("/").filter(Boolean);
        if (segs.length !== 2 || segs[0] !== "local-agent") return null;
        var id = decodeURIComponent(segs[1]);
        return validRunId(id) ? id : null;
      }
    } catch (_err) {
      return null;
    }
    return null;
  }

  function extractRunNameFromSnippet(text) {
    if (typeof text !== "string" || !/\\bhc\\s+run\\b/.test(text)) return null;
    var m = text.match(/(?:^|\\s)--name(?:=|\\s+)(?:"([^"\\s]+)"|'([^'\\s]+)'|([^\\s"'\`;|&<>]+))/);
    if (!m) return null;
    var candidate = m[1] || m[2] || m[3] || "";
    return validRunId(candidate) ? candidate : null;
  }

  function matchCard(runId, list) {
    var i;
    for (i = 0; i < list.length; i += 1) {
      if (list[i] && list[i].address === runId) return list[i];
    }
    for (i = 0; i < list.length; i += 1) {
      if (list[i] && list[i].runId === runId) return list[i];
    }
    for (i = 0; i < list.length; i += 1) {
      if (list[i] && list[i].name === runId) return list[i];
    }
    var low = runId.toLowerCase();
    for (i = 0; i < list.length; i += 1) {
      var c = list[i];
      if (!c) continue;
      if (
        (c.address && c.address.toLowerCase() === low) ||
        (c.runId && c.runId.toLowerCase() === low) ||
        (c.name && c.name.toLowerCase() === low)
      ) {
        return c;
      }
    }
    return null;
  }

  function formatElapsed(startIso) {
    if (!startIso) return "";
    var start = Date.parse(startIso);
    if (!isFinite(start)) return "";
    var secs = Math.max(0, Math.floor((Date.now() - start) / 1000));
    var mins = Math.floor(secs / 60);
    var rem = secs % 60;
    return String(mins).padStart(2, "0") + ":" + String(rem).padStart(2, "0");
  }

  function updateCardEntry(entry) {
    var card = matchCard(entry.runId, cardsCache);
    entry.currentCard = card;
    var tone = "archived";
    var statusText = "已归档";
    var ctaText = "查看实时终端 →";
    var elapsed = "";

    if (card) {
      if (card.alive && card.status === "blocked") {
        tone = "blocked";
        statusText = "待确认";
        ctaText = "立即确认 →";
        elapsed = formatElapsed(card.createdAt || card.updatedAt);
      } else if (card.alive && card.status === "working") {
        tone = "working";
        statusText = "运行中";
        elapsed = formatElapsed(card.createdAt || card.updatedAt);
      } else if (!card.alive && typeof card.exitCode === "number" && card.exitCode !== 0) {
        tone = "error";
        statusText = "异常退出 (exit " + card.exitCode + ")";
      } else if (card.status === "done" || !card.alive) {
        tone = "done";
        statusText = "已完成";
      } else {
        tone = "archived";
        statusText = "空闲";
      }
    }

    var badgeTarget = card || { runId: entry.runId, name: entry.runId, managedByBayclaw: true };
    var agentLabel = resolveAgentBadgeLabel(badgeTarget, "Shell");
    var fallbackSourceTone = entry.runId.indexOf("manual-") === 0 || entry.runId.indexOf("self-check-") === 0 ? "manual" : "star";
    var sourceBadge = resolveTriggerSourceBadge(badgeTarget, fallbackSourceTone);

    entry.button.setAttribute("data-tone", tone);
    entry.dot.setAttribute("data-tone", tone);
    entry.agentEl.textContent = agentLabel;
    entry.sourceBadgeEl.textContent = sourceBadge.label;
    entry.sourceBadgeEl.setAttribute("data-source", sourceBadge.tone);
    entry.titleEl.textContent = (card && (card.title || card.name)) || entry.runId;
    entry.statusEl.textContent = statusText;
    entry.elapsedEl.textContent = elapsed ? "已运行 " + elapsed : "";
    entry.ctaEl.textContent = ctaText;
  }

  function createCardHost(runId, anchorEl, sourceEl) {
    var host = document.createElement("div");
    host.setAttribute(HOST_ATTR, runId);
    var root = host.attachShadow({ mode: "closed" });
    if (sharedSheet && "adoptedStyleSheets" in root) {
      try {
        root.adoptedStyleSheets = [sharedSheet];
      } catch (_err) {
        var fallbackStyle = document.createElement("style");
        fallbackStyle.textContent = CARD_CSS;
        root.appendChild(fallbackStyle);
      }
    } else {
      var styleEl = document.createElement("style");
      styleEl.textContent = CARD_CSS;
      root.appendChild(styleEl);
    }

    var button = document.createElement("button");
    button.type = "button";
    button.className = "card";

    var left = document.createElement("div");
    left.className = "left";
    var dot = document.createElement("span");
    dot.className = "dot";

    var info = document.createElement("div");
    info.className = "info";
    var top = document.createElement("div");
    top.className = "top";
    var agentEl = document.createElement("span");
    agentEl.className = "agent";
    var sourceBadgeEl = document.createElement("span");
    sourceBadgeEl.className = "source";
    var titleEl = document.createElement("span");
    titleEl.className = "title";
    top.appendChild(agentEl);
    top.appendChild(sourceBadgeEl);
    top.appendChild(titleEl);

    var sub = document.createElement("div");
    sub.className = "sub";
    var statusEl = document.createElement("span");
    var elapsedEl = document.createElement("span");
    sub.appendChild(statusEl);
    sub.appendChild(elapsedEl);

    info.appendChild(top);
    info.appendChild(sub);
    left.appendChild(dot);
    left.appendChild(info);

    var ctaEl = document.createElement("span");
    ctaEl.className = "cta";

    button.appendChild(left);
    button.appendChild(ctaEl);
    root.appendChild(button);

    var entry = {
      runId: runId,
      host: host,
      anchor: anchorEl || null,
      sourceEl: sourceEl || null,
      button: button,
      dot: dot,
      agentEl: agentEl,
      sourceBadgeEl: sourceBadgeEl,
      titleEl: titleEl,
      statusEl: statusEl,
      elapsedEl: elapsedEl,
      ctaEl: ctaEl,
      currentCard: null
    };

    button.addEventListener("click", function (event) {
      event.preventDefault();
      event.stopPropagation();
      var target = entry.currentCard ? entry.currentCard.address : entry.runId;
      api.openLocalAgentDrawer(target);
    });

    updateCardEntry(entry);
    mountedCards.push(entry);
    return host;
  }

  function refreshAllCards() {
    if (yieldToNativePluginIfActive()) return;
    var aliveEntries = [];
    for (var i = 0; i < mountedCards.length; i += 1) {
      var entry = mountedCards[i];
      if (entry && entry.host && entry.host.isConnected) {
        updateCardEntry(entry);
        aliveEntries.push(entry);
      }
    }
    mountedCards = aliveEntries;
  }

  function scanDom() {
    if (window.__bayclawNativeLocalAgentsPluginActive) {
      yieldToNativePluginIfActive();
      return;
    }
    if (!document.body) return;

    var anchors = document.body.querySelectorAll("a[href]");
    for (var i = 0; i < anchors.length; i += 1) {
      var anchor = anchors[i];
      if (!anchor || anchor.getAttribute(ENHANCED_ATTR) === "1") continue;
      if (anchor.closest("[" + HOST_ATTR + "]")) continue;
      var runId = extractRunIdFromHref(anchor.getAttribute("href") || anchor.href || "");
      if (!runId) continue;
      anchor.setAttribute(ENHANCED_ATTR, "1");
      var cardHost = createCardHost(runId, anchor, anchor);
      if (anchor.parentNode) {
        anchor.parentNode.insertBefore(cardHost, anchor.nextSibling);
        anchor.style.display = "none";
      }
    }

    var blocks = document.body.querySelectorAll("pre, code");
    for (var j = 0; j < blocks.length; j += 1) {
      var el = blocks[j];
      if (!el || el.getAttribute(ENHANCED_ATTR) === "1") continue;
      if (el.tagName === "CODE" && el.parentElement && el.parentElement.tagName === "PRE") continue;
      if (el.closest("[" + HOST_ATTR + "]")) continue;
      var snippetRunId = extractRunNameFromSnippet(el.textContent || "");
      if (!snippetRunId) continue;
      el.setAttribute(ENHANCED_ATTR, "1");
      var snippetHost = createCardHost(snippetRunId, null, el);
      if (el.parentNode) {
        el.parentNode.insertBefore(snippetHost, el.nextSibling);
      }
    }
  }

  function scheduleScan() {
    if (yieldToNativePluginIfActive()) return;
    if (scanTimer) return;
    scanTimer = setTimeout(function () {
      scanTimer = null;
      scanDom();
    }, 120);
  }

  if (typeof api.onLocalAgentCardsChanged === "function") {
    api.onLocalAgentCardsChanged(function (nextCards) {
      cardsCache = Array.isArray(nextCards) ? nextCards : [];
      refreshAllCards();
    });
  }

  if (typeof api.getLocalAgentCards === "function") {
    Promise.resolve(api.getLocalAgentCards())
      .then(function (initialCards) {
        cardsCache = Array.isArray(initialCards) ? initialCards : [];
        scanDom();
        refreshAllCards();
      })
      .catch(function () {
        scanDom();
      });
  } else {
    scanDom();
  }

  if (typeof MutationObserver === "function" && document.body) {
    observer = new MutationObserver(scheduleScan);
    observer.observe(document.body, { childList: true, subtree: true });
  }

  refreshTimer = setInterval(refreshAllCards, 1000);
})();`;
}
