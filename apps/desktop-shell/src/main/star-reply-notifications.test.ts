// @vitest-environment node
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import type { StarNotificationPayload } from "../shared/types";
import {
  buildStarSessionPath,
  buildStarSessionUrl,
  extractStarNotificationFromGatewayFrame,
  extractStarReplyPreviewText,
  extractStarSessionFromUrl,
  isViewingStarNotificationDestination,
  parseStarAgentSessionKey,
  parseStarNotificationPayload,
  renderStarReplyObserverScript,
} from "./star-reply-notifications";

const LOCAL_ENTRY = "http://127.0.0.1:19889";
const SUBPATH_ENTRY = "https://star.example.com/star";

describe("parseStarNotificationPayload", () => {
  it("accepts a full payload, trims fields, and drops unknown keys", () => {
    expect(
      parseStarNotificationPayload({
        id: "  star:run:r-1  ",
        title: "  星舵 · 调研助手  ",
        body: "  已完成分析  ",
        sessionKey: "  agent:researcher:weixin:dm:42  ",
        agentId: "  researcher_1  ",
        runId: "  r-1  ",
        tone: "error",
        extra: "dropped",
      }),
    ).toEqual({
      id: "star:run:r-1",
      title: "星舵 · 调研助手",
      body: "已完成分析",
      sessionKey: "agent:researcher:weixin:dm:42",
      agentId: "researcher_1",
      runId: "r-1",
      tone: "error",
    });
  });

  it("accepts a minimal payload with empty body and defaults tone to reply", () => {
    expect(
      parseStarNotificationPayload({
        id: "star:1",
        title: "星舵回复完成",
        body: "   ",
      }),
    ).toEqual({
      id: "star:1",
      title: "星舵回复完成",
      body: "",
      tone: "reply",
    });

    expect(
      parseStarNotificationPayload({
        id: "star:2",
        title: "星舵回复完成",
        body: "ok",
        tone: "unexpected",
      }),
    ).toMatchObject({ tone: "reply" });
  });

  it.each(["local", "bayclaw"])("accepts a reminder for a %s todo", (todoSource) => {
    expect(parseStarNotificationPayload({
      id: "reminder-1",
      title: "Todo reminder",
      body: "Review the report",
      tone: "reminder",
      todoId: "  todo_1.2-3  ",
      todoSource,
    })).toEqual({
      id: "reminder-1",
      title: "Todo reminder",
      body: "Review the report",
      tone: "reminder",
      todoId: "todo_1.2-3",
      todoSource,
    });
  });

  it.each([undefined, 42, " ", "todo\u0000id", "todo\n", "todo id", "../todo", "..", "a".repeat(129)])(
    "drops malformed todo ID %j and its source",
    (todoId) => {
      expect(parseStarNotificationPayload({
        id: "reminder-1",
        title: "Todo reminder",
        body: "Review the report",
        tone: "reminder",
        todoId,
        todoSource: "bayclaw",
      })).toEqual({
        id: "reminder-1",
        title: "Todo reminder",
        body: "Review the report",
        tone: "reminder",
      });
    },
  );

  it("keeps a 128-character todo ID and drops an invalid source", () => {
    const todoId = "a".repeat(128);
    expect(parseStarNotificationPayload({
      id: "reminder-1",
      title: "Todo reminder",
      body: "Review the report",
      tone: "reminder",
      todoId,
      todoSource: "other",
    })).toEqual({
      id: "reminder-1",
      title: "Todo reminder",
      body: "Review the report",
      tone: "reminder",
      todoId,
    });
  });

  it("rejects missing or invalid id even when runId is present", () => {
    expect(parseStarNotificationPayload(null)).toBeNull();
    expect(parseStarNotificationPayload("text")).toBeNull();
    expect(parseStarNotificationPayload([])).toBeNull();
    expect(
      parseStarNotificationPayload({
        runId: "run-123",
        title: "星舵回复完成",
        body: "hello",
      }),
    ).toBeNull();
    expect(
      parseStarNotificationPayload({
        id: "   ",
        runId: "run-123",
        title: "星舵回复完成",
        body: "hello",
      }),
    ).toBeNull();
  });

  it("rejects oversized fields and control characters", () => {
    expect(
      parseStarNotificationPayload({
        id: "a".repeat(257),
        title: "ok",
        body: "ok",
      }),
    ).toBeNull();
    expect(
      parseStarNotificationPayload({
        id: "a".repeat(256),
        title: "ok",
        body: "ok",
      }),
    ).not.toBeNull();

    expect(
      parseStarNotificationPayload({
        id: "id-1",
        title: "t".repeat(257),
        body: "ok",
      }),
    ).toBeNull();

    expect(
      parseStarNotificationPayload({
        id: "id-1",
        title: "ok",
        body: "b".repeat(2001),
      }),
    ).toBeNull();
    expect(
      parseStarNotificationPayload({
        id: "id-1",
        title: "ok",
        body: "b".repeat(2000),
      }),
    ).not.toBeNull();

    expect(
      parseStarNotificationPayload({
        id: "id\u0000bad",
        title: "ok",
        body: "ok",
      }),
    ).toBeNull();

    expect(
      parseStarNotificationPayload({
        id: "id-1",
        title: "ok",
        body: "ok",
        sessionKey: "agent:main:bad\u0007key",
      }),
    ).toBeNull();

    expect(
      parseStarNotificationPayload({
        id: "id-1",
        title: "ok",
        body: "ok",
        sessionKey: "k".repeat(513),
      }),
    ).toBeNull();

    expect(
      parseStarNotificationPayload({
        id: "id-1",
        title: "ok",
        body: "ok",
        sessionKey: 123,
      }),
    ).toBeNull();
  });

  it("ignores invalid or empty optional agentId and runId without failing", () => {
    expect(
      parseStarNotificationPayload({
        id: "id-1",
        title: "ok",
        body: "hello",
        sessionKey: "   ",
        agentId: "bad/agent id",
        runId: "",
      }),
    ).toEqual({
      id: "id-1",
      title: "ok",
      body: "hello",
      tone: "reply",
    });

    expect(
      parseStarNotificationPayload({
        id: "id-2",
        title: "ok",
        body: "hello",
        agentId: "a".repeat(129),
        runId: "r".repeat(257),
      }),
    ).toEqual({
      id: "id-2",
      title: "ok",
      body: "hello",
      tone: "reply",
    });
  });
});

