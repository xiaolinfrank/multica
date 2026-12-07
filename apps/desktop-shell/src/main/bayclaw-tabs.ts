import fs from "node:fs";
import path from "node:path";
import type {
  BayClawTabBarState,
  BayClawTabRouteKind,
  BayClawTabSummary,
  OpenTabOptions,
} from "../shared/types";
import { isSameServerOrigin, serverOrigin } from "../shared/url-protocol";
import { extractWorkspaceSlugFromUrl } from "./notifications";

/** Maximum number of tabs kept mounted with live WebContentsViews at once. */
export const MAX_LIVE_TABS = 8;

/** Maximum number of simultaneously open BayClaw tabs. */
export const MAX_OPEN_TABS = 24;

/** Maximum number of recently closed tabs remembered for Cmd/Ctrl+Shift+T. */
export const MAX_CLOSED_TABS = 15;

const MAX_TITLE_CHARS = 80;

const TRAILING_BRAND_SUFFIX = /\s*(?:-|–|—|\|)\s*(?:Multica|BayClaw)\s*$/i;
const BARE_BRAND_TITLE = /^(?:Multica|BayClaw)$/i;
const RAW_URL_TITLE = /^https?:\/\//i;
const CONTROL_AND_WHITESPACE = /[\p{Cc}\s]+/gu;
const ISSUE_IDENTIFIER_PATTERN = /^[A-Za-z][A-Za-z0-9]{0,15}-\d+$/;

const EXCLUDED_RESTORE_FIRST_SEGMENTS = new Set(["login", "signup", "auth"]);

export interface TabRouteInfo {
  path: string;
  workspaceSlug: string | null;
  routeKind: BayClawTabRouteKind;
  fallbackTitle: string;
}

export interface TabRecord {
  id: string;
  url: string;
  path: string;
  title: string;
  pinned: boolean;
  loading: boolean;
  live: boolean;
  routeKind: BayClawTabRouteKind;
  workspaceSlug: string | null;
  lastActiveAt: number;
}

export interface ClosedTabEntry {
  url: string;
  title: string;
  pinned: boolean;
}

export interface PersistedBayClawTabEntry {
  url: string;
  title: string;
  pinned: boolean;
}

export interface PersistedBayClawTabs {
  schemaVersion: 1;
  serverOrigin: string;
  activeTabIndex: number;
  tabs: PersistedBayClawTabEntry[];
}

export interface BayClawTabManagerOptions {
  now?: () => number;
  idFactory?: () => string;
  maxLiveTabs?: number;
  maxOpenTabs?: number;
  maxClosedTabs?: number;
}

export interface OpenTabResult {
  tab: TabRecord;
  created: boolean;
  evictedLiveTabIds: string[];
}

export interface ActivateTabResult {
  tab: TabRecord;
  evictedLiveTabIds: string[];
}

export interface CloseTabResult {
  closed: TabRecord;
  nextActiveTabId: string | null;
  evictedLiveTabIds: string[];
}

function stripServerBasePath(pathname: string, serverUrl: string): string {
  let basePath = "";
  try {
    basePath = new URL(serverUrl).pathname.replace(/\/+$/, "");
  } catch {
    basePath = "";
  }
  if (basePath && pathname === basePath) return "/";
  if (basePath && pathname.startsWith(`${basePath}/`)) {
    return pathname.slice(basePath.length) || "/";
  }
  return pathname || "/";
}

function truncateCodePoints(value: string, maxChars: number): string {
  const chars = Array.from(value);
  if (chars.length <= maxChars) return value;
  if (maxChars <= 1) return chars.slice(0, maxChars).join("");
  return `${chars.slice(0, maxChars - 1).join("").trimEnd()}…`;
}

function safeDecodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * Extracts the server-relative path, workspace slug, route category, and a
 * friendly fallback title from a BayClaw URL.
 */
