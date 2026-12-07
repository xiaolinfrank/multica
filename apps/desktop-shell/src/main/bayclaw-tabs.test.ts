// @vitest-environment node
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BayClawTabManager,
  MAX_CLOSED_TABS,
  MAX_LIVE_TABS,
  MAX_OPEN_TABS,
  cleanTabTitle,
  deriveTabRouteInfo,
  loadPersistedBayClawTabs,
  normalizeTabResourceKey,
  savePersistedBayClawTabs,
} from "./bayclaw-tabs";

const SERVER = "https://bayclaw.example.com";
const SUBPATH_SERVER = "https://bayclaw.example.com/team";

function makeClock(start = 1_000): () => number {
  let current = start;
  return () => {
    current += 10;
    return current;
  };
}

describe("deriveTabRouteInfo", () => {
  it("classifies all workspace route kinds and friendly fallback titles", () => {
    const cases: Array<[string, string, string | null, string, string]> = [
      [`${SERVER}/acme`, "/acme", "acme", "home", "首页"],
      [`${SERVER}/acme/my-issues`, "/acme/my-issues", "acme", "home", "首页"],
      [`${SERVER}/acme/todos`, "/acme/todos", "acme", "home", "首页"],
      [`${SERVER}/acme/inbox?issue=MUL-1`, "/acme/inbox?issue=MUL-1", "acme", "inbox", "收件箱"],
      [`${SERVER}/acme/issues`, "/acme/issues", "acme", "issues", "任务"],
      [`${SERVER}/acme/issues/MUL-123#comment-2`, "/acme/issues/MUL-123#comment-2", "acme", "issues", "MUL-123"],
      [`${SERVER}/acme/issues/new`, "/acme/issues/new", "acme", "issues", "任务"],
      [`${SERVER}/acme/projects`, "/acme/projects", "acme", "projects", "项目"],
      [`${SERVER}/acme/cockpit`, "/acme/cockpit", "acme", "cockpit", "驾驶舱"],
      [`${SERVER}/acme/chat?session=s1`, "/acme/chat?session=s1", "acme", "chat", "对话"],
      [`${SERVER}/acme/agents`, "/acme/agents", "acme", "agents", "智能体"],
      [`${SERVER}/acme/settings`, "/acme/settings", "acme", "settings", "设置"],
      [`${SERVER}/acme/docs`, "/acme/docs", "acme", "docs", "文档"],
      [`${SERVER}/acme/unknown`, "/acme/unknown", "acme", "other", "贝壳"],
      [`${SERVER}/login`, "/login", null, "other", "贝壳"],
      [`${SERVER}/`, "/", null, "other", "贝壳"],
    ];

    for (const [url, path, workspaceSlug, routeKind, fallbackTitle] of cases) {
      expect(deriveTabRouteInfo(url, SERVER)).toEqual({
        path,
        workspaceSlug,
        routeKind,
        fallbackTitle,
      });
    }
  });

  it("strips a deployment base subpath while preserving query and hash", () => {
    expect(
      deriveTabRouteInfo(`${SUBPATH_SERVER}/acme/issues/BAY-9?tab=activity#c4`, SUBPATH_SERVER),
    ).toEqual({
      path: "/acme/issues/BAY-9?tab=activity#c4",
      workspaceSlug: "acme",
      routeKind: "issues",
      fallbackTitle: "BAY-9",
    });

    expect(deriveTabRouteInfo(SUBPATH_SERVER, SUBPATH_SERVER)).toEqual({
      path: "/",
      workspaceSlug: null,
      routeKind: "other",
      fallbackTitle: "贝壳",
    });
  });

  it("falls back safely for untrusted origins or invalid URLs", () => {
    expect(deriveTabRouteInfo("https://evil.example/acme/inbox", SERVER)).toEqual({
      path: "/",
      workspaceSlug: null,
      routeKind: "other",
      fallbackTitle: "贝壳",
    });
    expect(deriveTabRouteInfo("not a url", SERVER)).toEqual({
      path: "/",
      workspaceSlug: null,
      routeKind: "other",
      fallbackTitle: "贝壳",
    });
  });
});