describe("parseStarAgentSessionKey / buildStarSessionPath / buildStarSessionUrl", () => {
  it("parses canonical main, global, multi-segment, and subagent keys", () => {
    expect(parseStarAgentSessionKey("agent:main:main")).toEqual({
      agentId: "main",
      rest: "main",
      isMain: true,
      isSubagent: false,
    });
    expect(parseStarAgentSessionKey("agent:ops:global")).toEqual({
      agentId: "ops",
      rest: "global",
      isMain: true,
      isSubagent: false,
    });
    expect(parseStarAgentSessionKey("agent:main:weixin:dm:123")).toEqual({
      agentId: "main",
      rest: "weixin:dm:123",
      isMain: false,
      isSubagent: false,
    });
    expect(parseStarAgentSessionKey("agent:researcher:subagent:abc")).toEqual({
      agentId: "researcher",
      rest: "subagent:abc",
      isMain: false,
      isSubagent: true,
    });
    expect(parseStarAgentSessionKey("agent:researcher:thread:subagent:xyz")).toEqual({
      agentId: "researcher",
      rest: "thread:subagent:xyz",
      isMain: false,
      isSubagent: true,
    });
  });

  it("supports bare main/global when paired with a valid fallback agentId", () => {
    expect(parseStarAgentSessionKey("main", "researcher")).toEqual({
      agentId: "researcher",
      rest: "main",
      isMain: true,
      isSubagent: false,
    });
    expect(parseStarAgentSessionKey("global", "ops-1")).toEqual({
      agentId: "ops-1",
      rest: "global",
      isMain: true,
      isSubagent: false,
    });
    expect(parseStarAgentSessionKey("main")).toBeNull();
    expect(parseStarAgentSessionKey("main", "bad/id")).toBeNull();
    expect(parseStarAgentSessionKey("other:main:main")).toBeNull();
  });

  it("builds Control UI SPA paths with proper encoding and rejects empty segments", () => {
    expect(buildStarSessionPath("agent:main:main")).toBe("/chat/main");
    expect(buildStarSessionPath("agent:researcher:global")).toBe("/chat/researcher");
    expect(buildStarSessionPath("main", "analyst")).toBe("/chat/analyst");
    expect(buildStarSessionPath("agent:main:weixin:dm:123")).toBe(
      "/chat/main/~key/weixin/dm/123",
    );
    expect(buildStarSessionPath("agent:my.agent:dm:user+1/name space")).toBe(
      "/chat/my.agent/~key/dm/user%2B1%2Fname%20space",
    );
    expect(buildStarSessionPath("agent:main:a::b")).toBeNull();
    expect(buildStarSessionPath("agent:main:..:secret")).toBeNull();
    expect(buildStarSessionPath(undefined)).toBeNull();
  });

  it("builds same-origin session URLs and preserves entry base path prefixes", () => {
    expect(buildStarSessionUrl(LOCAL_ENTRY, "agent:main:main")).toBe(
      "http://127.0.0.1:19889/chat/main",
    );
    expect(buildStarSessionUrl(`${LOCAL_ENTRY}/`, "agent:main:weixin:dm:123")).toBe(
      "http://127.0.0.1:19889/chat/main/~key/weixin/dm/123",
    );
    expect(
      buildStarSessionUrl(`${SUBPATH_ENTRY}/`, "agent:researcher:thread:t-9"),
    ).toBe("https://star.example.com/star/chat/researcher/~key/thread/t-9");
    expect(buildStarSessionUrl("javascript:alert(1)", "agent:main:main")).toBeNull();
    expect(buildStarSessionUrl("not-a-url", "agent:main:main")).toBeNull();
  });
});