export function deriveTabRouteInfo(url: string, serverUrl: string): TabRouteInfo {
  if (!isSameServerOrigin(url, serverUrl)) {
    return {
      path: "/",
      workspaceSlug: null,
      routeKind: "other",
      fallbackTitle: "贝壳",
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return {
      path: "/",
      workspaceSlug: null,
      routeKind: "other",
      fallbackTitle: "贝壳",
    };
  }

  const relativePathname = stripServerBasePath(parsed.pathname, serverUrl);
  const fullRelativePath = `${relativePathname}${parsed.search}${parsed.hash}` || "/";
  const workspaceSlug = extractWorkspaceSlugFromUrl(url, serverUrl);
  const segments = relativePathname.split("/").filter(Boolean);

  if (!workspaceSlug) {
    return {
      path: fullRelativePath,
      workspaceSlug: null,
      routeKind: "other",
      fallbackTitle: "贝壳",
    };
  }

  const section = segments[1]?.toLowerCase();
  if (!section || section === "my-issues" || section === "todos") {
    return {
      path: fullRelativePath,
      workspaceSlug,
      routeKind: "home",
      fallbackTitle: "首页",
    };
  }

  switch (section) {
    case "inbox":
      return {
        path: fullRelativePath,
        workspaceSlug,
        routeKind: "inbox",
        fallbackTitle: "收件箱",
      };
    case "issues": {
      const candidate = segments[2] ? safeDecodeSegment(segments[2]) : "";
      const fallbackTitle = ISSUE_IDENTIFIER_PATTERN.test(candidate)
        ? candidate
        : "任务";
      return {
        path: fullRelativePath,
        workspaceSlug,
        routeKind: "issues",
        fallbackTitle,
      };
    }
    case "projects":
      return {
        path: fullRelativePath,
        workspaceSlug,
        routeKind: "projects",
        fallbackTitle: "项目",
      };
    case "cockpit":
      return {
        path: fullRelativePath,
        workspaceSlug,
        routeKind: "cockpit",
        fallbackTitle: "驾驶舱",
      };
    case "chat":
      return {
        path: fullRelativePath,
        workspaceSlug,
        routeKind: "chat",
        fallbackTitle: "对话",
      };
    case "agents":
      return {
        path: fullRelativePath,
        workspaceSlug,
        routeKind: "agents",
        fallbackTitle: "智能体",
      };
    case "settings":
      return {
        path: fullRelativePath,
        workspaceSlug,
        routeKind: "settings",
        fallbackTitle: "设置",
      };
    case "docs":
      return {
        path: fullRelativePath,
        workspaceSlug,
        routeKind: "docs",
        fallbackTitle: "文档",
      };
    default:
      return {
        path: fullRelativePath,
        workspaceSlug,
        routeKind: "other",
        fallbackTitle: "贝壳",
      };
  }
}

/**
 * Strips trailing brand suffixes and raw URL placeholders from document titles,
 * falling back to `fallbackTitle` when nothing meaningful remains.
 */
export function cleanTabTitle(
  rawTitle: string | undefined | null,
  fallbackTitle: string,
): string {
  const safeFallback = truncateCodePoints(
    fallbackTitle.replace(CONTROL_AND_WHITESPACE, " ").trim() || "贝壳",
    MAX_TITLE_CHARS,
  );
  if (typeof rawTitle !== "string") return safeFallback;

  const normalized = rawTitle.replace(CONTROL_AND_WHITESPACE, " ").trim();
  if (!normalized) return safeFallback;
  if (RAW_URL_TITLE.test(normalized)) return safeFallback;

  let stripped = normalized;
  while (TRAILING_BRAND_SUFFIX.test(stripped)) {
    stripped = stripped.replace(TRAILING_BRAND_SUFFIX, "").trim();
  }
  if (!stripped || BARE_BRAND_TITLE.test(stripped)) return safeFallback;

  return truncateCodePoints(stripped, MAX_TITLE_CHARS);
}

/**
 * Returns a normalized server-relative pathname without a trailing slash (while
 * keeping root `"/"`), used to deduplicate tabs when `dedupe: true`.
 */
export function normalizeTabResourceKey(url: string, serverUrl: string): string {
  if (!isSameServerOrigin(url, serverUrl)) return "/";
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "/";
  }
  const relativePathname = stripServerBasePath(parsed.pathname, serverUrl);
  const trimmed = relativePathname.replace(/\/+$/, "");
  return trimmed || "/";
}

function extractCleanCustomTitle(rawTitle: string | undefined | null): string | null {
  if (typeof rawTitle !== "string") return null;
  const normalized = rawTitle.replace(CONTROL_AND_WHITESPACE, " ").trim();
  if (!normalized || RAW_URL_TITLE.test(normalized)) return null;

  let stripped = normalized;
  while (TRAILING_BRAND_SUFFIX.test(stripped)) {
    stripped = stripped.replace(TRAILING_BRAND_SUFFIX, "").trim();
  }
  if (!stripped || BARE_BRAND_TITLE.test(stripped)) return null;
  return truncateCodePoints(stripped, MAX_TITLE_CHARS);
}

