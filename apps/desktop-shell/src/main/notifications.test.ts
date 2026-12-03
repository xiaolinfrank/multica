// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  NotificationGate,
  buildNotificationTargetPath,
  buildNotificationTargetUrl,
  extractWorkspaceSlugFromUrl,
  formatDockBadge,
  isViewingNotificationDestination,
  normalizeBadgeCount,
  parseNativeNotificationPayload,
} from "./notifications";

const SERVER = "https://bayclaw.example.com";

function inboxPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    slug: "acme",
    itemId: "item-1",
    issueKey: "MUL-1",
    title: "New inbox item",
    body: "You were assigned MUL-1",
    ...overrides,
  };
}

function chatPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    slug: "acme",
    itemId: "msg-1",
    chatSessionId: "session-1",
    title: "New chat reply",
    body: "Hello",
    ...overrides,
  };
}

describe("parseNativeNotificationPayload", () => {
  it("accepts an inbox payload", () => {
    expect(parseNativeNotificationPayload(inboxPayload())).toEqual({
      slug: "acme",
      itemId: "item-1",
      title: "New inbox item",
      body: "You were assigned MUL-1",
      issueKey: "MUL-1",
    });
  });

  it("accepts a chat payload and drops any issueKey", () => {
    expect(
      parseNativeNotificationPayload(chatPayload({ issueKey: "MUL-2" })),
    ).toEqual({
      slug: "acme",
      itemId: "msg-1",
      title: "New chat reply",
      body: "Hello",
      chatSessionId: "session-1",
    });
  });

  it("allows an empty slug and empty body", () => {
    expect(
      parseNativeNotificationPayload(inboxPayload({ slug: "", body: "" })),
    ).toMatchObject({ slug: "", body: "" });
  });

  it("rejects non-objects and missing fields", () => {
    expect(parseNativeNotificationPayload(null)).toBeNull();
    expect(parseNativeNotificationPayload("payload")).toBeNull();
    expect(parseNativeNotificationPayload([])).toBeNull();
    expect(parseNativeNotificationPayload(inboxPayload({ itemId: undefined }))).toBeNull();
    expect(parseNativeNotificationPayload(inboxPayload({ title: undefined }))).toBeNull();
    expect(parseNativeNotificationPayload(inboxPayload({ body: undefined }))).toBeNull();
  });

  it("rejects unsafe slugs", () => {
    for (const slug of ["a/b", "a\\b", "a?b", "a#b", "..", "../acme", "ac\u0000me", "acme\u007f"]) {
      expect(parseNativeNotificationPayload(inboxPayload({ slug }))).toBeNull();
    }
    expect(parseNativeNotificationPayload(inboxPayload({ slug: "a".repeat(257) }))).toBeNull();
    expect(parseNativeNotificationPayload(inboxPayload({ slug: "a".repeat(256) }))).not.toBeNull();
  });

  it("requires a non-empty bounded itemId", () => {
    expect(parseNativeNotificationPayload(inboxPayload({ itemId: "" }))).toBeNull();
    expect(parseNativeNotificationPayload(inboxPayload({ itemId: "   " }))).toBeNull();
    expect(parseNativeNotificationPayload(inboxPayload({ itemId: 7 }))).toBeNull();
    expect(
      parseNativeNotificationPayload(inboxPayload({ itemId: "x".repeat(257) })),
    ).toBeNull();
    expect(
      parseNativeNotificationPayload(inboxPayload({ itemId: "x".repeat(256) })),
    ).not.toBeNull();
  });

  it("requires a non-empty bounded title and a bounded body", () => {
    expect(parseNativeNotificationPayload(inboxPayload({ title: "" }))).toBeNull();
    expect(parseNativeNotificationPayload(inboxPayload({ title: "  " }))).toBeNull();
    expect(
      parseNativeNotificationPayload(inboxPayload({ title: "t".repeat(513) })),
    ).toBeNull();
    expect(
      parseNativeNotificationPayload(inboxPayload({ title: "t".repeat(512) })),
    ).not.toBeNull();
    expect(
      parseNativeNotificationPayload(inboxPayload({ body: "b".repeat(2001) })),
    ).toBeNull();
    expect(
      parseNativeNotificationPayload(inboxPayload({ body: "b".repeat(2000) })),
    ).not.toBeNull();
  });

  it("requires exactly one usable target", () => {
    expect(parseNativeNotificationPayload(inboxPayload({ issueKey: undefined }))).toBeNull();
    expect(parseNativeNotificationPayload(inboxPayload({ issueKey: "  " }))).toBeNull();
    expect(parseNativeNotificationPayload(chatPayload({ chatSessionId: "" }))).toBeNull();
    expect(parseNativeNotificationPayload(chatPayload({ chatSessionId: " " }))).toBeNull();
    expect(
      parseNativeNotificationPayload(chatPayload({ chatSessionId: "s".repeat(257) })),
    ).toBeNull();
  });
});