describe("extractStarSessionFromUrl & isViewingStarNotificationDestination", () => {
  it("parses root, chat, dashboard, ~key, and slug URLs", () => {
    expect(extractStarSessionFromUrl(`${LOCAL_ENTRY}/`, LOCAL_ENTRY)).toEqual({
      agentId: "main",
      sessionKey: "agent:main:main",
      isMain: true,
    });
    expect(extractStarSessionFromUrl(`${LOCAL_ENTRY}/chat`, LOCAL_ENTRY)).toEqual({
      agentId: "main",
      sessionKey: "agent:main:main",
      isMain: true,
    });
    expect(extractStarSessionFromUrl(`${LOCAL_ENTRY}/chat/researcher`, LOCAL_ENTRY)).toEqual({
      agentId: "researcher",
      sessionKey: "agent:researcher:main",
      isMain: true,
    });
    expect(
      extractStarSessionFromUrl(`${LOCAL_ENTRY}/dashboard/researcher`, LOCAL_ENTRY),
    ).toEqual({
      agentId: "researcher",
      sessionKey: "agent:researcher:main",
      isMain: true,
    });
    expect(
      extractStarSessionFromUrl(
        `${LOCAL_ENTRY}/chat/main/~key/weixin/dm/123`,
        LOCAL_ENTRY,
      ),
    ).toEqual({
      agentId: "main",
      sessionKey: "agent:main:weixin:dm:123",
      isMain: false,
    });
    expect(
      extractStarSessionFromUrl(
        `${LOCAL_ENTRY}/chat/main/project-plan-a1b2c3d4`,
        LOCAL_ENTRY,
      ),
    ).toEqual({
      agentId: "main",
      sessionKey: "agent:main:project-plan-a1b2c3d4",
      isMain: false,
    });
    expect(
      extractStarSessionFromUrl(`${SUBPATH_ENTRY}/chat/main`, SUBPATH_ENTRY),
    ).toEqual({
      agentId: "main",
      sessionKey: "agent:main:main",
      isMain: true,
    });
  });

  it("rejects mismatched origins, outside base paths, and non-chat routes", () => {
    expect(
      extractStarSessionFromUrl("https://evil.example.com/chat/main", LOCAL_ENTRY),
    ).toBeNull();
    expect(
      extractStarSessionFromUrl("https://star.example.com/other/chat/main", SUBPATH_ENTRY),
    ).toBeNull();
    expect(extractStarSessionFromUrl(`${LOCAL_ENTRY}/settings`, LOCAL_ENTRY)).toBeNull();
    expect(extractStarSessionFromUrl(`${LOCAL_ENTRY}/chat/main/~key`, LOCAL_ENTRY)).toBeNull();
  });

  it("suppresses only when viewing the exact session or short-UUID slug match", () => {
    expect(
      isViewingStarNotificationDestination(
        `${LOCAL_ENTRY}/chat/main`,
        { sessionKey: "agent:main:main" },
        LOCAL_ENTRY,
      ),
    ).toBe(true);
    expect(
      isViewingStarNotificationDestination(
        `${LOCAL_ENTRY}/`,
        { sessionKey: "agent:main:global" },
        LOCAL_ENTRY,
      ),
    ).toBe(true);
    expect(
      isViewingStarNotificationDestination(
        `${LOCAL_ENTRY}/chat/main/~key/weixin/dm/123`,
        { sessionKey: "agent:MAIN:weixin:dm:123" },
        LOCAL_ENTRY,
      ),
    ).toBe(true);

    // Short-UUID slug URL matching UUID prefix or suffix
    expect(
      isViewingStarNotificationDestination(
        `${LOCAL_ENTRY}/chat/main/quarterly-review-a1b2c3d4`,
        { sessionKey: "agent:main:a1b2c3d4-1234-5678-90ab-cdef12345678" },
        LOCAL_ENTRY,
      ),
    ).toBe(true);
    expect(
      isViewingStarNotificationDestination(
        `${LOCAL_ENTRY}/chat/main/quarterly-review-12345678`,
        { sessionKey: "agent:main:thread:a1b2c3d4-1234-5678-90ab-cdef12345678" },
        LOCAL_ENTRY,
      ),
    ).toBe(true);
    expect(
      isViewingStarNotificationDestination(
        `${LOCAL_ENTRY}/chat/other/quarterly-review-a1b2c3d4`,
        { sessionKey: "agent:main:a1b2c3d4-1234-5678-90ab-cdef12345678" },
        LOCAL_ENTRY,
      ),
    ).toBe(false);

    // Different sessions must not be suppressed
    expect(
      isViewingStarNotificationDestination(
        `${LOCAL_ENTRY}/chat/main/~key/weixin/dm/a1b2c3d4`,
        { sessionKey: "agent:main:slack:dm:a1b2c3d4" },
        LOCAL_ENTRY,
      ),
    ).toBe(false);
    expect(
      isViewingStarNotificationDestination(
        `${LOCAL_ENTRY}/chat/main`,
        { sessionKey: "agent:main:weixin:dm:123" },
        LOCAL_ENTRY,
      ),
    ).toBe(false);
    expect(
      isViewingStarNotificationDestination(
        "https://other.example.com/chat/main",
        { sessionKey: "agent:main:main" },
        LOCAL_ENTRY,
      ),
    ).toBe(false);
    expect(
      isViewingStarNotificationDestination(
        "",
        { sessionKey: "agent:main:main" },
        LOCAL_ENTRY,
      ),
    ).toBe(false);
  });

  it.each([SUBPATH_ENTRY, `${SUBPATH_ENTRY}/chat/main`])(
    "keeps reminder and todo notifications visible on %s",
    (url) => {
      const destination = { sessionKey: "agent:main:main" };
      expect(isViewingStarNotificationDestination(url, destination, SUBPATH_ENTRY)).toBe(true);
      expect(isViewingStarNotificationDestination(
        url,
        { ...destination, tone: "reminder" },
        SUBPATH_ENTRY,
      )).toBe(false);
      expect(isViewingStarNotificationDestination(
        url,
        { ...destination, tone: "reply", todoId: "todo-1" },
        SUBPATH_ENTRY,
      )).toBe(false);
    },
  );

  it("handles missing sessionKey by checking whether currentUrl is a Star chat/root page", () => {
    expect(
      isViewingStarNotificationDestination(`${LOCAL_ENTRY}/chat/main`, {}, LOCAL_ENTRY),
    ).toBe(true);
    expect(
      isViewingStarNotificationDestination(`${LOCAL_ENTRY}/settings`, {}, LOCAL_ENTRY),
    ).toBe(false);
    expect(
      isViewingStarNotificationDestination(
        "https://evil.example.com/chat/main",
        {},
        LOCAL_ENTRY,
      ),
    ).toBe(false);
  });
});