function isExcludedRestoreUrl(url: string, serverUrl: string): boolean {
  if (!isSameServerOrigin(url, serverUrl)) return true;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return true;
  }
  const relativePathname = stripServerBasePath(parsed.pathname, serverUrl);
  const firstSegment = relativePathname.split("/").filter(Boolean)[0]?.toLowerCase();
  return Boolean(firstSegment && EXCLUDED_RESTORE_FIRST_SEGMENTS.has(firstSegment));
}

/**
 * Pure multi-tab state machine for the BayClaw desktop shell. Keeps pinned tabs
 * partitioned ahead of unpinned tabs, tracks MRU close fallback, bounds open and
 * live tabs with LRU hibernation, and serializes cleanly per server origin.
 */
export class BayClawTabManager {
  private readonly serverUrl: string;
  private readonly now: () => number;
  private readonly idFactory: () => string;
  private readonly maxLiveTabs: number;
  private readonly maxOpenTabs: number;
  private readonly maxClosedTabs: number;

  private tabs: TabRecord[] = [];
  private activeTabId: string | null = null;
  private recentTabIds: string[] = [];
  private closedStack: ClosedTabEntry[] = [];
  private fallbackTitledTabIds = new Set<string>();

  constructor(serverUrl: string, options: BayClawTabManagerOptions = {}) {
    this.serverUrl = serverUrl.replace(/\/+$/, "") || serverUrl;
    this.now = options.now ?? (() => Date.now());
    let nextSeq = 0;
    this.idFactory = options.idFactory ?? (() => `tab-${++nextSeq}`);
    this.maxLiveTabs = Math.max(1, Math.floor(options.maxLiveTabs ?? MAX_LIVE_TABS));
    this.maxOpenTabs = Math.max(1, Math.floor(options.maxOpenTabs ?? MAX_OPEN_TABS));
    this.maxClosedTabs = Math.max(
      1,
      Math.floor(options.maxClosedTabs ?? MAX_CLOSED_TABS),
    );
  }

  getTabs(): readonly TabRecord[] {
    return this.tabs;
  }

  getActiveTab(): TabRecord | null {
    if (!this.activeTabId) return null;
    return this.tabs.find((tab) => tab.id === this.activeTabId) ?? null;
  }

  getTab(id: string): TabRecord | null {
    return this.tabs.find((tab) => tab.id === id) ?? null;
  }

  findByResourceKey(url: string): TabRecord | null {
    if (!isSameServerOrigin(url, this.serverUrl)) return null;
    const key = normalizeTabResourceKey(url, this.serverUrl);
    return (
      this.tabs.find(
        (tab) => normalizeTabResourceKey(tab.url, this.serverUrl) === key,
      ) ?? null
    );
  }

  private pinnedCount(): number {
    let count = 0;
    for (const tab of this.tabs) {
      if (tab.pinned) count += 1;
    }
    return count;
  }

  private pushRecentActive(previousActiveId: string | null, nextActiveId: string): void {
    this.recentTabIds = this.recentTabIds.filter(
      (id) => id !== nextActiveId && id !== previousActiveId,
    );
    if (previousActiveId && previousActiveId !== nextActiveId) {
      this.recentTabIds.unshift(previousActiveId);
    }
  }

  private pushClosedEntry(tab: TabRecord): void {
    this.closedStack.push({
      url: tab.url,
      title: tab.title,
      pinned: tab.pinned,
    });
    while (this.closedStack.length > this.maxClosedTabs) {
      this.closedStack.shift();
    }
  }

  private evictOverflowLiveTabs(): string[] {
    const evicted: string[] = [];
    const liveTabs = this.tabs.filter((tab) => tab.live);
    let overflow = liveTabs.length - this.maxLiveTabs;
    if (overflow <= 0) return evicted;

    const candidates = liveTabs
      .filter((tab) => tab.id !== this.activeTabId)
      .sort((a, b) => {
        if (a.lastActiveAt !== b.lastActiveAt) {
          return a.lastActiveAt - b.lastActiveAt;
        }
        if (a.pinned !== b.pinned) {
          return a.pinned ? 1 : -1;
        }
        return this.tabs.indexOf(a) - this.tabs.indexOf(b);
      });

    for (const candidate of candidates) {
      if (overflow <= 0) break;
      candidate.live = false;
      evicted.push(candidate.id);
      overflow -= 1;
    }
    return evicted;
  }