describe("buildNotificationTargetPath", () => {
  it("returns null without a slug", () => {
    expect(buildNotificationTargetPath({ slug: "", issueKey: "MUL-1" })).toBeNull();
  });

  it("routes chat replies to the encoded session", () => {
    expect(buildNotificationTargetPath({ slug: "acme", chatSessionId: "a b/c" })).toBe(
      "/acme/chat?session=a%20b%2Fc",
    );
  });

  it("routes inbox items to the encoded issue key", () => {
    expect(buildNotificationTargetPath({ slug: "acme", issueKey: "MUL 1&x" })).toBe(
      "/acme/inbox?issue=MUL%201%26x",
    );
  });

  it("percent-encodes special characters in the workspace slug", () => {
    expect(buildNotificationTargetPath({ slug: "my team%1", issueKey: "MUL-1" })).toBe(
      "/my%20team%251/inbox?issue=MUL-1",
    );
  });

  it("returns null without a target", () => {
    expect(buildNotificationTargetPath({ slug: "acme" })).toBeNull();
  });
});

describe("buildNotificationTargetUrl", () => {
  it("joins the server URL and target path", () => {
    expect(
      buildNotificationTargetUrl({ slug: "acme", issueKey: "MUL-1" }, SERVER),
    ).toBe(`${SERVER}/acme/inbox?issue=MUL-1`);
  });

  it("preserves a deployment subpath", () => {
    expect(
      buildNotificationTargetUrl(
        { slug: "acme", chatSessionId: "s1" },
        "https://bayclaw.example.com/bayclaw/",
      ),
    ).toBe("https://bayclaw.example.com/bayclaw/acme/chat?session=s1");
  });

  it("returns null for an empty server URL, missing slug, or missing target", () => {
    expect(buildNotificationTargetUrl({ slug: "acme", issueKey: "MUL-1" }, "")).toBeNull();
    expect(buildNotificationTargetUrl({ slug: "", issueKey: "MUL-1" }, SERVER)).toBeNull();
    expect(buildNotificationTargetUrl({ slug: "acme" }, SERVER)).toBeNull();
  });
});

describe("extractWorkspaceSlugFromUrl", () => {
  it("returns the first path segment of a trusted workspace URL", () => {
    expect(extractWorkspaceSlugFromUrl(`${SERVER}/acme/inbox`, SERVER)).toBe("acme");
    expect(extractWorkspaceSlugFromUrl(`${SERVER}/my-team/issues/MUL-1`, SERVER)).toBe(
      "my-team",
    );
    expect(extractWorkspaceSlugFromUrl(`${SERVER}/acme`, SERVER)).toBe("acme");
  });

  it("matches origin case-insensitively but not other origins", () => {
    expect(
      extractWorkspaceSlugFromUrl("https://BAYCLAW.example.com/acme/inbox", SERVER),
    ).toBe("acme");
    expect(
      extractWorkspaceSlugFromUrl("https://evil.example.com/acme/inbox", SERVER),
    ).toBeNull();
    expect(extractWorkspaceSlugFromUrl("not a url", SERVER)).toBeNull();
    expect(extractWorkspaceSlugFromUrl("", SERVER)).toBeNull();
  });

  it("strips a deployment base path", () => {
    const base = "https://bayclaw.example.com/bayclaw";
    expect(extractWorkspaceSlugFromUrl(`${base}/acme/inbox`, base)).toBe("acme");
    expect(extractWorkspaceSlugFromUrl(`${base}/login`, base)).toBeNull();
  });

  it("rejects global pre-workspace routes", () => {
    for (const route of [
      "login",
      "signup",
      "invite",
      "new-workspace",
      "downloads",
      "api",
      "auth",
    ]) {
      expect(extractWorkspaceSlugFromUrl(`${SERVER}/${route}`, SERVER)).toBeNull();
    }
  });

  it("rejects non-slug first segments and empty paths", () => {
    expect(extractWorkspaceSlugFromUrl(`${SERVER}/`, SERVER)).toBeNull();
    expect(extractWorkspaceSlugFromUrl(`${SERVER}/Acme/inbox`, SERVER)).toBeNull();
    expect(extractWorkspaceSlugFromUrl(`${SERVER}/ac_me/inbox`, SERVER)).toBeNull();
    expect(extractWorkspaceSlugFromUrl(`${SERVER}/acme%20team/inbox`, SERVER)).toBeNull();
  });
});