describe("extractStarReplyPreviewText", () => {
  it("extracts string content and strips markdown formatting cleanly", () => {
    const preview = extractStarReplyPreviewText({
      content: "## 结论\n\n**测试通过**，详情见 [报告](https://example.com)：\n```ts\nconst ok = true;\n```\n> 状态 `green`",
    });
    expect(preview).toBe("结论 测试通过，详情见 报告： const ok = true; 状态 green");
  });

  it("collects only text blocks from multi-block content arrays", () => {
    const preview = extractStarReplyPreviewText({
      content: [
        { type: "thinking", text: "internal chain of thought" },
        { type: "toolCall", text: "run_shell" },
        { type: "tool_use", text: "search" },
        { type: "text", text: "第一段结果" },
        { type: "text", text: "第二段结论" },
      ],
    });
    expect(preview).toBe("第一段结果 第二段结论");
  });

  it("suppresses NO_REPLY and HEARTBEAT_OK even when fallbackPreview exists", () => {
    expect(extractStarReplyPreviewText({ content: "  NO_REPLY  " }, "old preview")).toBe("");
    expect(extractStarReplyPreviewText({ content: "HEARTBEAT_OK" }, "old preview")).toBe("");
    expect(extractStarReplyPreviewText({ content: "**NO_REPLY**" }, "old preview")).toBe("");
    expect(extractStarReplyPreviewText({}, "HEARTBEAT_OK")).toBe("");
  });

  it("falls back to fallbackPreview when message has no text blocks", () => {
    expect(
      extractStarReplyPreviewText(
        { content: [{ type: "toolCall", text: "ls" }] },
        "  已为你整理 **3 条要点**  ",
      ),
    ).toBe("已为你整理 3 条要点");
  });

  it("truncates long previews with an ellipsis", () => {
    const long = "a".repeat(200);
    const preview = extractStarReplyPreviewText({ content: long }, undefined, 140);
    expect(preview.length).toBe(140);
    expect(preview.endsWith("…")).toBe(true);
    expect(preview).toBe(`${"a".repeat(139)}…`);
  });
});