  private resolveSafeUrl(url: string): string {
    return isSameServerOrigin(url, this.serverUrl) ? url : this.serverUrl;
  }

  private computeInsertIndex(pinned: boolean): number {
    const pinnedCount = this.pinnedCount();
    if (pinned) return pinnedCount;

    const activeIndex = this.activeTabId
      ? this.tabs.findIndex((tab) => tab.id === this.activeTabId)
      : -1;
    if (activeIndex >= 0 && !this.tabs[activeIndex]?.pinned) {
      return activeIndex + 1;
    }
    return pinnedCount;
  }

  private findOldestInactiveUnpinnedTab(): TabRecord | null {
    let oldest: TabRecord | null = null;
    for (const tab of this.tabs) {
      if (tab.pinned || tab.id === this.activeTabId) continue;
      if (!oldest || tab.lastActiveAt < oldest.lastActiveAt) {
        oldest = tab;
      }
    }
    return oldest;
  }

  openTab(
    url: string,
    options?: OpenTabOptions & { pinned?: boolean; live?: boolean },
  ): OpenTabResult {
    const safeUrl = this.resolveSafeUrl(url);
    const shouldActivate = options?.activate !== false;

    if (options?.dedupe === true) {
      const existing = this.findByResourceKey(safeUrl);
      if (existing) {
        if (shouldActivate) {
          const activated = this.activateTab(existing.id);
          return {
            tab: activated ? activated.tab : existing,
            created: false,
            evictedLiveTabIds: activated ? activated.evictedLiveTabIds : [],
          };
        }
        return { tab: existing, created: false, evictedLiveTabIds: [] };
      }
    }

    const routeInfo = deriveTabRouteInfo(safeUrl, this.serverUrl);
    const customTitle = extractCleanCustomTitle(options?.title);
    const title = customTitle ?? routeInfo.fallbackTitle;
    const pinned = options?.pinned === true;

    if (this.tabs.length >= this.maxOpenTabs) {
      const reusable = this.findOldestInactiveUnpinnedTab();
      if (!reusable) {
        const fallbackTab = this.getActiveTab() ?? this.tabs[0];
        if (!fallbackTab) {
          // Defensive fallback: only unreachable unless maxOpenTabs < 1 (clamped above).
          throw new Error("BayClawTabManager invariant violated: empty tabs at cap");
        }
        return { tab: fallbackTab, created: false, evictedLiveTabIds: [] };
      }

      reusable.url = safeUrl;
      reusable.path = routeInfo.path;
      reusable.workspaceSlug = routeInfo.workspaceSlug;
      reusable.routeKind = routeInfo.routeKind;
      reusable.title = title;
      reusable.loading = false;
      if (customTitle) {
        this.fallbackTitledTabIds.delete(reusable.id);
      } else {
        this.fallbackTitledTabIds.add(reusable.id);
      }
      if (pinned && !reusable.pinned) {
        this.togglePinTab(reusable.id);
      }

      if (shouldActivate) {
        const activated = this.activateTab(reusable.id);
        return {
          tab: activated ? activated.tab : reusable,
          created: false,
          evictedLiveTabIds: activated ? activated.evictedLiveTabIds : [],
        };
      }
      reusable.live = options?.live ?? true;
      reusable.lastActiveAt = this.now();
      const evictedLiveTabIds = this.evictOverflowLiveTabs();
      return { tab: reusable, created: false, evictedLiveTabIds };
    }

    const id = this.idFactory();
    const ts = this.now();
    const willActivate = shouldActivate || this.activeTabId === null;
    const tab: TabRecord = {
      id,
      url: safeUrl,
      path: routeInfo.path,
      title,
      pinned,
      loading: false,
      live: willActivate ? true : (options?.live ?? true),
      routeKind: routeInfo.routeKind,
      workspaceSlug: routeInfo.workspaceSlug,
      lastActiveAt: ts,
    };

    if (!customTitle) {
      this.fallbackTitledTabIds.add(id);
    }

    const insertIndex = this.computeInsertIndex(pinned);
    this.tabs.splice(insertIndex, 0, tab);

    if (willActivate) {
      this.pushRecentActive(this.activeTabId, id);
      this.activeTabId = id;
    }

    const evictedLiveTabIds = this.evictOverflowLiveTabs();
    return { tab, created: true, evictedLiveTabIds };
  }

