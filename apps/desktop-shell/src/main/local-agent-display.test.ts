// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  renderLocalAgentDisplayScriptSnippet,
  resolveAgentBadgeLabel,
  resolveTriggerSourceBadge,
} from "./local-agent-display";

describe("resolveAgentBadgeLabel", () => {
  it("maps explicit agentIds to display labels", () => {
    expect(resolveAgentBadgeLabel({ agentId: "opencode" })).toBe("OpenCode");
    expect(resolveAgentBadgeLabel({ agentId: "codex" })).toBe("Codex");
    expect(resolveAgentBadgeLabel({ agentId: "claude-code" })).toBe("Claude Code");
    expect(resolveAgentBadgeLabel({ agentId: "kimi-cli" })).toBe("Kimi CLI");
    expect(resolveAgentBadgeLabel({ agentId: "gemini-cli" })).toBe("Gemini CLI");
    expect(resolveAgentBadgeLabel({ agentId: "antigravity" })).toBe("Antigravity");
    expect(resolveAgentBadgeLabel({ agentId: "self-check" })).toBe("连通性自检");
    expect(resolveAgentBadgeLabel({ agentId: "zsh" })).toBe("Shell");
  });

  it("infers agent labels from command or runId when agentId is missing", () => {
    expect(resolveAgentBadgeLabel({ command: "/usr/local/bin/opencode run --auto" })).toBe("OpenCode");
    expect(resolveAgentBadgeLabel({ command: "codex exec --full-auto" })).toBe("Codex");
    expect(resolveAgentBadgeLabel({ command: "claude -p 'hello'" })).toBe("Claude Code");
    expect(resolveAgentBadgeLabel({ command: "kimi --print" })).toBe("Kimi CLI");
    expect(resolveAgentBadgeLabel({ command: "gemini -p 'hi'" })).toBe("Gemini CLI");
    expect(resolveAgentBadgeLabel({ command: "antigravity run" })).toBe("Antigravity");
    expect(resolveAgentBadgeLabel({ runId: "self-check-123" })).toBe("连通性自检");
    expect(resolveAgentBadgeLabel({ command: "/bin/zsh -l" })).toBe("Shell");
    expect(resolveAgentBadgeLabel({ command: "python3 build.py" })).toBe("Shell");
  });
});

describe("resolveTriggerSourceBadge", () => {
  it("distinguishes star, manual, and unmanaged local terminals", () => {
    expect(resolveTriggerSourceBadge({ source: "star", managedByBayclaw: true })).toEqual({
      label: "星舵触发",
      tone: "star",
    });
    expect(resolveTriggerSourceBadge({ source: "manual", managedByBayclaw: true })).toEqual({
      label: "手动发起",
      tone: "manual",
    });
    expect(resolveTriggerSourceBadge({ managedByBayclaw: true, runId: "manual-codex-1" })).toEqual({
      label: "手动发起",
      tone: "manual",
    });
    expect(resolveTriggerSourceBadge({ managedByBayclaw: true, runId: "worker-alpha" })).toEqual({
      label: "星舵触发",
      tone: "star",
    });
    expect(resolveTriggerSourceBadge({ managedByBayclaw: false, name: "zsh" })).toEqual({
      label: "本机终端",
      tone: "local",
    });
  });

  it("embeds syntactically valid ES5 browser helper code", () => {
    const snippet = renderLocalAgentDisplayScriptSnippet();
    const fn = new Function(
      `${snippet}; return { resolveAgentBadgeLabel: resolveAgentBadgeLabel, resolveTriggerSourceBadge: resolveTriggerSourceBadge };`,
    ) as () => {
      resolveAgentBadgeLabel: typeof resolveAgentBadgeLabel;
      resolveTriggerSourceBadge: typeof resolveTriggerSourceBadge;
    };
    const api = fn();
    expect(api.resolveAgentBadgeLabel({ command: "codex exec" })).toBe("Codex");
    expect(api.resolveAgentBadgeLabel({ command: "antigravity --help" })).toBe("Antigravity");
    expect(api.resolveTriggerSourceBadge({ source: "star" })).toEqual({
      label: "星舵触发",
      tone: "star",
    });
    expect(api.resolveTriggerSourceBadge({ source: "manual" })).toEqual({
      label: "手动发起",
      tone: "manual",
    });
    expect(api.resolveTriggerSourceBadge({ managedByBayclaw: false })).toEqual({
      label: "本机终端",
      tone: "local",
    });
  });
});