describe("extractStarNotificationFromGatewayFrame", () => {
  it("parses chat final frames with deterministic runId and metadata enrichment", () => {
    const metadata = {
      agentNames: new Map([["researcher", "药物调研助手"]]),
      sessionTitles: new Map([["agent:researcher:thread:t1", "靶点调研"]]),
    };

    const withSessionTitle = extractStarNotificationFromGatewayFrame(
      {
        type: "event",
        event: "chat",
        payload: {
          state: "final",
          runId: "run-42",
          sessionKey: "agent:researcher:thread:t1",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "已完成 **PD-1** 管线梳理。" }],
          },
        },
      },
      metadata,
    );
    expect(withSessionTitle).toEqual({
      id: "star:run:run-42",
      title: "星舵 · 靶点调研",
      body: "已完成 PD-1 管线梳理。",
      sessionKey: "agent:researcher:thread:t1",
      agentId: "researcher",
      runId: "run-42",
      tone: "reply",
    });

    const withAgentFallback = extractStarNotificationFromGatewayFrame(
      {
        type: "event",
        event: "chat",
        payload: {
          state: "final",
          runId: "run-43",
          sessionKey: "agent:researcher:main",
          message: { role: "assistant", content: "准备就绪" },
        },
      },
      metadata,
    );
    expect(withAgentFallback?.title).toBe("星舵 · 药物调研助手");

    const withDefaultTitle = extractStarNotificationFromGatewayFrame({
      type: "event",
      event: "chat",
      payload: {
        state: "final",
        runId: "run-44",
        sessionKey: "agent:unknown:main",
        message: { role: "assistant", content: "完成" },
      },
    });
    expect(withDefaultTitle?.title).toBe("星舵回复完成");
  });

  it("parses chat error frames with errorMessage or default body", () => {
    const errWithMessage = extractStarNotificationFromGatewayFrame(
      {
        type: "event",
        event: "chat",
        payload: {
          state: "error",
          runId: "run-err-1",
          sessionKey: "agent:main:main",
          errorMessage: "Rate limit exceeded",
        },
      },
      { sessionTitles: new Map([["agent:main:main", "主会话"]]) },
    );
    expect(errWithMessage).toEqual({
      id: "star:run:run-err-1",
      title: "星舵 · 主会话",
      body: "Rate limit exceeded",
      sessionKey: "agent:main:main",
      agentId: "main",
      runId: "run-err-1",
      tone: "error",
    });

    const errFallback = extractStarNotificationFromGatewayFrame({
      type: "event",
      event: "chat",
      payload: {
        state: "error",
        sessionKey: "agent:main:main",
      },
    });
    expect(errFallback).toEqual({
      id: "star:err:agent:main:main",
      title: "星舵回复异常",
      body: "任务执行中断，请查看详情",
      sessionKey: "agent:main:main",
      agentId: "main",
      tone: "error",
    });
  });

  it("ignores chat delta, aborted, non-assistant, empty, and subagent frames", () => {
    expect(
      extractStarNotificationFromGatewayFrame({
        type: "event",
        event: "chat",
        payload: {
          state: "delta",
          runId: "r1",
          sessionKey: "agent:main:main",
          message: { role: "assistant", content: "partial" },
        },
      }),
    ).toBeNull();

    expect(
      extractStarNotificationFromGatewayFrame({
        type: "event",
        event: "chat",
        payload: {
          state: "aborted",
          runId: "r2",
          sessionKey: "agent:main:main",
          message: { role: "assistant", content: "stopped" },
        },
      }),
    ).toBeNull();

    expect(
      extractStarNotificationFromGatewayFrame({
        type: "event",
        event: "chat",
        payload: {
          state: "final",
          runId: "r3",
          sessionKey: "agent:main:subagent:worker-1",
          message: { role: "assistant", content: "subagent done" },
        },
      }),
    ).toBeNull();

    expect(
      extractStarNotificationFromGatewayFrame({
        type: "event",
        event: "chat",
        payload: {
          state: "final",
          runId: "r4",
          sessionKey: "agent:main:main",
          message: { role: "user", content: "hello" },
        },
      }),
    ).toBeNull();

    expect(
      extractStarNotificationFromGatewayFrame({
        type: "event",
        event: "chat",
        payload: {
          state: "final",
          runId: "r5",
          sessionKey: "agent:main:main",
          message: { role: "assistant", content: "NO_REPLY" },
        },
      }),
    ).toBeNull();
  });

  it("produces identical star:run:<runId> ids for chat final and session.message", () => {
    const chatFinal = extractStarNotificationFromGatewayFrame({
      type: "event",
      event: "chat",
      payload: {
        state: "final",
        runId: "run-shared-99",
        sessionKey: "agent:main:weixin:dm:7",
        message: { role: "assistant", content: "报告已生成" },
      },
    });

    const sessionMsg = extractStarNotificationFromGatewayFrame({
      type: "event",
      event: "session.message",
      payload: {
        sessionKey: "agent:main:weixin:dm:7",
        session: {
          key: "agent:main:weixin:dm:7",
          derivedTitle: "微信私聊",
          hasActiveRun: false,
        },
        message: {
          role: "assistant",
          stopReason: "end_turn",
          content: [{ type: "text", text: "报告已生成" }],
          __openclaw: { runId: "run-shared-99", id: "msg-77" },
        },
      },
    });

    expect(chatFinal?.id).toBe("star:run:run-shared-99");
    expect(sessionMsg?.id).toBe("star:run:run-shared-99");
    expect(sessionMsg).toEqual({
      id: "star:run:run-shared-99",
      title: "星舵 · 微信私聊",
      body: "报告已生成",
      sessionKey: "agent:main:weixin:dm:7",
      agentId: "main",
      runId: "run-shared-99",
      tone: "reply",
    });
  });

  it("ignores intermediate, active-run, user, and subagent session.message frames", () => {
    const base = {
      type: "event",
      event: "session.message",
      payload: {
        sessionKey: "agent:main:main",
        message: { role: "assistant", content: "working..." },
      },
    };

    expect(
      extractStarNotificationFromGatewayFrame({
        ...base,
        payload: {
          ...base.payload,
          message: { role: "assistant", stopReason: "toolUse", content: "calling tool" },
        },
      }),
    ).toBeNull();

    expect(
      extractStarNotificationFromGatewayFrame({
        ...base,
        payload: {
          ...base.payload,
          message: { role: "assistant", stopReason: "tool_use", content: "calling tool" },
        },
      }),
    ).toBeNull();

    expect(
      extractStarNotificationFromGatewayFrame({
        ...base,
        payload: { ...base.payload, hasActiveRun: true },
      }),
    ).toBeNull();

    expect(
      extractStarNotificationFromGatewayFrame({
        ...base,
        payload: { ...base.payload, session: { hasActiveRun: true } },
      }),
    ).toBeNull();

    expect(
      extractStarNotificationFromGatewayFrame({
        ...base,
        payload: {
          ...base.payload,
          message: { role: "user", content: "user prompt" },
        },
      }),
    ).toBeNull();

    expect(
      extractStarNotificationFromGatewayFrame({
        ...base,
        payload: {
          ...base.payload,
          sessionKey: "agent:main:subagent:abc",
        },
      }),
    ).toBeNull();
  });

  it("still notifies on session.message with explicit terminal stopReason even if hasActiveRun is true", () => {
    for (const stopReason of ["stop", "length", "end_turn", "endTurn"] as const) {
      const result = extractStarNotificationFromGatewayFrame({
        type: "event",
        event: "session.message",
        payload: {
          sessionKey: "agent:main:weixin:dm:9",
          hasActiveRun: true,
          session: { hasActiveRun: true, derivedTitle: "微信协作" },
          message: {
            role: "assistant",
            stopReason,
            content: [{ type: "text", text: `完成 (${stopReason})` }],
            __openclaw: { runId: `run-term-${stopReason}` },
          },
        },
      });
      expect(result).toEqual({
        id: `star:run:run-term-${stopReason}`,
        title: "星舵 · 微信协作",
        body: `完成 (${stopReason})`,
        sessionKey: "agent:main:weixin:dm:9",
        agentId: "main",
        runId: `run-term-${stopReason}`,
        tone: "reply",
      });
    }

    // toolUse or missing stopReason with hasActiveRun: true remain suppressed.
    expect(
      extractStarNotificationFromGatewayFrame({
        type: "event",
        event: "session.message",
        payload: {
          sessionKey: "agent:main:weixin:dm:9",
          hasActiveRun: true,
          message: {
            role: "assistant",
            stopReason: "toolUse",
            content: "calling tool",
          },
        },
      }),
    ).toBeNull();

    expect(
      extractStarNotificationFromGatewayFrame({
        type: "event",
        event: "session.message",
        payload: {
          sessionKey: "agent:main:weixin:dm:9",
          hasActiveRun: true,
          message: {
            role: "assistant",
            content: "still streaming",
          },
        },
      }),
    ).toBeNull();
  });

  it("uses messageId or preview fallback id for session.message without runId", () => {
    const withMsgId = extractStarNotificationFromGatewayFrame({
      type: "event",
      event: "session.message",
      payload: {
        sessionKey: "agent:main:main",
        messageId: "m-101",
        session: { label: "日常对话", lastMessagePreview: "来自预览的文本" },
        message: { role: "assistant", content: [] },
      },
    });
    expect(withMsgId).toEqual({
      id: "star:msg:m-101",
      title: "星舵 · 日常对话",
      body: "来自预览的文本",
      sessionKey: "agent:main:main",
      agentId: "main",
      tone: "reply",
    });
  });
});