describe("cleanTabTitle", () => {
  it("strips trailing Multica and BayClaw brand suffixes", () => {
    expect(cleanTabTitle("MUL-42 Fix login - Multica", "任务")).toBe("MUL-42 Fix login");
    expect(cleanTabTitle("Inbox | Multica", "收件箱")).toBe("Inbox");
    expect(cleanTabTitle("Roadmap - BayClaw", "项目")).toBe("Roadmap");
    expect(cleanTabTitle("Roadmap | BayClaw", "项目")).toBe("Roadmap");
    expect(cleanTabTitle("Roadmap — BayClaw", "项目")).toBe("Roadmap");
    expect(cleanTabTitle("Roadmap — Multica", "项目")).toBe("Roadmap");
  });

  it("falls back on raw URLs, empty strings, and bare brand titles", () => {
    expect(cleanTabTitle("https://bayclaw.example.com/acme/inbox", "收件箱")).toBe("收件箱");
    expect(cleanTabTitle("http://localhost:13000/acme/chat", "对话")).toBe("对话");
    expect(cleanTabTitle("", "贝壳")).toBe("贝壳");
    expect(cleanTabTitle("   \n\t  ", "贝壳")).toBe("贝壳");
    expect(cleanTabTitle(undefined, "任务")).toBe("任务");
    expect(cleanTabTitle(null, "任务")).toBe("任务");
    expect(cleanTabTitle("BayClaw", "首页")).toBe("首页");
    expect(cleanTabTitle(" - Multica", "首页")).toBe("首页");
  });

  it("truncates long titles safely to 80 characters without splitting surrogate pairs", () => {
    const longEmojiTitle = "🚀".repeat(95);
    const cleaned = cleanTabTitle(longEmojiTitle, "贝壳");
    expect(Array.from(cleaned).length).toBeLessThanOrEqual(80);
    expect(cleaned.endsWith("…")).toBe(true);
  });
});

describe("normalizeTabResourceKey", () => {
  it("normalizes pathnames without trailing slashes, query, or hash", () => {
    expect(normalizeTabResourceKey(`${SERVER}/acme/issues/MUL-1/?tab=1#c2`, SERVER)).toBe(
      "/acme/issues/MUL-1",
    );
    expect(normalizeTabResourceKey(`${SERVER}/`, SERVER)).toBe("/");
    expect(normalizeTabResourceKey(`${SUBPATH_SERVER}/acme/inbox/`, SUBPATH_SERVER)).toBe(
      "/acme/inbox",
    );
    expect(normalizeTabResourceKey(`${SUBPATH_SERVER}/`, SUBPATH_SERVER)).toBe("/");
    expect(normalizeTabResourceKey("https://evil.example/acme/inbox", SERVER)).toBe("/");
  });
});