  activateTab(id: string): ActivateTabResult | null {
    const tab = this.getTab(id);
    if (!tab) return null;

    if (this.activeTabId !== id) {
      this.pushRecentActive(this.activeTabId, id);
      this.activeTabId = id;
    }
    tab.lastActiveAt = this.now();
    tab.live = true;
    const evictedLiveTabIds = this.evictOverflowLiveTabs();
    return { tab, evictedLiveTabIds };
  }

  closeTab(id: string, options?: { force?: boolean }): CloseTabResult | null {
    const index = this.tabs.findIndex((tab) => tab.id === id);
    if (index < 0) return null;

    const target = this.tabs[index];
    if (!target) return null;
    if (target.pinned && options?.force !== true) return null;
    if (this.tabs.length <= 1 && options?.force !== true) return null;

    this.tabs.splice(index, 1);
    this.recentTabIds = this.recentTabIds.filter((recentId) => recentId !== id);
    this.fallbackTitledTabIds.delete(id);
    this.pushClosedEntry(target);

    if (this.activeTabId !== id) {
      return {
        closed: target,
        nextActiveTabId: this.activeTabId,
        evictedLiveTabIds: [],
      };
    }

    let nextTab: TabRecord | null = null;
    while (this.recentTabIds.length > 0 && !nextTab) {
      const candidateId = this.recentTabIds.shift();
      if (candidateId) {
        nextTab = this.getTab(candidateId);
      }
    }
    if (!nextTab && this.tabs.length > 0) {
      const adjacentIndex = Math.min(index, this.tabs.length - 1);
      nextTab = this.tabs[adjacentIndex] ?? null;
    }

    if (!nextTab) {
      this.activeTabId = null;
      return {
        closed: target,
        nextActiveTabId: null,
        evictedLiveTabIds: [],
      };
    }

    this.activeTabId = nextTab.id;
    nextTab.live = true;
    nextTab.lastActiveAt = this.now();
    const evictedLiveTabIds = this.evictOverflowLiveTabs();
    return {
      closed: target,
      nextActiveTabId: nextTab.id,
      evictedLiveTabIds,
    };
  }

  closeOtherTabs(keepId: string): { closedIds: string[]; activeTabId: string | null } {
    const keepTab = this.getTab(keepId);
    if (!keepTab) {
      return { closedIds: [], activeTabId: this.activeTabId };
    }

    const closedIds: string[] = [];
    const remaining: TabRecord[] = [];
    for (const tab of this.tabs) {
      if (tab.id === keepId || tab.pinned) {
        remaining.push(tab);
      } else {
        closedIds.push(tab.id);
        this.pushClosedEntry(tab);
        this.fallbackTitledTabIds.delete(tab.id);
      }
    }

    this.tabs = remaining;
    const remainingIds = new Set(remaining.map((tab) => tab.id));
    this.recentTabIds = this.recentTabIds.filter((id) => remainingIds.has(id));

    if (!this.activeTabId || !remainingIds.has(this.activeTabId)) {
      this.activeTabId = keepId;
      keepTab.live = true;
      keepTab.lastActiveAt = this.now();
      this.recentTabIds = this.recentTabIds.filter((id) => id !== keepId);
      this.evictOverflowLiveTabs();
    }

    return { closedIds, activeTabId: this.activeTabId };
  }

  closeTabsToRight(id: string): { closedIds: string[]; activeTabId: string | null } {
    const index = this.tabs.findIndex((tab) => tab.id === id);
    if (index < 0) {
      return { closedIds: [], activeTabId: this.activeTabId };
    }

    const anchorTab = this.tabs[index];
    const closedIds: string[] = [];
    const remaining: TabRecord[] = [];

    for (let i = 0; i < this.tabs.length; i += 1) {
      const tab = this.tabs[i];
      if (!tab) continue;
      if (i > index && !tab.pinned) {
        closedIds.push(tab.id);
        this.pushClosedEntry(tab);
        this.fallbackTitledTabIds.delete(tab.id);
      } else {
        remaining.push(tab);
      }
    }

    this.tabs = remaining;
    const remainingIds = new Set(remaining.map((tab) => tab.id));
    this.recentTabIds = this.recentTabIds.filter((recentId) =>
      remainingIds.has(recentId),
    );

    if (anchorTab && (!this.activeTabId || !remainingIds.has(this.activeTabId))) {
      this.activeTabId = anchorTab.id;
      anchorTab.live = true;
      anchorTab.lastActiveAt = this.now();
      this.recentTabIds = this.recentTabIds.filter((recentId) => recentId !== anchorTab.id);
      this.evictOverflowLiveTabs();
    }

    return { closedIds, activeTabId: this.activeTabId };
  }