interface FakeSocketInstance {
  url: string;
  emitMessage: (data: unknown) => void;
}

function createObserverHarness(
  script: string,
  locationHref = "http://127.0.0.1:19889/chat/main",
) {
  const showNotification = vi.fn<(payload: StarNotificationPayload) => void>();
  const pushState = vi.fn();
  const dispatchedEvents: Array<{ type: string; detail?: unknown }> = [];
  const windowListeners = new Map<string, Array<(ev: unknown) => void>>();

  class FakeWebSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;

    readonly url: string;
    private readonly listeners = new Map<string, Array<(ev: { data: unknown }) => void>>();

    constructor(url: string) {
      this.url = url;
    }

    addEventListener(type: string, listener: (ev: { data: unknown }) => void): void {
      const list = this.listeners.get(type) ?? [];
      list.push(listener);
      this.listeners.set(type, list);
    }

    emitMessage(data: unknown): void {
      for (const listener of this.listeners.get("message") ?? []) {
        listener({ data });
      }
    }
  }

  class FakePopStateEvent {
    readonly type: string;
    constructor(type: string) {
      this.type = type;
    }
  }

  const parsedLocation = new URL(locationHref);
  const windowObj: Record<string, unknown> = {
    location: {
      href: parsedLocation.href,
      host: parsedLocation.host,
      hostname: parsedLocation.hostname,
      origin: parsedLocation.origin,
    },
    WebSocket: FakeWebSocket,
    starDesktopAPI: { showNotification },
    history: { pushState },
    addEventListener(type: string, listener: (ev: unknown) => void) {
      const list = windowListeners.get(type) ?? [];
      list.push(listener);
      windowListeners.set(type, list);
    },
    dispatchEvent(ev: { type: string; detail?: unknown }) {
      dispatchedEvents.push(ev);
      for (const listener of windowListeners.get(ev.type) ?? []) {
        listener(ev);
      }
      return true;
    },
  };

  const sandbox: Record<string, unknown> = {
    window: windowObj,
    URL,
    PopStateEvent: FakePopStateEvent,
    Map,
    Set,
    Proxy,
    Reflect,
    JSON,
    Math,
    String,
    Array,
    Boolean,
  };

  vm.runInNewContext(script, sandbox);

  const WrappedWebSocket = windowObj.WebSocket as typeof FakeWebSocket;
  return {
    windowObj,
    NativeWebSocket: FakeWebSocket,
    WrappedWebSocket,
    showNotification,
    pushState,
    dispatchedEvents,
    openSocket: (url: string): FakeSocketInstance =>
      new WrappedWebSocket(url) as unknown as FakeSocketInstance,
    rerunScript: () => vm.runInNewContext(script, sandbox),
  };
}