describe("BayClawTabManager", () => {
  it("exports expected default limits", () => {
    expect(MAX_LIVE_TABS).toBe(8);
    expect(MAX_OPEN_TABS).toBe(24);
    expect(MAX_CLOSED_TABS).toBe(15);
  });

  it("opens tabs after the active tab, keeps pinned tabs first, and validates origin", () => {
    const mgr = new BayClawTabManager(SERVER, { now: makeClock() });
    const first = mgr.openTab(`${SERVER}/acme/inbox`).tab;
    const second = mgr.openTab(`${SERVER}/acme/issues`).tab;
    mgr.activateTab(first.id);
    const third = mgr.openTab(`${SERVER}/acme/projects`).tab;

    expect(mgr.getTabs().map((t) => t.id)).toEqual([first.id, third.id, second.id]);
    expect(mgr.getActiveTab()?.id).toBe(third.id);

    // Pin the first tab and open a new unpinned tab while pinned tab is active:
    // new tab should land at the first unpinned position (right after pinned tabs).
    mgr.togglePinTab(first.id);
    mgr.activateTab(first.id);
    const fourth = mgr.openTab(`${SERVER}/acme/chat`).tab;
    expect(mgr.getTabs().map((t) => t.id)).toEqual([first.id, fourth.id, third.id, second.id]);

    // Untrusted origin falls back to serverUrl.
    const unsafe = mgr.openTab("https://evil.example/phish").tab;
    expect(unsafe.url).toBe(SERVER);
  });

  it("deduplicates tabs when dedupe is true", () => {
    const mgr = new BayClawTabManager(SERVER, { now: makeClock() });
    const inbox = mgr.openTab(`${SERVER}/acme/inbox`).tab;
    const issues = mgr.openTab(`${SERVER}/acme/issues/MUL-1`).tab;
    expect(mgr.getActiveTab()?.id).toBe(issues.id);

    const dupBg = mgr.openTab(`${SERVER}/acme/inbox/?view=all`, {
      dedupe: true,
      activate: false,
    });
    expect(dupBg.created).toBe(false);
    expect(dupBg.tab.id).toBe(inbox.id);
    expect(mgr.getActiveTab()?.id).toBe(issues.id);

    const dupFg = mgr.openTab(`${SERVER}/acme/inbox/`, { dedupe: true });
    expect(dupFg.created).toBe(false);
    expect(dupFg.tab.id).toBe(inbox.id);
    expect(mgr.getActiveTab()?.id).toBe(inbox.id);
    expect(mgr.getTabs()).toHaveLength(2);
  });

  it("evicts least-recently-active live tabs when exceeding maxLiveTabs and revives on activation", () => {
    const mgr = new BayClawTabManager(SERVER, {
      now: makeClock(),
      maxLiveTabs: 3,
    });
    const t1 = mgr.openTab(`${SERVER}/acme/inbox`).tab;
    const t2 = mgr.openTab(`${SERVER}/acme/issues`).tab;
    const t3 = mgr.openTab(`${SERVER}/acme/projects`).tab;
    // Touch t1 so t2 becomes least recently active.
    mgr.activateTab(t1.id);

    const open4 = mgr.openTab(`${SERVER}/acme/chat`);
    expect(open4.evictedLiveTabIds).toEqual([t2.id]);
    expect(mgr.getTab(t2.id)?.live).toBe(false);
    expect(mgr.getTab(t1.id)?.live).toBe(true);
    expect(mgr.getTab(t3.id)?.live).toBe(true);
    expect(open4.tab.live).toBe(true);

    // Reviving t2 evicts t3 (oldest remaining non-active).
    const revived = mgr.activateTab(t2.id);
    expect(revived?.evictedLiveTabIds).toEqual([t3.id]);
    expect(mgr.getTab(t2.id)?.live).toBe(true);
    expect(mgr.getTab(t3.id)?.live).toBe(false);
  });

  it("enforces maxOpenTabs by reusing the oldest inactive unpinned tab", () => {
    const mgr = new BayClawTabManager(SERVER, {
      now: makeClock(),
      maxOpenTabs: 3,
    });
    const t1 = mgr.openTab(`${SERVER}/acme/inbox`).tab;
    const t2 = mgr.openTab(`${SERVER}/acme/issues`).tab;
    const t3 = mgr.openTab(`${SERVER}/acme/projects`).tab;
    mgr.togglePinTab(t1.id);

    // t2 is the oldest unpinned inactive tab (t3 is active, t1 is pinned).
    const result = mgr.openTab(`${SERVER}/acme/docs`);
    expect(result.created).toBe(false);
    expect(result.tab.id).toBe(t2.id);
    expect(result.tab.url).toBe(`${SERVER}/acme/docs`);
    expect(mgr.getTabs()).toHaveLength(3);
    expect(mgr.getActiveTab()?.id).toBe(t2.id);
    expect(mgr.getTab(t3.id)?.url).toBe(`${SERVER}/acme/projects`);
  });

  it("uses MRU fallback on close, protects pinned and last remaining tab, and reopens closed tabs", () => {
    const mgr = new BayClawTabManager(SERVER, { now: makeClock() });
    const t1 = mgr.openTab(`${SERVER}/acme/inbox`).tab;
    const t2 = mgr.openTab(`${SERVER}/acme/issues/MUL-1`, { title: "Fix bug" }).tab;
    const t3 = mgr.openTab(`${SERVER}/acme/projects`).tab;

    // Activate t1 then t3 so MRU behind t3 is t1 (not adjacent t2).
    mgr.activateTab(t1.id);
    mgr.activateTab(t3.id);

    const closedT3 = mgr.closeTab(t3.id);
    expect(closedT3?.closed.id).toBe(t3.id);
    expect(closedT3?.nextActiveTabId).toBe(t1.id);
    expect(mgr.getActiveTab()?.id).toBe(t1.id);

    // Pinned tab cannot be closed without force.
    mgr.togglePinTab(t1.id);
    expect(mgr.closeTab(t1.id)).toBeNull();

    // Close t2; now t1 is the only remaining tab.
    expect(mgr.closeTab(t2.id)?.closed.id).toBe(t2.id);
    mgr.togglePinTab(t1.id); // unpin t1
    expect(mgr.closeTab(t1.id)).toBeNull(); // single tab guard
    expect(mgr.closeTab(t1.id, { force: true })?.nextActiveTabId).toBeNull();

    // Reopen closed tabs in LIFO order: t1, then t2 (preserving custom title), then t3.
    const r1 = mgr.reopenClosedTab();
    expect(r1?.tab.url).toBe(`${SERVER}/acme/inbox`);
    const r2 = mgr.reopenClosedTab();
    expect(r2?.tab.url).toBe(`${SERVER}/acme/issues/MUL-1`);
    expect(r2?.tab.title).toBe("Fix bug");
    const r3 = mgr.reopenClosedTab();
    expect(r3?.tab.url).toBe(`${SERVER}/acme/projects`);
    expect(mgr.reopenClosedTab()).toBeNull();
  });

  it("bounds closedStack to MAX_CLOSED_TABS", () => {
    const mgr = new BayClawTabManager(SERVER, { now: makeClock() });
    mgr.openTab(`${SERVER}/acme/inbox`);
    for (let i = 1; i <= MAX_CLOSED_TABS + 5; i += 1) {
      const tab = mgr.openTab(`${SERVER}/acme/issues/MUL-${i}`).tab;
      mgr.closeTab(tab.id);
    }

    const reopenedUrls: string[] = [];
    let next = mgr.reopenClosedTab();
    while (next) {
      reopenedUrls.push(next.tab.url);
      next = mgr.reopenClosedTab();
    }
    expect(reopenedUrls).toHaveLength(MAX_CLOSED_TABS);
    expect(reopenedUrls[0]).toBe(`${SERVER}/acme/issues/MUL-${MAX_CLOSED_TABS + 5}`);
  });

  it("supports closeOtherTabs and closeTabsToRight while keeping pinned tabs", () => {
    const mgr = new BayClawTabManager(SERVER, { now: makeClock() });
    const p1 = mgr.openTab(`${SERVER}/acme/inbox`, { pinned: true }).tab;
    const t1 = mgr.openTab(`${SERVER}/acme/issues`).tab;
    const t2 = mgr.openTab(`${SERVER}/acme/projects`).tab;
    const t3 = mgr.openTab(`${SERVER}/acme/chat`).tab;

    const right = mgr.closeTabsToRight(t1.id);
    expect(right.closedIds).toEqual([t2.id, t3.id]);
    expect(right.activeTabId).toBe(t1.id);
    expect(mgr.getTabs().map((t) => t.id)).toEqual([p1.id, t1.id]);

    const t4 = mgr.openTab(`${SERVER}/acme/docs`).tab;
    const others = mgr.closeOtherTabs(t4.id);
    expect(others.closedIds).toEqual([t1.id]);
    expect(mgr.getTabs().map((t) => t.id)).toEqual([p1.id, t4.id]);
  });

  it("keeps pinned/unpinned partition invariant during togglePinTab and moveTab", () => {
    const mgr = new BayClawTabManager(SERVER, { now: makeClock() });
    const a = mgr.openTab(`${SERVER}/acme/inbox`, { pinned: true }).tab;
    const b = mgr.openTab(`${SERVER}/acme/chat`, { pinned: true }).tab;
    const c = mgr.openTab(`${SERVER}/acme/issues`).tab;
    const d = mgr.openTab(`${SERVER}/acme/projects`).tab;

    expect(mgr.getTabs().map((t) => t.id)).toEqual([a.id, b.id, c.id, d.id]);

    // Attempting to move pinned tab into unpinned zone clamps inside pinned partition.
    expect(mgr.moveTab(a.id, 99)).toBe(true);
    expect(mgr.getTabs().map((t) => t.id)).toEqual([b.id, a.id, c.id, d.id]);

    // Attempting to move unpinned tab into pinned zone clamps to first unpinned index.
    expect(mgr.moveTab(d.id, 0)).toBe(true);
    expect(mgr.getTabs().map((t) => t.id)).toEqual([b.id, a.id, d.id, c.id]);

    // Unpinning b moves it to the start of the unpinned group.
    mgr.togglePinTab(b.id);
    expect(mgr.getTabs().map((t) => t.id)).toEqual([a.id, b.id, d.id, c.id]);
    expect(mgr.getTabs().map((t) => t.pinned)).toEqual([true, false, false, false]);
  });

  it("supports duplicateTab, stepTab, metadata updates, hibernation, and resetToSingleTab", () => {
    const mgr = new BayClawTabManager(SERVER, { now: makeClock() });
    const t1 = mgr.openTab(`${SERVER}/acme/inbox`).tab;
    expect(t1.title).toBe("收件箱");

    // Fallback title updates when URL changes before a real page title arrives.
    expect(mgr.updateTabUrl(t1.id, `${SERVER}/acme/issues/MUL-7`)).toBe(true);
    expect(t1.title).toBe("MUL-7");
    expect(mgr.updateTabUrl(t1.id, "https://evil.example/nope")).toBe(false);

    // Real title locks out fallback overwrite on URL change.
    expect(mgr.updateTabTitle(t1.id, "Auth refactor - BayClaw")).toBe(true);
    expect(t1.title).toBe("Auth refactor");
    expect(mgr.updateTabTitle(t1.id, "https://bayclaw.example.com/acme/issues/MUL-7")).toBe(false);
    expect(t1.title).toBe("Auth refactor");

    expect(mgr.updateTabLoading(t1.id, true)).toBe(true);
    expect(mgr.updateTabLoading(t1.id, true)).toBe(false);

    const dup = mgr.duplicateTab(t1.id);
    expect(dup?.tab.url).toBe(t1.url);
    expect(dup?.tab.title).toBe("Auth refactor");
    expect(mgr.getTabs()).toHaveLength(2);

    // Cyclic stepping.
    expect(mgr.stepTab(1)?.tab.id).toBe(t1.id);
    expect(mgr.stepTab(-1)?.tab.id).toBe(dup?.tab.id);

    // Active tab cannot be marked hibernated; inactive tab can.
    mgr.markTabHibernated(dup!.tab.id);
    expect(mgr.getTab(dup!.tab.id)?.live).toBe(true);
    mgr.markTabHibernated(t1.id);
    expect(mgr.getTab(t1.id)?.live).toBe(false);

    const barState = mgr.toBarState({ canGoBack: true, canGoForward: false });
    expect(barState.activeTabId).toBe(dup!.tab.id);
    expect(barState.canGoBack).toBe(true);
    expect(barState.canGoForward).toBe(false);
    expect(barState.canReopenClosed).toBe(false);
    expect(barState.tabs.find((t) => t.id === t1.id)?.hibernated).toBe(true);

    const reset = mgr.resetToSingleTab(`${SERVER}/login`);
    expect(reset.removedTabIds).toEqual([t1.id]);
    expect(mgr.getTabs()).toHaveLength(1);
    expect(reset.keptTab.url).toBe(`${SERVER}/login`);
    expect(reset.keptTab.pinned).toBe(false);
  });

  it("resets stale custom tab title to route fallback when pathname changes", () => {
    const mgr = new BayClawTabManager(SERVER, { now: makeClock() });
    const tab = mgr.openTab(`${SERVER}/acme/issues/MUL-1`, {
      title: "Fix login bug",
    }).tab;
    expect(tab.title).toBe("Fix login bug");

    // Navigating to a different pathname resets title to the new route's fallback immediately.
    expect(mgr.updateTabUrl(tab.id, `${SERVER}/acme/inbox`)).toBe(true);
    expect(tab.title).toBe("收件箱");

    // A bare brand <title> after navigation keeps the route fallback.
    expect(mgr.updateTabTitle(tab.id, "BayClaw")).toBe(false);
    expect(tab.title).toBe("收件箱");

    // A meaningful page <title> replaces the fallback.
    expect(mgr.updateTabTitle(tab.id, "Inbox (3) - BayClaw")).toBe(true);
    expect(tab.title).toBe("Inbox (3)");

    // Same-pathname query/hash updates preserve the current custom title.
    expect(mgr.updateTabUrl(tab.id, `${SERVER}/acme/inbox?filter=unread`)).toBe(true);
    expect(tab.title).toBe("Inbox (3)");
  });

  it("serializes and restores tabs lazily with strict origin and route filtering", () => {
    const mgr = new BayClawTabManager(SERVER, { now: makeClock() });
    const t1 = mgr.openTab(`${SERVER}/acme/inbox`, { pinned: true }).tab;
    const t2 = mgr.openTab(`${SERVER}/acme/issues/MUL-99`, { title: "Ship tabs" }).tab;
    mgr.openTab(`${SERVER}/acme/projects`);
    mgr.activateTab(t2.id);

    const serialized = mgr.serialize();
    expect(serialized).toEqual({
      schemaVersion: 1,
      serverOrigin: SERVER,
      activeTabIndex: 1,
      tabs: [
        { url: `${SERVER}/acme/inbox`, title: "收件箱", pinned: true },
        { url: `${SERVER}/acme/issues/MUL-99`, title: "Ship tabs", pinned: false },
        { url: `${SERVER}/acme/projects`, title: "项目", pinned: false },
      ],
    });

    const restored = BayClawTabManager.restore(serialized, SERVER);
    expect(restored.getTabs()).toHaveLength(3);
    expect(restored.getActiveTab()?.url).toBe(`${SERVER}/acme/issues/MUL-99`);
    expect(restored.getActiveTab()?.title).toBe("Ship tabs");
    // Only the active tab is live on restore.
    expect(restored.getTabs().map((t) => t.live)).toEqual([false, true, false]);
    expect(restored.getTabs()[0]?.pinned).toBe(true);
    expect(t1.pinned).toBe(true);

    // Filters out login/auth/foreign URLs and preserves pinned-before-unpinned.
    const mixed = BayClawTabManager.restore(
      {
        schemaVersion: 1,
        serverOrigin: SERVER,
        activeTabIndex: 2,
        tabs: [
          { url: `${SERVER}/login?next=/acme`, title: "Login", pinned: false },
          { url: "https://other.example/acme/inbox", title: "Other", pinned: false },
          { url: `${SERVER}/acme/chat`, title: "Team Chat", pinned: false },
          { url: `${SERVER}/acme/inbox`, title: "收件箱", pinned: true },
        ],
      },
      SERVER,
    );
    expect(mixed.getTabs().map((t) => [t.url, t.pinned, t.live])).toEqual([
      [`${SERVER}/acme/inbox`, true, false],
      [`${SERVER}/acme/chat`, false, true],
    ]);

    // Origin mismatch or bad schemaVersion falls back cleanly to a single tab.
    const wrongOrigin = BayClawTabManager.restore(serialized, "https://other.example.com");
    expect(wrongOrigin.getTabs()).toHaveLength(1);
    expect(wrongOrigin.getTabs()[0]?.url).toBe("https://other.example.com");
    expect(wrongOrigin.getTabs()[0]?.live).toBe(true);

    const badVersion = BayClawTabManager.restore({ ...serialized, schemaVersion: 2 }, SERVER);
    expect(badVersion.getTabs()).toHaveLength(1);
    expect(badVersion.getTabs()[0]?.url).toBe(SERVER);
  });
});

describe("BayClaw tabs persistence helpers", () => {
  it("saves atomically with 0600 permissions and handles missing or corrupt files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bayclaw-tabs-"));
    const filePath = join(dir, "tabs.json");
    try {
      expect(loadPersistedBayClawTabs(filePath)).toBeNull();

      const payload = {
        schemaVersion: 1 as const,
        serverOrigin: SERVER,
        activeTabIndex: 0,
        tabs: [{ url: `${SERVER}/acme/inbox`, title: "收件箱", pinned: true }],
      };
      savePersistedBayClawTabs(filePath, payload);

      const info = await stat(filePath);
      expect(info.mode & 0o777).toBe(0o600);
      expect(loadPersistedBayClawTabs(filePath)).toEqual(payload);
      expect(await readFile(filePath, "utf8")).toContain('"schemaVersion": 1');

      await writeFile(filePath, "{corrupt json", "utf8");
      expect(loadPersistedBayClawTabs(filePath)).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