  reopenClosedTab(): ActivateTabResult | null {
    const entry = this.closedStack.pop();
    if (!entry) return null;

    const opened = this.openTab(entry.url, {
      title: entry.title,
      pinned: entry.pinned,
      activate: true,
      live: true,
    });
    return {
      tab: opened.tab,
      evictedLiveTabIds: opened.evictedLiveTabIds,
    };
  }

  togglePinTab(id: string): TabRecord | null {
    const index = this.tabs.findIndex((tab) => tab.id === id);
    if (index < 0) return null;

    const [tab] = this.tabs.splice(index, 1);
    if (!tab) return null;

    tab.pinned = !tab.pinned;
    const targetIndex = this.pinnedCount();
    this.tabs.splice(targetIndex, 0, tab);
    return tab;
  }

  moveTab(fromId: string, toIndex: number): boolean {
    const fromIndex = this.tabs.findIndex((tab) => tab.id === fromId);
    if (fromIndex < 0) return false;

    const tab = this.tabs[fromIndex];
    if (!tab) return false;

    const pinnedCount = this.pinnedCount();
    const minIndex = tab.pinned ? 0 : pinnedCount;
    const maxIndex = tab.pinned
      ? Math.max(0, pinnedCount - 1)
      : Math.max(pinnedCount, this.tabs.length - 1);

    const requested = Number.isFinite(toIndex) ? Math.floor(toIndex) : fromIndex;
    const clampedTarget = Math.max(minIndex, Math.min(maxIndex, requested));
    if (clampedTarget === fromIndex) return false;

    this.tabs.splice(fromIndex, 1);
    this.tabs.splice(clampedTarget, 0, tab);
    return true;
  }

  duplicateTab(id: string): ActivateTabResult | null {
    const source = this.getTab(id);
    if (!source) return null;

    const sourceWasFallback = this.fallbackTitledTabIds.has(id);
    const opened = this.openTab(source.url, {
      title: sourceWasFallback ? undefined : source.title,
      pinned: false,
      activate: true,
      live: true,
    });

    if (opened.created && !source.pinned) {
      const sourceIndex = this.tabs.findIndex((tab) => tab.id === source.id);
      const createdIndex = this.tabs.findIndex((tab) => tab.id === opened.tab.id);
      if (sourceIndex >= 0 && createdIndex >= 0 && createdIndex !== sourceIndex + 1) {
        const desiredIndex = createdIndex < sourceIndex ? sourceIndex : sourceIndex + 1;
        this.moveTab(opened.tab.id, desiredIndex);
      }
    }

    return {
      tab: opened.tab,
      evictedLiveTabIds: opened.evictedLiveTabIds,
    };
  }

  stepTab(delta: 1 | -1): ActivateTabResult | null {
    if (this.tabs.length === 0) return null;
    if (this.tabs.length === 1) {
      const only = this.tabs[0];
      return only ? this.activateTab(only.id) : null;
    }

    const currentIndex = this.activeTabId
      ? this.tabs.findIndex((tab) => tab.id === this.activeTabId)
      : -1;
    const baseIndex = currentIndex < 0 ? 0 : currentIndex;
    const nextIndex =
      (baseIndex + delta + this.tabs.length) % this.tabs.length;
    const nextTab = this.tabs[nextIndex];
    return nextTab ? this.activateTab(nextTab.id) : null;
  }

  updateTabUrl(id: string, url: string): boolean {
    const tab = this.getTab(id);
    if (!tab || !isSameServerOrigin(url, this.serverUrl)) return false;

    const prevKey = normalizeTabResourceKey(tab.url, this.serverUrl);
    const nextKey = normalizeTabResourceKey(url, this.serverUrl);
    const pathnameChanged = prevKey !== nextKey;

    const routeInfo = deriveTabRouteInfo(url, this.serverUrl);
    let changed =
      tab.url !== url ||
      tab.path !== routeInfo.path ||
      tab.workspaceSlug !== routeInfo.workspaceSlug ||
      tab.routeKind !== routeInfo.routeKind;

    tab.url = url;
    tab.path = routeInfo.path;
    tab.workspaceSlug = routeInfo.workspaceSlug;
    tab.routeKind = routeInfo.routeKind;

    if (pathnameChanged) {
      this.fallbackTitledTabIds.add(id);
      if (tab.title !== routeInfo.fallbackTitle) {
        tab.title = routeInfo.fallbackTitle;
        changed = true;
      }
    } else if (this.fallbackTitledTabIds.has(id) && tab.title !== routeInfo.fallbackTitle) {
      tab.title = routeInfo.fallbackTitle;
      changed = true;
    }
    return changed;
  }

