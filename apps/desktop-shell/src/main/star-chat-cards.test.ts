// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { StarLocalAgentCardSummary } from "../shared/types";
import {
  extractHcRunNameFromCommand,
  extractLocalAgentRunIdFromUrl,
  matchCardTerminal,
  renderStarChatCardBootstrapScript,
} from "./star-chat-cards";

describe("extractLocalAgentRunIdFromUrl", () => {
  it("extracts valid run IDs from localhost, 127.0.0.1, and bayclaw-local-agent URLs", () => {
    expect(extractLocalAgentRunIdFromUrl("http://127.0.0.1:41234/local-agent/run-abc_1.2")).toBe(
      "run-abc_1.2",
    );
    expect(extractLocalAgentRunIdFromUrl("http://localhost:3000/local-agent/task-99?tab=term")).toBe(
      "task-99",
    );
    expect(extractLocalAgentRunIdFromUrl("bayclaw-local-agent://run/manual-codex-1")).toBe(
      "manual-codex-1",
    );
  });

  it("rejects untrusted hosts, wrong paths, and path traversal run IDs", () => {
    expect(extractLocalAgentRunIdFromUrl("https://evil.example.com/local-agent/run-1")).toBeNull();
    expect(extractLocalAgentRunIdFromUrl("http://127.0.0.1:3000/local-agent/../etc")).toBeNull();
    expect(extractLocalAgentRunIdFromUrl("http://127.0.0.1:3000/local-agent/run-1/extra")).toBeNull();
    expect(extractLocalAgentRunIdFromUrl("bayclaw-local-agent://other/run-1")).toBeNull();
    expect(extractLocalAgentRunIdFromUrl("bayclaw-local-agent://run/..")).toBeNull();
    expect(extractLocalAgentRunIdFromUrl("not-a-url")).toBeNull();
  });
});

describe("extractHcRunNameFromCommand", () => {
  it("extracts run names from hc run --name forms", () => {
    expect(extractHcRunNameFromCommand("hc run --bg --name worker-1 -- opencode run")).toBe(
      "worker-1",
    );
    expect(extractHcRunNameFromCommand('hc run --name="run_42.a" -- codex exec')).toBe(
      "run_42.a",
    );
    expect(extractHcRunNameFromCommand("hc run --name='manual-claude-1'")).toBe(
      "manual-claude-1",
    );
  });

  it("rejects non-hc commands and invalid run names", () => {
    expect(extractHcRunNameFromCommand("echo --name worker-1")).toBeNull();
    expect(extractHcRunNameFromCommand("hc run --name ../bad")).toBeNull();
    expect(extractHcRunNameFromCommand("hc run --name bad/path")).toBeNull();
    expect(extractHcRunNameFromCommand("hc ls")).toBeNull();
  });
});

describe("matchCardTerminal", () => {
  const cards: StarLocalAgentCardSummary[] = [
    {
      address: "t-1",
      name: "worker-alpha",
      runId: "run-alpha",
      title: "分析数据",
      agentId: "opencode",
      status: "working",
      alive: true,
      managedByBayclaw: true,
      updatedAt: "2026-12-06T00:00:00.000Z",
    },
    {
      address: "t-2",
      name: "worker-beta",
      status: "blocked",
      alive: true,
      managedByBayclaw: true,
      updatedAt: "2026-12-06T00:01:00.000Z",
    },
  ];

  it("matches by exact address, runId, name, and case-insensitive fallback", () => {
    expect(matchCardTerminal("t-1", cards)?.address).toBe("t-1");
    expect(matchCardTerminal("run-alpha", cards)?.address).toBe("t-1");
    expect(matchCardTerminal("worker-beta", cards)?.address).toBe("t-2");
    expect(matchCardTerminal("RUN-ALPHA", cards)?.address).toBe("t-1");
    expect(matchCardTerminal("missing", cards)).toBeNull();
  });
});

describe("renderStarChatCardBootstrapScript", () => {
  const script = renderStarChatCardBootstrapScript();

  it("is idempotent, uses closed ShadowRoot, talks only to starDesktopAPI, and avoids HTML sinks", () => {
    expect(script).toContain("__bayclawNativeLocalAgentsPluginActive");
    expect(script).toContain("__bayclawStarChatCardsInstalled");
    expect(script).toContain("window.starDesktopAPI");
    expect(script).toContain("getLocalAgentCards");
    expect(script).toContain("onLocalAgentCardsChanged");
    expect(script).toContain("openLocalAgentDrawer");
    expect(script).toContain('attachShadow({ mode: "closed" })');
    expect(script).toContain("MutationObserver");
    expect(script).toContain("var(--popover, #fbf9f4)");
    expect(script).toContain("var(--border, #dddcd1)");
    expect(script).toContain("var(--foreground, #183a37)");
    expect(script).toContain("var(--accent, #f4ad82)");
    expect(script).toContain("星舵触发");
    expect(script).toContain("手动发起");
    expect(script).toContain("OpenCode");
    expect(script).toContain("连通性自检");
    expect(script).toContain("查看实时终端 →");
    expect(script).toContain("立即确认 →");
    expect(script).not.toContain("innerHTML");
    expect(script).not.toContain("outerHTML");
    expect(script).not.toContain("insertAdjacentHTML");
    expect(() => new Function(script)).not.toThrow();
  });
});