describe("isViewingNotificationDestination", () => {
  it("suppresses an inbox banner on the matching foreground inbox", () => {
    expect(
      isViewingNotificationDestination(`${SERVER}/acme/inbox`, { slug: "acme" }, SERVER),
    ).toBe(true);
    expect(
      isViewingNotificationDestination(
        `${SERVER}/acme/inbox?view=active`,
        { slug: "acme" },
        SERVER,
      ),
    ).toBe(true);
  });

  it("shows when the inbox is filtered to archived or snoozed", () => {
    for (const view of ["archived", "snoozed"]) {
      expect(
        isViewingNotificationDestination(
          `${SERVER}/acme/inbox?view=${view}`,
          { slug: "acme" },
          SERVER,
        ),
      ).toBe(false);
    }
  });

  it("shows on another workspace, another page, or an untrusted origin", () => {
    expect(
      isViewingNotificationDestination(`${SERVER}/other/inbox`, { slug: "acme" }, SERVER),
    ).toBe(false);
    for (const path of ["cockpit", "issues/MUL-1", "todos", "settings"]) {
      expect(
        isViewingNotificationDestination(
          `${SERVER}/acme/${path}`,
          { slug: "acme" },
          SERVER,
        ),
      ).toBe(false);
    }
    expect(
      isViewingNotificationDestination(
        "https://evil.example.com/acme/inbox",
        { slug: "acme" },
        SERVER,
      ),
    ).toBe(false);
  });

  it("suppresses chat replies only for the matching session", () => {
    expect(
      isViewingNotificationDestination(
        `${SERVER}/acme/chat`,
        { slug: "acme", chatSessionId: "s1" },
        SERVER,
      ),
    ).toBe(true);
    expect(
      isViewingNotificationDestination(
        `${SERVER}/acme/chat?session=s1`,
        { slug: "acme", chatSessionId: "s1" },
        SERVER,
      ),
    ).toBe(true);
    expect(
      isViewingNotificationDestination(
        `${SERVER}/acme/chat?session=s2`,
        { slug: "acme", chatSessionId: "s1" },
        SERVER,
      ),
    ).toBe(false);
    expect(
      isViewingNotificationDestination(
        `${SERVER}/acme/inbox`,
        { slug: "acme", chatSessionId: "s1" },
        SERVER,
      ),
    ).toBe(false);
  });

  it("matches any workspace when the source slug is unresolved", () => {
    expect(
      isViewingNotificationDestination(`${SERVER}/other/inbox`, { slug: "" }, SERVER),
    ).toBe(true);
    expect(
      isViewingNotificationDestination(
        `${SERVER}/other/chat?session=s1`,
        { slug: "", chatSessionId: "s1" },
        SERVER,
      ),
    ).toBe(true);
    expect(
      isViewingNotificationDestination(`${SERVER}/login`, { slug: "" }, SERVER),
    ).toBe(false);
  });
});

describe("NotificationGate", () => {
  it("shows a new item once and remembers it", () => {
    const gate = new NotificationGate();
    expect(gate.shouldShow("item-1", false)).toBe(true);
    expect(gate.shouldShow("item-1", false)).toBe(false);
  });

  it("records an item suppressed by the active destination", () => {
    const gate = new NotificationGate();
    expect(gate.shouldShow("item-1", true)).toBe(false);
    expect(gate.shouldShow("item-1", false)).toBe(false);
  });

  it("ignores blank item ids", () => {
    const gate = new NotificationGate();
    expect(gate.shouldShow("", false)).toBe(false);
    expect(gate.shouldShow("   ", false)).toBe(false);
  });

  it("evicts the least recently used item past the bound", () => {
    const gate = new NotificationGate(2);
    expect(gate.shouldShow("a", false)).toBe(true);
    expect(gate.shouldShow("b", false)).toBe(true);
    // Touch "a" so the next insertion evicts "b" instead.
    expect(gate.shouldShow("a", false)).toBe(false);
    expect(gate.shouldShow("c", false)).toBe(true);
    expect(gate.shouldShow("a", false)).toBe(false);
    expect(gate.shouldShow("b", false)).toBe(true);
  });

  it("forgets everything on reset", () => {
    const gate = new NotificationGate();
    expect(gate.shouldShow("item-1", false)).toBe(true);
    gate.reset();
    expect(gate.shouldShow("item-1", false)).toBe(true);
  });
});

describe("badge formatting", () => {
  it("normalizes counts", () => {
    expect(normalizeBadgeCount(3.7)).toBe(3);
    expect(normalizeBadgeCount(-4)).toBe(0);
    expect(normalizeBadgeCount(Number.NaN)).toBe(0);
    expect(normalizeBadgeCount(Number.POSITIVE_INFINITY)).toBe(0);
    expect(normalizeBadgeCount("5")).toBe(0);
    expect(normalizeBadgeCount(undefined)).toBe(0);
  });

  it("formats the dock badge with the 99+ cap", () => {
    expect(formatDockBadge(0)).toBe("");
    expect(formatDockBadge(1)).toBe("1");
    expect(formatDockBadge(99)).toBe("99");
    expect(formatDockBadge(100)).toBe("99+");
    expect(formatDockBadge(-1)).toBe("");
  });
});