  updateTabTitle(id: string, rawTitle: string): boolean {
    const tab = this.getTab(id);
    if (!tab) return false;

    const customTitle = extractCleanCustomTitle(rawTitle);
    if (customTitle) {
      this.fallbackTitledTabIds.delete(id);
      if (tab.title === customTitle) return false;
      tab.title = customTitle;
      return true;
    }

    if (this.fallbackTitledTabIds.has(id)) {
      const fallback = deriveTabRouteInfo(tab.url, this.serverUrl).fallbackTitle;
      if (tab.title !== fallback) {
        tab.title = fallback;
        return true;
      }
    }
    return false;
  }

  updateTabLoading(id: string, loading: boolean): boolean {
    const tab = this.getTab(id);
    if (!tab || tab.loading === loading) return false;
    tab.loading = loading;
    return true;
  }

  markTabHibernated(id: string): void {
    const tab = this.getTab(id);
    if (!tab || tab.id === this.activeTabId) return;
    tab.live = false;
  }

  resetToSingleTab(url: string): { keptTab: TabRecord; removedTabIds: string[] } {
    const safeUrl = this.resolveSafeUrl(url);
    if (this.tabs.length === 0) {
      const opened = this.openTab(safeUrl, { activate: true, live: true });
      this.closedStack = [];
      this.recentTabIds = [];
      return { keptTab: opened.tab, removedTabIds: [] };
    }

    const keptTab = this.getActiveTab() ?? this.tabs[0];
    if (!keptTab) {
      const opened = this.openTab(safeUrl, { activate: true, live: true });
      return { keptTab: opened.tab, removedTabIds: [] };
    }

    const removedTabIds = this.tabs
      .filter((tab) => tab.id !== keptTab.id)
      .map((tab) => tab.id);

    const routeInfo = deriveTabRouteInfo(safeUrl, this.serverUrl);
    keptTab.url = safeUrl;
    keptTab.path = routeInfo.path;
    keptTab.workspaceSlug = routeInfo.workspaceSlug;
    keptTab.routeKind = routeInfo.routeKind;
    keptTab.title = routeInfo.fallbackTitle;
    keptTab.pinned = false;
    keptTab.loading = false;
    keptTab.live = true;
    keptTab.lastActiveAt = this.now();

    this.tabs = [keptTab];
    this.activeTabId = keptTab.id;
    this.recentTabIds = [];
    this.closedStack = [];
    this.fallbackTitledTabIds = new Set([keptTab.id]);

    return { keptTab, removedTabIds };
  }

  toBarState(nav: { canGoBack: boolean; canGoForward: boolean }): BayClawTabBarState {
    return {
      tabs: this.tabs.map((tab): BayClawTabSummary => ({
        id: tab.id,
        url: tab.url,
        path: tab.path,
        title: tab.title,
        pinned: tab.pinned,
        loading: tab.loading,
        active: tab.id === this.activeTabId,
        hibernated: !tab.live,
        routeKind: tab.routeKind,
        workspaceSlug: tab.workspaceSlug,
      })),
      activeTabId: this.activeTabId,
      canGoBack: Boolean(nav.canGoBack),
      canGoForward: Boolean(nav.canGoForward),
      canReopenClosed: this.closedStack.length > 0,
    };
  }

  serialize(): PersistedBayClawTabs {
    const activeIndex = this.activeTabId
      ? Math.max(
          0,
          this.tabs.findIndex((tab) => tab.id === this.activeTabId),
        )
      : 0;
    return {
      schemaVersion: 1,
      serverOrigin: serverOrigin(this.serverUrl),
      activeTabIndex: activeIndex,
      tabs: this.tabs.map((tab) => ({
        url: tab.url,
        title: tab.title,
        pinned: tab.pinned,
      })),
    };
  }

  static restore(
    raw: unknown,
    serverUrl: string,
    options?: BayClawTabManagerOptions,
  ): BayClawTabManager {
    const manager = new BayClawTabManager(serverUrl, options);
    const expectedOrigin = serverOrigin(manager.serverUrl);

    const record =
      raw && typeof raw === "object" && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)
        : null;

    if (
      !record ||
      record.schemaVersion !== 1 ||
      !expectedOrigin ||
      record.serverOrigin !== expectedOrigin ||
      !Array.isArray(record.tabs)
    ) {
      manager.openTab(manager.serverUrl, { activate: true, live: true });
      return manager;
    }