describe("renderStarReplyObserverScript (VM execution)", () => {
  it("preserves WebSocket statics, prototype, name, length, and instanceof", () => {
    const harness = createObserverHarness(renderStarReplyObserverScript());
    const { WrappedWebSocket, NativeWebSocket } = harness;

    expect(WrappedWebSocket.CONNECTING).toBe(0);
    expect(WrappedWebSocket.OPEN).toBe(1);
    expect(WrappedWebSocket.CLOSING).toBe(2);
    expect(WrappedWebSocket.CLOSED).toBe(3);
    expect(WrappedWebSocket.prototype).toBe(NativeWebSocket.prototype);
    expect(WrappedWebSocket.name).toBe("FakeWebSocket");
    expect(WrappedWebSocket.length).toBe(1);

    const ws = new WrappedWebSocket("ws://127.0.0.1:18789/ws");
    expect(ws instanceof WrappedWebSocket).toBe(true);
    expect(ws instanceof NativeWebSocket).toBe(true);
  });

  it("captures metadata from res frames and deduplicates chat final + session.message by runId", () => {
    const harness = createObserverHarness(renderStarReplyObserverScript());
    // Re-running must be a no-op (idempotent guard).
    harness.rerunScript();

    const ws = harness.openSocket("ws://127.0.0.1:18789/gateway");

    // Passive metadata from `res` frames
    ws.emitMessage(
      JSON.stringify({
        type: "res",
        id: "req-1",
        ok: true,
        payload: {
          agents: [{ id: "researcher", identity: { name: "临床调研助手" } }],
          sessions: [
            { key: "agent:researcher:thread:abc", derivedTitle: "三期临床方案" },
          ],
        },
      }),
    );

    // Streaming delta is ignored
    ws.emitMessage(
      JSON.stringify({
        type: "event",
        event: "chat",
        payload: {
          state: "delta",
          runId: "run-500",
          sessionKey: "agent:researcher:thread:abc",
          message: { role: "assistant", content: "正在整理..." },
        },
      }),
    );
    expect(harness.showNotification).not.toHaveBeenCalled();

    // Completed `chat` final triggers notification once with enriched title & sanitized body
    ws.emitMessage(
      JSON.stringify({
        type: "event",
        event: "chat",
        payload: {
          state: "final",
          runId: "run-500",
          sessionKey: "agent:researcher:thread:abc",
          message: {
            role: "assistant",
            content: [
              { type: "thinking", text: "hidden" },
              { type: "text", text: "## 结论\n**终点设计**已完成。" },
            ],
          },
        },
      }),
    );

    // Follow-up `session.message` with the exact same `runId` is deduplicated
    ws.emitMessage(
      JSON.stringify({
        type: "event",
        event: "session.message",
        payload: {
          sessionKey: "agent:researcher:thread:abc",
          message: {
            role: "assistant",
            stopReason: "end_turn",
            content: "终点设计已完成。",
            __openclaw: { runId: "run-500", id: "msg-500" },
          },
        },
      }),
    );

    expect(harness.showNotification).toHaveBeenCalledTimes(1);
    expect(harness.showNotification).toHaveBeenCalledWith({
      id: "star:run:run-500",
      title: "星舵 · 三期临床方案",
      body: "结论 终点设计已完成。",
      sessionKey: "agent:researcher:thread:abc",
      agentId: "researcher",
      runId: "run-500",
      tone: "reply",
    });

    // Agent display name fallback when session has no title
    ws.emitMessage(
      JSON.stringify({
        type: "event",
        event: "chat",
        payload: {
          state: "final",
          runId: "run-501",
          sessionKey: "agent:researcher:main",
          message: { role: "assistant", content: "主会话已完成" },
        },
      }),
    );
    expect(harness.showNotification).toHaveBeenCalledTimes(2);
    expect(harness.showNotification).toHaveBeenLastCalledWith({
      id: "star:run:run-501",
      title: "星舵 · 临床调研助手",
      body: "主会话已完成",
      sessionKey: "agent:researcher:main",
      agentId: "researcher",
      runId: "run-501",
      tone: "reply",
    });
  });

  it("ignores non-Star external WebSocket URLs and observes remote same-host Star sockets", () => {
    const harness = createObserverHarness(
      renderStarReplyObserverScript(),
      "https://star.example.com/chat/main",
    );

    const externalSocket = harness.openSocket("wss://analytics.thirdparty.example/ws");
    externalSocket.emitMessage(
      JSON.stringify({
        type: "event",
        event: "chat",
        payload: {
          state: "final",
          runId: "run-ext",
          sessionKey: "agent:main:main",
          message: { role: "assistant", content: "should be ignored" },
        },
      }),
    );
    expect(harness.showNotification).not.toHaveBeenCalled();

    const sameHostSocket = harness.openSocket("wss://star.example.com/gateway");
    sameHostSocket.emitMessage(
      JSON.stringify({
        type: "event",
        event: "chat",
        payload: {
          state: "final",
          runId: "run-remote",
          sessionKey: "agent:main:main",
          message: { role: "assistant", content: "remote reply ok" },
        },
      }),
    );
    expect(harness.showNotification).toHaveBeenCalledTimes(1);
    expect(harness.showNotification).toHaveBeenCalledWith({
      id: "star:run:run-remote",
      title: "星舵回复完成",
      body: "remote reply ok",
      sessionKey: "agent:main:main",
      agentId: "main",
      runId: "run-remote",
      tone: "reply",
    });
  });

  it("supports zero-reload SPA navigation via bayclaw:star-navigate-session", () => {
    const harness = createObserverHarness(renderStarReplyObserverScript());

    const dispatch = harness.windowObj.dispatchEvent as (ev: {
      type: string;
      detail?: unknown;
    }) => void;

    dispatch({ type: "bayclaw:star-navigate-session", detail: "//evil.example.com" });
    expect(harness.pushState).not.toHaveBeenCalled();

    dispatch({
      type: "bayclaw:star-navigate-session",
      detail: { path: "/chat/main/~key/weixin/dm/123" },
    });
    expect(harness.pushState).toHaveBeenCalledWith(
      null,
      "",
      "/chat/main/~key/weixin/dm/123",
    );
    expect(harness.dispatchedEvents.some((ev) => ev.type === "popstate")).toBe(true);
  });
});

