/**
 * Shared Agent & Trigger Source display helpers for local execution surfaces.
 * Dual-use:
 *   1. Pure TypeScript helpers tested directly in Vitest.
 *   2. Compact ES5-safe browser script snippet embedded into
 *      `star-chat-cards.ts`, `activity-bar-page.ts`, `drawer-page.ts`, and
 *      `monitor-page.ts` so every surface derives identical Agent and Trigger
 *      Source badges without duplicating inference rules.
 */

export type TriggerSourceTone = "star" | "manual" | "local";

export interface TriggerSourceBadge {
  label: "星舵触发" | "手动发起" | "本机终端";
  tone: TriggerSourceTone;
}

export interface LocalAgentDisplayInput {
  agentId?: string | null;
  command?: string | null;
  name?: string | null;
  runId?: string | null;
  source?: string | null;
  managedByBayclaw?: boolean | null;
  labels?: Record<string, string> | null;
}

const AGENT_ID_LABELS: Readonly<Record<string, string>> = {
  opencode: "OpenCode",
  codex: "Codex",
  "claude-code": "Claude Code",
  claude: "Claude Code",
  "kimi-cli": "Kimi CLI",
  kimi: "Kimi CLI",
  "gemini-cli": "Gemini CLI",
  gemini: "Gemini CLI",
  antigravity: "Antigravity",
  agy: "Antigravity",
  pi: "Pi",
  "self-check": "连通性自检",
  shell: "Shell",
  zsh: "Shell",
  bash: "Shell",
  sh: "Shell",
  fish: "Shell",
  pwsh: "Shell",
  powershell: "Shell",
  cmd: "Shell",
};

function matchKnownAgentText(text: string): string | null {
  if (!text) return null;
  const lower = text.toLowerCase();
  if (/self[-_]?check|连通性自检/.test(lower)) return "连通性自检";
  if (/(?:^|[^a-z0-9])opencode(?:[^a-z0-9]|$)/.test(lower)) return "OpenCode";
  if (/(?:^|[^a-z0-9])codex(?:[^a-z0-9]|$)/.test(lower)) return "Codex";
  if (/(?:^|[^a-z0-9])claude(?:-code)?(?:[^a-z0-9]|$)/.test(lower)) return "Claude Code";
  if (/(?:^|[^a-z0-9])kimi(?:-cli)?(?:[^a-z0-9]|$)/.test(lower)) return "Kimi CLI";
  if (/(?:^|[^a-z0-9])gemini(?:-cli)?(?:[^a-z0-9]|$)/.test(lower)) return "Gemini CLI";
  if (/(?:^|[^a-z0-9])(?:antigravity|agy)(?:[^a-z0-9]|$)/.test(lower)) return "Antigravity";
  if (/(?:^|[^a-z0-9])pi(?:[^a-z0-9]|$)/.test(lower)) return "Pi";
  if (/(?:^|[^a-z0-9])(?:zsh|bash|sh|fish|pwsh|powershell|cmd)(?:[^a-z0-9]|$)/.test(lower)) {
    return "Shell";
  }
  return null;
}

/**
 * Resolves a human-friendly Agent badge label from `agentId`, `labels`,
 * `command`, `runId`, or `name`.
 */
export function resolveAgentBadgeLabel(
  task: LocalAgentDisplayInput | null | undefined,
  fallback = "Shell",
): string {
  if (!task) return fallback;
  const rawAgent = (
    task.agentId ??
    task.labels?.["bayclaw.agent"] ??
    ""
  ).trim();
  if (rawAgent) {
    const exact = AGENT_ID_LABELS[rawAgent.toLowerCase()];
    if (exact) return exact;
    const inferredFromAgent = matchKnownAgentText(rawAgent);
    if (inferredFromAgent) return inferredFromAgent;
    return rawAgent;
  }

  const fromCommand = matchKnownAgentText(task.command ?? "");
  if (fromCommand) return fromCommand;

  const fromRun = matchKnownAgentText(`${task.runId ?? ""} ${task.name ?? ""}`);
  if (fromRun) return fromRun;

  return fallback;
}

/**
 * Resolves the Trigger Source badge (`星舵触发` / `手动发起` / `本机终端`)
 * from explicit labels/source, `managedByBayclaw`, or run identifier prefixes.
 */
export function resolveTriggerSourceBadge(
  task: LocalAgentDisplayInput | null | undefined,
  fallbackTone: TriggerSourceTone = "local",
): TriggerSourceBadge {
  if (!task) {
    if (fallbackTone === "star") return { label: "星舵触发", tone: "star" };
    if (fallbackTone === "manual") return { label: "手动发起", tone: "manual" };
    return { label: "本机终端", tone: "local" };
  }

  const rawSource = (
    task.source ??
    task.labels?.["bayclaw.source"] ??
    ""
  )
    .trim()
    .toLowerCase();

  if (rawSource === "star" || rawSource === "helixhelm" || rawSource === "openclaw") {
    return { label: "星舵触发", tone: "star" };
  }
  if (
    rawSource === "manual" ||
    rawSource === "ui" ||
    rawSource === "self-check" ||
    rawSource === "monitor"
  ) {
    return { label: "手动发起", tone: "manual" };
  }

  const runHint = `${task.runId ?? ""} ${task.name ?? ""}`.trim().toLowerCase();
  if (task.managedByBayclaw) {
    if (
      runHint.startsWith("manual-") ||
      runHint.startsWith("self-check-") ||
      runHint.includes("manual-") ||
      runHint.includes("self-check-")
    ) {
      return { label: "手动发起", tone: "manual" };
    }
    return { label: "星舵触发", tone: "star" };
  }

  return { label: "本机终端", tone: "local" };
}

