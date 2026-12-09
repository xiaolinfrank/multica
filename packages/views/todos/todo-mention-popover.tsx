"use client";

import { useEffect, useMemo, useState, type KeyboardEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@multica/core/api";
import type { Issue, MemberWithUser, Module, Project } from "@multica/core/types";
import { isImeComposing } from "@multica/core/utils";
import { Blocks, Check, CircleDot, FolderKanban, Layers, ListTree } from "@multica/ui/icons";
import { cn } from "@multica/ui/lib/utils";
import { ActorAvatar } from "../common/actor-avatar";
import { matchesPinyin } from "../editor/extensions/pinyin-match";
import { useT } from "../i18n";
import {
  formatCockpitNodeLabel,
  type FlatCockpitNodeOption,
  type LinkedModuleRef,
} from "./todo-cockpit-tree";

export interface TodoMentionToken {
  /** Index of the `@` character. */
  start: number;
  /** Caret offset at the end of the token. */
  end: number;
  /** Query text after `@`. */
  query: string;
}

export interface LinkedIssueRef {
  id: string;
  identifier: string;
  title: string;
  project_id?: string | null;
  module_id?: string | null;
  work_item_id?: string | null;
}

export type TodoMentionOption =
  | { kind: "member"; id: string; member: MemberWithUser }
  | { kind: "issue"; id: string; issue: LinkedIssueRef }
  | { kind: "module"; id: string; module: LinkedModuleRef }
  | { kind: "cockpit_node"; id: string; node: FlatCockpitNodeOption };

const TRIGGER_BOUNDARY = /[\s,，。：:;；(（[【、/]/;

/**
 * Locate an active `@query` mention immediately before the caret. Rejects
 * email-like patterns (e.g. `dev@localhost`) by requiring start-of-input or a
 * whitespace/punctuation boundary before `@`.
 */
export function findActiveMentionToken(text: string, caret: number): TodoMentionToken | null {
  const safeCaret = Math.max(0, Math.min(caret, text.length));
  const before = text.slice(0, safeCaret);
  const at = before.lastIndexOf("@");
  if (at < 0) return null;
  if (at > 0 && !TRIGGER_BOUNDARY.test(before[at - 1] ?? "")) return null;
  const query = before.slice(at + 1);
  if (/[\s@]/.test(query)) return null;
  return { start: at, end: safeCaret, query };
}

/**
 * Remove a resolved `@query` token from the input text, collapsing duplicate
 * surrounding spaces while keeping the caret right where the user was typing.
 */
export function stripMentionToken(
  text: string,
  token: TodoMentionToken,
): { nextText: string; nextCaret: number } {
  const before = text.slice(0, token.start);
  const after = text.slice(token.end);
  if (before === "") {
    const trimmedAfter = after.replace(/^\s+/, "");
    return { nextText: trimmedAfter, nextCaret: 0 };
  }
  if (/\s$/.test(before) && /^\s/.test(after)) {
    const trimmedAfter = after.replace(/^\s+/, "");
    return { nextText: before + trimmedAfter, nextCaret: before.length };
  }
  return { nextText: before + after, nextCaret: before.length };
}

function textMatchesQuery(text: string, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return text.toLowerCase().includes(q) || matchesPinyin(text, q);
}

function cockpitOptionIcon(level: number) {
  if (level === 1) return FolderKanban;
  if (level === 2) return Blocks;
  if (level === 3) return ListTree;
  return Layers;
}

function memberMatchesQuery(member: MemberWithUser, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  if (member.name.toLowerCase().includes(q)) return true;
  if (member.email.toLowerCase().includes(q)) return true;
  return matchesPinyin(member.name, q);
}

const EMPTY_ISSUES: Issue[] = [];
const EMPTY_PROJECTS: Project[] = [];
const EMPTY_MODULES: Module[] = [];
const EMPTY_COCKPIT_NODES: FlatCockpitNodeOption[] = [];

/**
 * Shared state and keyboard handling for the Todo `@` mention menu:
 * human members (including self), issues, project modules, and cockpit
 * categories / work items at any tree depth (L1/L2/L3/L4+).
 */
export function useTodoMentionMenu({
  wsId,
  text,
  caret,
  members,
  projects = EMPTY_PROJECTS,
  modules = EMPTY_MODULES,
  cockpitNodes = EMPTY_COCKPIT_NODES,
  currentUserId,
  enabled,
}: {
  wsId: string;
  text: string;
  caret: number;
  members: MemberWithUser[];
  projects?: Project[];
  modules?: Module[];
  cockpitNodes?: FlatCockpitNodeOption[];
  currentUserId: string | null;
  enabled: boolean;
}) {
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const token = useMemo(
    () => (enabled ? findActiveMentionToken(text, caret) : null),
    [caret, enabled, text],
  );
  const open = token !== null && dismissedAt !== token.start;

  useEffect(() => {
    if (!token || token.start !== dismissedAt) {
      setDismissedAt(null);
    }
  }, [dismissedAt, token]);

  const rawQuery = token?.query ?? "";
  const [debouncedQuery, setDebouncedQuery] = useState(rawQuery);
  useEffect(() => {
    if (!open) return;
    if (rawQuery === "") {
      setDebouncedQuery("");
      return;
    }
    const timer = setTimeout(() => setDebouncedQuery(rawQuery), 120);
    return () => clearTimeout(timer);
  }, [open, rawQuery]);

  const { data: issueResults = EMPTY_ISSUES, isFetching: issuesLoading } = useQuery({
    queryKey: ["todos", "mention-issues", wsId, debouncedQuery],
    queryFn: async ({ signal }) => {
      const q = debouncedQuery.trim();
      if (!q) {
        const res = await api.listIssues({ limit: 5 });
        return res.issues;
      }
      const res = await api.searchIssues({ q, limit: 5, include_closed: true, signal });
      return res.issues;
    },
    enabled: open && !!wsId,
    staleTime: 15_000,
  });

  const projectTitleById = useMemo(
    () => new Map(projects.map((project) => [project.id, project.title])),
    [projects],
  );

  const memberOptions = useMemo<TodoMentionOption[]>(() => {
    if (!open) return [];
    const matched = members
      .filter((member) => member.role !== "guest" && memberMatchesQuery(member, rawQuery))
      .sort((a, b) => {
        if (a.user_id === currentUserId) return -1;
        if (b.user_id === currentUserId) return 1;
        return a.name.localeCompare(b.name);
      });
    return matched.slice(0, 6).map((member) => ({
      kind: "member",
      id: `member:${member.user_id}`,
      member,
    }));
  }, [currentUserId, members, open, rawQuery]);

  const issueOptions = useMemo<TodoMentionOption[]>(() => {
    if (!open) return [];
    return issueResults.slice(0, 5).map((issue) => ({
      kind: "issue",
      id: `issue:${issue.id}`,
      issue: {
        id: issue.id,
        identifier: issue.identifier,
        title: issue.title,
        project_id: issue.project_id,
        module_id: issue.module_id,
        work_item_id: issue.work_item_id,
      },
    }));
  }, [issueResults, open]);

  const moduleOptions = useMemo<TodoMentionOption[]>(() => {
    if (!open || modules.length === 0) return [];
    // A module already represented by a cockpit L2 node must not appear twice.
    const boundModuleIds = new Set(
      cockpitNodes
        .map((node) => node.directModuleId)
        .filter((id): id is string => !!id),
    );
    return modules
      .filter((mod) => !boundModuleIds.has(mod.id))
      .filter((mod) => {
        const projectTitle = projectTitleById.get(mod.project_id) ?? "";
        return textMatchesQuery(mod.title, rawQuery) || textMatchesQuery(projectTitle, rawQuery);
      })
      .slice(0, 5)
      .map((mod) => ({
        kind: "module",
        id: `module:${mod.id}`,
        module: {
          id: mod.id,
          projectId: mod.project_id,
          title: mod.title,
          projectTitle: projectTitleById.get(mod.project_id),
        },
      }));
  }, [cockpitNodes, modules, open, projectTitleById, rawQuery]);

  const cockpitOptions = useMemo<TodoMentionOption[]>(() => {
    if (!open || cockpitNodes.length === 0) return [];
    return cockpitNodes
      .filter((node) => {
        // A bound L2 node also answers searches for its module title; a bound
        // L1 node answers searches for its project title, so the deduplicated
        // single entry stays findable by either name.
        const boundModuleTitle = node.directModuleId
          ? (modules.find((mod) => mod.id === node.directModuleId)?.title ?? "")
          : "";
        const boundProjectTitle = node.directProjectId
          ? (projectTitleById.get(node.directProjectId) ?? "")
          : "";
        return (
          textMatchesQuery(node.code, rawQuery) ||
          textMatchesQuery(node.name, rawQuery) ||
          textMatchesQuery(formatCockpitNodeLabel(node.code, node.name), rawQuery) ||
          textMatchesQuery(boundModuleTitle, rawQuery) ||
          textMatchesQuery(boundProjectTitle, rawQuery) ||
          node.ancestors.some((anc) => textMatchesQuery(anc, rawQuery))
        );
      })
      .slice(0, rawQuery.trim() ? 8 : 6)
      .map((node) => ({
        kind: "cockpit_node",
        id: `cockpit_node:${node.id}`,
        node,
      }));
  }, [cockpitNodes, modules, open, projectTitleById, rawQuery]);

  const options = useMemo<TodoMentionOption[]>(
    () => [...memberOptions, ...issueOptions, ...moduleOptions, ...cockpitOptions],
    [cockpitOptions, issueOptions, memberOptions, moduleOptions],
  );

  const [activeIndex, setActiveIndex] = useState(0);
  useEffect(() => {
    setActiveIndex(0);
  }, [rawQuery, open]);

  const clampedIndex = options.length > 0 ? Math.min(activeIndex, options.length - 1) : 0;

  const dismiss = () => {
    if (token) setDismissedAt(token.start);
  };

  const handleKeyDown = (
    event: KeyboardEvent<HTMLInputElement>,
    onSelect: (option: TodoMentionOption, activeToken: TodoMentionToken) => void,
  ): boolean => {
    if (!open || !token || isImeComposing(event.nativeEvent)) return false;
    if (event.key === "Escape") {
      event.preventDefault();
      dismiss();
      return true;
    }
    if (options.length === 0) return false;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((prev) => (prev + 1) % options.length);
      return true;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((prev) => (prev - 1 + options.length) % options.length);
      return true;
    }
    if (event.key === "Enter" || event.key === "Tab") {
      const picked = options[clampedIndex];
      if (!picked) return false;
      event.preventDefault();
      onSelect(picked, token);
      return true;
    }
    return false;
  };

  return {
    open,
    token,
    memberOptions,
    issueOptions,
    moduleOptions,
    cockpitOptions,
    options,
    activeIndex: clampedIndex,
    setActiveIndex,
    issuesLoading,
    dismiss,
    handleKeyDown,
  };
}

/**
 * Floating `@` suggestion list anchored below the Todo input. Lists human
 * members (including self), issues, project modules, and cockpit categories /
 * work items at any level so a user can assign or link without leaving the keyboard.
 */
export function TodoMentionPopover({
  open,
  memberOptions,
  issueOptions,
  moduleOptions = [],
  cockpitOptions = [],
  options,
  activeIndex,
  onHoverIndex,
  selectedAssigneeIds,
  selectedIssueId,
  selectedModuleId = null,
  selectedWorkItemId = null,
  selectedCockpitNodeId = null,
  currentUserId,
  issuesLoading,
  onSelect,
}: {
  open: boolean;
  memberOptions: TodoMentionOption[];
  issueOptions: TodoMentionOption[];
  moduleOptions?: TodoMentionOption[];
  cockpitOptions?: TodoMentionOption[];
  options: TodoMentionOption[];
  activeIndex: number;
  onHoverIndex: (index: number) => void;
  selectedAssigneeIds: readonly string[];
  selectedIssueId: string | null;
  selectedModuleId?: string | null;
  selectedWorkItemId?: string | null;
  selectedCockpitNodeId?: string | null;
  currentUserId: string | null;
  issuesLoading: boolean;
  onSelect: (option: TodoMentionOption) => void;
}) {
  const { t } = useT("todos");
  if (!open) return null;

  const selectedAssignees = new Set(selectedAssigneeIds);
  const indexOfOption = (id: string) => options.findIndex((item) => item.id === id);

  let hasSectionAbove = false;

  return (
    <div
      role="listbox"
      data-testid="todo-mention-popover"
      aria-label={t(($) => $.quick.mention_button)}
      className="absolute left-3 right-3 top-full z-40 mt-1 max-h-80 overflow-y-auto rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-menu"
    >
      {memberOptions.length > 0 ? (() => {
        hasSectionAbove = true;
        return (
          <div>
            <div className="px-2 py-1 text-micro font-medium text-muted-foreground">
              {t(($) => $.quick.mention_people)}
            </div>
            {memberOptions.map((option) => {
              if (option.kind !== "member") return null;
              const idx = indexOfOption(option.id);
              const active = idx === activeIndex;
              const selected = selectedAssignees.has(option.member.user_id);
              const isSelf = option.member.user_id === currentUserId;
              return (
                <button
                  key={option.id}
                  type="button"
                  role="option"
                  aria-selected={active}
                  data-mention-option={option.id}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    onSelect(option);
                  }}
                  onMouseEnter={() => onHoverIndex(idx)}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-body transition-colors",
                    active ? "bg-accent text-accent-foreground" : "hover:bg-accent/60",
                  )}
                >
                  <ActorAvatar
                    actorType="member"
                    actorId={option.member.user_id}
                    name={option.member.name}
                    size="xs"
                    profileLink={false}
                  />
                  <span className="min-w-0 truncate">{option.member.name}</span>
                  {isSelf ? (
                    <span className="shrink-0 rounded-sm bg-muted px-1 py-0.25 text-micro text-muted-foreground">
                      {t(($) => $.quick.mention_you)}
                    </span>
                  ) : null}
                  <span className="min-w-0 flex-1 truncate text-caption text-muted-foreground">
                    {option.member.email}
                  </span>
                  {selected ? <Check aria-hidden className="size-3.5 shrink-0 text-brand" /> : null}
                </button>
              );
            })}
          </div>
        );
      })() : null}

      {issueOptions.length > 0 ? (() => {
        const divider = hasSectionAbove;
        hasSectionAbove = true;
        return (
          <div className={cn(divider && "mt-1 border-t border-border/60 pt-1")}>
            <div className="px-2 py-1 text-micro font-medium text-muted-foreground">
              {t(($) => $.quick.mention_issues)}
            </div>
            {issueOptions.map((option) => {
              if (option.kind !== "issue") return null;
              const idx = indexOfOption(option.id);
              const active = idx === activeIndex;
              const selected = option.issue.id === selectedIssueId;
              return (
                <button
                  key={option.id}
                  type="button"
                  role="option"
                  aria-selected={active}
                  data-mention-option={option.id}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    onSelect(option);
                  }}
                  onMouseEnter={() => onHoverIndex(idx)}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-body transition-colors",
                    active ? "bg-accent text-accent-foreground" : "hover:bg-accent/60",
                  )}
                >
                  <CircleDot aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="shrink-0 font-mono text-caption text-muted-foreground">
                    {option.issue.identifier}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{option.issue.title}</span>
                  {selected ? <Check aria-hidden className="size-3.5 shrink-0 text-brand" /> : null}
                </button>
              );
            })}
          </div>
        );
      })() : null}

      {moduleOptions.length > 0 || cockpitOptions.length > 0 ? (() => {
        const divider = hasSectionAbove;
        hasSectionAbove = true;
        const ownershipOptions = [...moduleOptions, ...cockpitOptions];
        return (
          <div className={cn(divider && "mt-1 border-t border-border/60 pt-1")}>
            <div className="px-2 py-1 text-micro font-medium text-muted-foreground">
              {t(($) => $.quick.mention_scope)}
            </div>
            {ownershipOptions.map((option) => {
              const idx = indexOfOption(option.id);
              const active = idx === activeIndex;
              if (option.kind === "module") {
                const selected = option.module.id === selectedModuleId;
                return (
                  <button
                    key={option.id}
                    type="button"
                    role="option"
                    aria-selected={active}
                    data-mention-option={option.id}
                    onMouseDown={(event) => {
                      event.preventDefault();
                      onSelect(option);
                    }}
                    onMouseEnter={() => onHoverIndex(idx)}
                    className={cn(
                      "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-body transition-colors",
                      active ? "bg-accent text-accent-foreground" : "hover:bg-accent/60",
                    )}
                  >
                    <Blocks aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 truncate">{option.module.title}</span>
                    {option.module.projectTitle ? (
                      <span className="min-w-0 flex-1 truncate text-caption text-muted-foreground">
                        {option.module.projectTitle}
                      </span>
                    ) : null}
                    {selected ? <Check aria-hidden className="size-3.5 shrink-0 text-brand" /> : null}
                  </button>
                );
              }
              if (option.kind !== "cockpit_node") return null;
              const selected =
                option.node.id === selectedCockpitNodeId || option.node.id === selectedWorkItemId;
              const Icon = cockpitOptionIcon(option.node.level);
              return (
                <button
                  key={option.id}
                  type="button"
                  role="option"
                  aria-selected={active}
                  data-mention-option={option.id}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    onSelect(option);
                  }}
                  onMouseEnter={() => onHoverIndex(idx)}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-body transition-colors",
                    active ? "bg-accent text-accent-foreground" : "hover:bg-accent/60",
                  )}
                >
                  <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="shrink-0 rounded-xs bg-muted px-1 font-mono text-micro text-muted-foreground">
                    {t(($) => $.cockpit.level_tag, { level: option.node.level })}
                  </span>
                  {option.node.code ? (
                    <span className="shrink-0 font-mono text-caption text-muted-foreground">
                      {option.node.code}
                    </span>
                  ) : null}
                  <span className="min-w-0 flex-1 truncate">{option.node.name}</span>
                  {selected ? <Check aria-hidden className="size-3.5 shrink-0 text-brand" /> : null}
                </button>
              );
            })}
          </div>
        );
      })() : null}

      {options.length === 0 ? (
        <div className="px-2 py-3 text-center text-caption text-muted-foreground">
          {issuesLoading ? "..." : t(($) => $.quick.mention_empty)}
        </div>
      ) : null}
    </div>
  );
}