describe("preload/star.ts sandbox safety & observer sync", () => {
  const preloadPath = path.resolve(__dirname, "../preload/star.ts");
  const preloadSource = readFileSync(preloadPath, "utf8");

  it("only imports from electron at runtime (sandbox: true compatible)", () => {
    const runtimeImports = [...preloadSource.matchAll(/^import\s+(?!type\b).*from\s+["']([^"']+)["'];/gm)].map(
      (m) => m[1],
    );
    expect(runtimeImports).toEqual(["electron"]);
    expect(preloadSource).not.toMatch(/\brequire\s*\(/);
  });

  it("keeps inline STAR_REPLY_OBSERVER_SCRIPT identical to renderStarReplyObserverScript()", () => {
    const match = preloadSource.match(
      /const STAR_REPLY_OBSERVER_SCRIPT = (`[\s\S]*?`);\n\ntry \{/,
    );
    expect(match).not.toBeNull();
    const preloadScript = vm.runInNewContext(match![1]) as string;
    expect(preloadScript).toBe(renderStarReplyObserverScript());

    // Execute the preload script directly in a fresh VM to confirm runtime parity.
    const harness = createObserverHarness(preloadScript);
    const ws = harness.openSocket("ws://127.0.0.1:18789/ws");
    ws.emitMessage(
      JSON.stringify({
        type: "event",
        event: "chat",
        payload: {
          state: "final",
          runId: "run-preload-check",
          sessionKey: "agent:main:main",
          message: { role: "assistant", content: "preload ok" },
        },
      }),
    );
    expect(harness.showNotification).toHaveBeenCalledTimes(1);
    expect(harness.showNotification).toHaveBeenCalledWith({
      id: "star:run:run-preload-check",
      title: "星舵回复完成",
      body: "preload ok",
      sessionKey: "agent:main:main",
      agentId: "main",
      runId: "run-preload-check",
      tone: "reply",
    });
  });
});