/**
 * Compact ES5-safe helper snippet defining `resolveAgentBadgeLabel(task, fallback)`
 * and `resolveTriggerSourceBadge(task, fallbackTone)` for embedded local pages.
 */
export function renderLocalAgentDisplayScriptSnippet(): string {
  return [
    "var AGENT_ID_LABELS = {",
    '  opencode: "OpenCode",',
    '  codex: "Codex",',
    '  "claude-code": "Claude Code",',
    '  claude: "Claude Code",',
    '  "kimi-cli": "Kimi CLI",',
    '  kimi: "Kimi CLI",',
    '  "gemini-cli": "Gemini CLI",',
    '  gemini: "Gemini CLI",',
    '  antigravity: "Antigravity",',
    '  agy: "Antigravity",',
    '  pi: "Pi",',
    '  "self-check": "连通性自检",',
    '  shell: "Shell",',
    '  zsh: "Shell",',
    '  bash: "Shell",',
    '  sh: "Shell",',
    '  fish: "Shell",',
    '  pwsh: "Shell",',
    '  powershell: "Shell",',
    '  cmd: "Shell"',
    "};",
    "function matchKnownAgentText(text) {",
    '  if (!text) return null;',
    "  var lower = String(text).toLowerCase();",
    '  if (/self[-_]?check|连通性自检/.test(lower)) return "连通性自检";',
    '  if (/(?:^|[^a-z0-9])opencode(?:[^a-z0-9]|$)/.test(lower)) return "OpenCode";',
    '  if (/(?:^|[^a-z0-9])codex(?:[^a-z0-9]|$)/.test(lower)) return "Codex";',
    '  if (/(?:^|[^a-z0-9])claude(?:-code)?(?:[^a-z0-9]|$)/.test(lower)) return "Claude Code";',
    '  if (/(?:^|[^a-z0-9])kimi(?:-cli)?(?:[^a-z0-9]|$)/.test(lower)) return "Kimi CLI";',
    '  if (/(?:^|[^a-z0-9])gemini(?:-cli)?(?:[^a-z0-9]|$)/.test(lower)) return "Gemini CLI";',
    '  if (/(?:^|[^a-z0-9])(?:antigravity|agy)(?:[^a-z0-9]|$)/.test(lower)) return "Antigravity";',
    '  if (/(?:^|[^a-z0-9])pi(?:[^a-z0-9]|$)/.test(lower)) return "Pi";',
    '  if (/(?:^|[^a-z0-9])(?:zsh|bash|sh|fish|pwsh|powershell|cmd)(?:[^a-z0-9]|$)/.test(lower)) return "Shell";',
    "  return null;",
    "}",
    "function resolveAgentBadgeLabel(task, fallback) {",
    '  var fb = fallback || "Shell";',
    "  if (!task || typeof task !== 'object') return fb;",
    '  var labelAgent = task.labels && typeof task.labels["bayclaw.agent"] === "string" ? task.labels["bayclaw.agent"] : "";',
    '  var rawAgent = String(task.agentId || labelAgent || "").trim();',
    "  if (rawAgent) {",
    "    var exact = AGENT_ID_LABELS[rawAgent.toLowerCase()];",
    "    if (exact) return exact;",
    "    var inferredAgent = matchKnownAgentText(rawAgent);",
    "    if (inferredAgent) return inferredAgent;",
    "    return rawAgent;",
    "  }",
    '  var fromCmd = matchKnownAgentText(task.command || "");',
    "  if (fromCmd) return fromCmd;",
    '  var fromRun = matchKnownAgentText((task.runId || "") + " " + (task.name || ""));',
    "  if (fromRun) return fromRun;",
    "  return fb;",
    "}",
    "function resolveTriggerSourceBadge(task, fallbackTone) {",
    "  if (!task || typeof task !== 'object') {",
    '    if (fallbackTone === "star") return { label: "星舵触发", tone: "star" };',
    '    if (fallbackTone === "manual") return { label: "手动发起", tone: "manual" };',
    '    return { label: "本机终端", tone: "local" };',
    "  }",
    '  var labelSource = task.labels && typeof task.labels["bayclaw.source"] === "string" ? task.labels["bayclaw.source"] : "";',
    '  var rawSource = String(task.source || labelSource || "").trim().toLowerCase();',
    '  if (rawSource === "star" || rawSource === "helixhelm" || rawSource === "openclaw") {',
    '    return { label: "星舵触发", tone: "star" };',
    "  }",
    '  if (rawSource === "manual" || rawSource === "ui" || rawSource === "self-check" || rawSource === "monitor") {',
    '    return { label: "手动发起", tone: "manual" };',
    "  }",
    '  var runHint = ((task.runId || "") + " " + (task.name || "")).trim().toLowerCase();',
    "  if (task.managedByBayclaw) {",
    '    if (runHint.indexOf("manual-") !== -1 || runHint.indexOf("self-check-") !== -1) {',
    '      return { label: "手动发起", tone: "manual" };',
    "    }",
    '    return { label: "星舵触发", tone: "star" };',
    "  }",
    '  return { label: "本机终端", tone: "local" };',
    "}",
  ].join("\n");
}