    const rawActiveIndex =
      typeof record.activeTabIndex === "number" &&
      Number.isInteger(record.activeTabIndex)
        ? record.activeTabIndex
        : 0;

    interface ValidCandidate {
      url: string;
      title: string | undefined;
      pinned: boolean;
      wasActive: boolean;
    }

    const validCandidates: ValidCandidate[] = [];
    for (let i = 0; i < record.tabs.length; i += 1) {
      const entry = record.tabs[i];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const item = entry as Record<string, unknown>;
      if (typeof item.url !== "string") continue;
      if (isExcludedRestoreUrl(item.url, manager.serverUrl)) continue;
      validCandidates.push({
        url: item.url,
        title: typeof item.title === "string" ? item.title : undefined,
        pinned: item.pinned === true,
        wasActive: i === rawActiveIndex,
      });
    }

    if (validCandidates.length === 0) {
      manager.openTab(manager.serverUrl, { activate: true, live: true });
      return manager;
    }

    // Keep pinned tabs ahead of unpinned tabs while preserving relative order.
    const ordered = [
      ...validCandidates.filter((item) => item.pinned),
      ...validCandidates.filter((item) => !item.pinned),
    ].slice(0, manager.maxOpenTabs);

    let activePosition = ordered.findIndex((item) => item.wasActive);
    if (activePosition < 0) activePosition = 0;

    const baseNow = manager.now();
    for (let i = 0; i < ordered.length; i += 1) {
      const candidate = ordered[i];
      if (!candidate) continue;
      const isActive = i === activePosition;
      const routeInfo = deriveTabRouteInfo(candidate.url, manager.serverUrl);
      const customTitle = extractCleanCustomTitle(candidate.title);
      const id = manager.idFactory();
      const tab: TabRecord = {
        id,
        url: candidate.url,
        path: routeInfo.path,
        title: customTitle ?? routeInfo.fallbackTitle,
        pinned: candidate.pinned,
        loading: false,
        live: isActive,
        routeKind: routeInfo.routeKind,
        workspaceSlug: routeInfo.workspaceSlug,
        lastActiveAt: isActive ? baseNow : baseNow - (ordered.length - i),
      };
      if (!customTitle || customTitle === routeInfo.fallbackTitle) {
        manager.fallbackTitledTabIds.add(id);
      }
      manager.tabs.push(tab);
      if (isActive) {
        manager.activeTabId = id;
      }
    }

    return manager;
  }
}

/**
 * Best-effort reader for persisted BayClaw tabs. Returns `null` when missing,
 * unreadable, or malformed so startup never fails on a corrupt state file.
 */
export function loadPersistedBayClawTabs(filePath: string): PersistedBayClawTabs | null {
  let rawText: string;
  try {
    rawText = fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
  if (!rawText.trim()) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;

  const candidate = parsed as Record<string, unknown>;
  if (candidate.schemaVersion !== 1) return null;
  if (typeof candidate.serverOrigin !== "string") return null;
  if (typeof candidate.activeTabIndex !== "number" || !Number.isFinite(candidate.activeTabIndex)) {
    return null;
  }
  if (!Array.isArray(candidate.tabs)) return null;

  const tabs: PersistedBayClawTabEntry[] = [];
  for (const item of candidate.tabs) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    if (typeof entry.url !== "string") continue;
    tabs.push({
      url: entry.url,
      title: typeof entry.title === "string" ? entry.title : "",
      pinned: entry.pinned === true,
    });
  }

  return {
    schemaVersion: 1,
    serverOrigin: candidate.serverOrigin,
    activeTabIndex: Math.floor(candidate.activeTabIndex),
    tabs,
  };
}

/**
 * Atomically persists BayClaw tab state with 0600 permissions. Failures are
 * swallowed so tab operations never break on read-only or full filesystems.
 */
export function savePersistedBayClawTabs(
  filePath: string,
  data: PersistedBayClawTabs,
): void {
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tempPath, serialized, {
      encoding: "utf8",
      mode: 0o600,
    });

    try {
      fs.renameSync(tempPath, filePath);
      return;
    } catch {
      // Windows refuses rename over an existing file; fall through to replace.
    }

    try {
      fs.unlinkSync(filePath);
    } catch {
      // Missing target is fine.
    }
    fs.renameSync(tempPath, filePath);
  } catch {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Best effort only.
    }
  }
}
