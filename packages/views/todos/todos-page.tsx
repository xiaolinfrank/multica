"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { useAuthStore } from "@multica/core/auth";
import { useWorkspaceId } from "@multica/core/hooks";
import { useWorkspacePaths } from "@multica/core/paths";
import { projectListOptions } from "@multica/core/projects/queries";
import {
  todoDetailOptions,
  todoListOptions,
  todoSummaryOptions,
  useCreateTodo,
  useTodoViewPreferences,
  useTodoViewStore,
} from "@multica/core/todos";
import type {
  ListTodosParams,
  Project,
  TodoCreatorType,
  TodoGrouping,
  TodoItem,
  TodoPriority,
  TodoStatus,
  TodoViewPreset,
  TodoVisibility,
} from "@multica/core/types";
import type { TFunction } from "i18next";
import { ArrowUpRight, AtSign, ListChecks, Plus, Search, X } from "@multica/ui/icons";
import { Button } from "@multica/ui/components/ui/button";
import { Input } from "@multica/ui/components/ui/input";
import { cn } from "@multica/ui/lib/utils";
import { ActorAvatar } from "../common/actor-avatar";
import { CollectionCreateButton, CollectionPageHeader, CollectionPageState } from "../layout";
import { CollectionNoMatches } from "../layout/collection-page";
import { PAGE_GUTTER } from "../layout/page-header";
import { useNavigation } from "../navigation";
import { useT } from "../i18n";
import { TodoEditDialog } from "./todo-edit-dialog";
import { PromoteTodoDialog } from "./promote-todo-dialog";
import { TodoRow } from "./todo-row";
import {
  TodoMentionPopover,
  stripMentionToken,
  useTodoMentionMenu,
  type LinkedIssueRef,
  type TodoMentionOption,
  type TodoMentionToken,
} from "./todo-mention-popover";
import {
  TodoMemberSelect,
  TodoPrioritySelect,
  TodoVisibilityToggle,
  todayDateOnly,
  useTodoContext,
} from "./todo-shared";

const EMPTY_PROJECTS: Project[] = [];
const PAGE_SIZE = 50;

const PRESETS: readonly TodoViewPreset[] = ["my", "assigned_by_me", "from_agents", "all"];
const STATUSES: readonly (TodoStatus | "all")[] = ["open", "done", "cancelled", "all"];
const CREATORS: readonly (TodoCreatorType | "all")[] = ["all", "member", "agent"];
const GROUPINGS: readonly TodoGrouping[] = ["none", "assignee", "due_date"];

interface TodoGroup {
  key: string;
  label: string;
  todos: TodoItem[];
}

function addDays(dateOnly: string, days: number): string {
  const date = new Date(`${dateOnly}T00:00:00`);
  date.setDate(date.getDate() + days);
  return todayDateOnly(date);
}

/**
 * The page's grouping, kept pure so the order is predictable: by assignee
 * (alphabetical, unknowns last) or by due-date bucket (most urgent first).
 * An ungrouped list is one anonymous group, so the render path is the same.
 */
function groupTodos(
  todos: TodoItem[],
  grouping: TodoGrouping,
  options: { memberName: (userId: string) => string; today: string; labels: Record<string, string> },
): TodoGroup[] {
  if (grouping === "none") return [{ key: "all", label: "", todos }];
  if (grouping === "assignee") {
    const groups = new Map<string, TodoItem[]>();
    for (const todo of todos) {
      const rows = groups.get(todo.assignee_user_id) ?? [];
      rows.push(todo);
      groups.set(todo.assignee_user_id, rows);
    }
    return [...groups.entries()]
      .map(([userId, rows]) => ({ key: userId, label: options.memberName(userId), todos: rows }))
      .sort((a, b) => (a.label || "~").localeCompare(b.label || "~"));
  }
  const weekEnd = addDays(options.today, 6);
  const weekendBuckets: Record<"overdue" | "today" | "week" | "later" | "none", TodoItem[]> = {
    overdue: [],
    today: [],
    week: [],
    later: [],
    none: [],
  };
  for (const todo of todos) {
    if (!todo.due_date) weekendBuckets.none.push(todo);
    else if (todo.due_date < options.today) weekendBuckets.overdue.push(todo);
    else if (todo.due_date === options.today) weekendBuckets.today.push(todo);
    else if (todo.due_date <= weekEnd) weekendBuckets.week.push(todo);
    else weekendBuckets.later.push(todo);
  }
  return [
    { key: "overdue", label: options.labels.overdue ?? "", todos: weekendBuckets.overdue },
    { key: "today", label: options.labels.today ?? "", todos: weekendBuckets.today },
    { key: "week", label: options.labels.this_week ?? "", todos: weekendBuckets.week },
    { key: "later", label: options.labels.later ?? "", todos: weekendBuckets.later },
    { key: "none", label: options.labels.no_due ?? "", todos: weekendBuckets.none },
  ].filter((group) => group.todos.length > 0);
}

/**
 * 待办清单 — the workspace's shared "until it is ticked off" ledger. Four
 * quick-view tabs answer the four questions people actually ask ("what is
 * mine", "what did I hand out", "what did the agents ask me", "everything"),
 * and the create bar is one line so a todo can be captured mid-conversation.
 */
export function TodosPage() {
  const { t } = useT("todos");
  const wsId = useWorkspaceId();
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const preferences = useTodoViewPreferences(wsId);
  const setPreferences = useTodoViewStore((s) => s.setPreferences);
  const { assignableMembers, agents, isGuest, memberName, agentName, canComplete } = useTodoContext(wsId);
  const { data: projects = EMPTY_PROJECTS } = useQuery(projectListOptions(wsId));
  const { data: summary } = useQuery({
    ...todoSummaryOptions(wsId),
    enabled: !!wsId && !isGuest,
  });
  const create = useCreateTodo();
  const p = useWorkspacePaths();
  const { searchParams, replace } = useNavigation();
  const openTodoId = searchParams.get("todo");

  // Search is deliberately local: a query is a momentary question, not a
  // durable view preference.
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search.trim()), 250);
    return () => clearTimeout(timer);
  }, [search]);

  const params: ListTodosParams = useMemo(() => ({
    view: preferences.preset,
    status: preferences.status,
    limit: PAGE_SIZE,
    ...(preferences.assignee ? { assignee_user_id: preferences.assignee } : {}),
    ...(preferences.creator !== "all" ? { creator_type: preferences.creator } : {}),
    ...(preferences.project ? { project_id: preferences.project } : {}),
    ...(debouncedSearch ? { q: debouncedSearch } : {}),
  }), [preferences, debouncedSearch]);

  const list = useInfiniteQuery({
    ...todoListOptions(wsId, params),
    enabled: !!wsId && !isGuest,
  });
  const todos = useMemo(
    () => list.data?.pages.flatMap((page) => page.todos) ?? [],
    [list.data],
  );
  const total = list.data?.pages[0]?.total ?? 0;

  // Quick create: defaults to the viewer; `@` can link an issue and/or add one
  // or more human assignees (including the viewer).
  const [title, setTitle] = useState("");
  const [caret, setCaret] = useState(0);
  const [assignees, setAssignees] = useState<string[]>([]);
  const [linkedIssue, setLinkedIssue] = useState<LinkedIssueRef | null>(null);
  const [dueDate, setDueDate] = useState("");
  const [priority, setPriority] = useState<TodoPriority>("none");
  const [projectId, setProjectId] = useState("");
  const [visibility, setVisibility] = useState<TodoVisibility>("workspace");
  const [promptTitle, setPromptTitle] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const titleRef = useRef<HTMLInputElement>(null);

  const focusQuickCreate = () => {
    setPromptTitle(true);
    titleRef.current?.focus();
    titleRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  };

  const resolvedAssignees = useMemo(
    () => (assignees.length > 0 ? assignees : userId ? [userId] : []),
    [assignees, userId],
  );
  const singleAssigneeValue = resolvedAssignees[0] ?? "";
  const assignedToSelf =
    resolvedAssignees.length === 0 ||
    (resolvedAssignees.length === 1 && resolvedAssignees[0] === userId);
  useEffect(() => {
    if (!assignedToSelf) setVisibility("workspace");
  }, [assignedToSelf]);

  const mention = useTodoMentionMenu({
    wsId,
    text: title,
    caret,
    members: assignableMembers,
    currentUserId: userId,
    enabled: !isGuest,
  });

  const applyMentionOption = (option: TodoMentionOption, activeToken: TodoMentionToken | null) => {
    if (activeToken) {
      const { nextText, nextCaret } = stripMentionToken(title, activeToken);
      setTitle(nextText);
      setCaret(nextCaret);
      requestAnimationFrame(() => {
        titleRef.current?.focus();
        titleRef.current?.setSelectionRange(nextCaret, nextCaret);
      });
    }
    if (option.kind === "member") {
      setAssignees((current) =>
        current.includes(option.member.user_id) ? current : [...current, option.member.user_id],
      );
    } else {
      setLinkedIssue(option.issue);
    }
  };

  const insertAtTrigger = () => {
    const input = titleRef.current;
    const pos = input?.selectionStart ?? title.length;
    const before = title.slice(0, pos);
    const after = title.slice(pos);
    const needsSpace = before.length > 0 && !/\s$/.test(before);
    const inserted = needsSpace ? " @" : "@";
    const nextText = before + inserted + after;
    const nextCaret = before.length + inserted.length;
    setTitle(nextText);
    setCaret(nextCaret);
    setPromptTitle(false);
    requestAnimationFrame(() => {
      titleRef.current?.focus();
      titleRef.current?.setSelectionRange(nextCaret, nextCaret);
    });
  };

  const [editTodo, setEditTodo] = useState<TodoItem | null>(null);
  const [promoteTodo, setPromoteTodo] = useState<TodoItem | null>(null);

  // `?todo=` is the page's address for one todo (Inbox notifications link to
  // it). Fetch directly when the todo is outside the current tab/status/page,
  // and open once per query value so closing the dialog never reopens it.
  const matchedInList = openTodoId ? todos.find((todo) => todo.id === openTodoId) ?? null : null;
  const { data: deepLinkedTodo } = useQuery({
    ...todoDetailOptions(wsId, openTodoId ?? ""),
    enabled: !!wsId && !isGuest && !!openTodoId && !matchedInList,
  });
  const openedTodoIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!openTodoId) {
      openedTodoIdRef.current = null;
      return;
    }
    if (openedTodoIdRef.current === openTodoId) return;
    const match = matchedInList ?? (deepLinkedTodo?.id === openTodoId ? deepLinkedTodo : null);
    if (match) {
      openedTodoIdRef.current = openTodoId;
      setEditTodo(match);
    }
  }, [deepLinkedTodo, matchedInList, openTodoId]);

  const submit = async () => {
    const trimmed = title.trim();
    if (isGuest || submitting || create.isPending) return;
    if (!trimmed) {
      focusQuickCreate();
      return;
    }
    setPromptTitle(false);
    const targets: Array<string | undefined> =
      resolvedAssignees.length > 0 ? resolvedAssignees : [undefined];
    const basePayload = {
      title: trimmed,
      visibility: assignedToSelf ? visibility : ("workspace" as const),
      ...(priority !== "none" ? { priority } : {}),
      ...(dueDate ? { due_date: dueDate } : {}),
      ...(projectId ? { project_id: projectId } : {}),
      ...(linkedIssue ? { linked_issue_id: linkedIssue.id } : {}),
    };

    if (targets.length === 1) {
      create.mutate(
        {
          ...basePayload,
          assignee_user_id: targets[0],
        },
        {
          onSuccess: () => {
            setTitle("");
            setCaret(0);
            setDueDate("");
            setLinkedIssue(null);
            setAssignees([]);
            // Enter keeps the caret here: capture is often several todos in a row.
            titleRef.current?.focus();
          },
          onError: (error) => {
            toast.error(error instanceof Error && error.message ? error.message : t(($) => $.quick.failed));
          },
        },
      );
      return;
    }

    setSubmitting(true);
    try {
      const results = await Promise.allSettled(
        targets.map((assigneeId) =>
          create.mutateAsync({
            ...basePayload,
            assignee_user_id: assigneeId,
            visibility: "workspace",
          }),
        ),
      );
      const succeeded = results.filter((result) => result.status === "fulfilled").length;
      const failed = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
      if (succeeded > 0) {
        setTitle("");
        setCaret(0);
        setDueDate("");
        setLinkedIssue(null);
        setAssignees([]);
        toast.success(t(($) => $.quick.added_multiple, { count: succeeded }));
        titleRef.current?.focus();
      }
      if (failed) {
        const err = failed.reason;
        toast.error(err instanceof Error && err.message ? err.message : t(($) => $.quick.failed));
      }
    } finally {
      setSubmitting(false);
    }
  };

  const today = todayDateOnly();
  const groups = useMemo(
    () => groupTodos(todos, preferences.grouping, {
      memberName,
      today,
      labels: {
        overdue: t(($) => $.group.overdue),
        today: t(($) => $.group.today),
        this_week: t(($) => $.group.this_week),
        later: t(($) => $.group.later),
        no_due: t(($) => $.group.no_due),
      },
    }),
    [memberName, preferences.grouping, t, today, todos],
  );

  const tabCount = (preset: TodoViewPreset) => {
    if (!summary) return 0;
    if (preset === "my") return summary.my_open;
    if (preset === "assigned_by_me") return summary.assigned_by_me_open;
    if (preset === "from_agents") return summary.from_agents_open;
    return summary.workspace_open;
  };

  const hasActiveFilters =
    preferences.status !== "open" ||
    preferences.assignee !== null ||
    preferences.creator !== "all" ||
    preferences.project !== null;
  const hasSearch = debouncedSearch.length > 0;
  const resetFiltersAndSearch = () => {
    setSearch("");
    setDebouncedSearch("");
    setPreferences(wsId, {
      status: "open",
      assignee: null,
      creator: "all",
      project: null,
    });
  };

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <CollectionPageHeader
        icon={ListChecks}
        title={t(($) => $.page.title)}
        actions={
          !isGuest ? (
            <CollectionCreateButton label={t(($) => $.quick.add)} onClick={focusQuickCreate} />
          ) : undefined
        }
      />

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className={cn("flex flex-col gap-3 py-3", PAGE_GUTTER)}>
          <div role="tablist" aria-label={t(($) => $.page.title)} className="flex flex-wrap items-center gap-1">
            {PRESETS.map((preset) => {
              const active = preferences.preset === preset;
              return (
                <button
                  key={preset}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() =>
                    setPreferences(
                      wsId,
                      preset === "my"
                        ? { preset, assignee: null }
                        : preset === "from_agents"
                          ? { preset, assignee: null, creator: "all" }
                          : { preset },
                    )}
                  className={cn(
                    "inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-caption transition-colors",
                    active ? "bg-muted font-medium text-foreground" : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <span>{tabLabel(t, preset)}</span>
                  <span className="tabular-nums text-muted-foreground">{tabCount(preset)}</span>
                </button>
              );
            })}
          </div>

          {!isGuest ? (
            <div
              data-testid="todo-quick-create"
              className={cn(
                "rounded-xl border bg-card shadow-2xs transition-[border-color,box-shadow] focus-within:border-brand/50 focus-within:ring-2 focus-within:ring-brand/15",
                promptTitle ? "border-brand/60 ring-2 ring-brand/20" : "border-border",
              )}
            >
              <div
                onClick={() => titleRef.current?.focus()}
                className="relative flex cursor-text items-center gap-2.5 rounded-t-xl px-3 py-2.5"
              >
                <span
                  aria-hidden
                  className="flex size-5 shrink-0 items-center justify-center rounded-md bg-brand/10 text-brand"
                >
                  <Plus className="size-3.5" />
                </span>
                <Input
                  ref={titleRef}
                  value={title}
                  onChange={(event) => {
                    setTitle(event.target.value);
                    setCaret(event.target.selectionStart ?? event.target.value.length);
                    if (promptTitle) setPromptTitle(false);
                  }}
                  onClick={(event) => {
                    setCaret(event.currentTarget.selectionStart ?? title.length);
                  }}
                  onKeyUp={(event) => {
                    setCaret(event.currentTarget.selectionStart ?? title.length);
                  }}
                  onSelect={(event) => {
                    setCaret(event.currentTarget.selectionStart ?? title.length);
                  }}
                  onBlur={() => {
                    if (promptTitle) setPromptTitle(false);
                  }}
                  onKeyDown={(event) => {
                    if (mention.handleKeyDown(event, (option, token) => applyMentionOption(option, token))) {
                      return;
                    }
                    if (event.key === "Enter") {
                      event.preventDefault();
                      void submit();
                    }
                  }}
                  placeholder={t(($) => $.quick.placeholder)}
                  aria-label={t(($) => $.quick.placeholder)}
                  className="h-7 min-w-0 flex-1 border-0 bg-transparent px-0 text-body shadow-none placeholder:text-muted-foreground/80 focus-visible:ring-0"
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t(($) => $.quick.mention_button)}
                  title={t(($) => $.quick.mention_button)}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={(event) => {
                    event.stopPropagation();
                    insertAtTrigger();
                  }}
                  className="shrink-0 text-muted-foreground hover:text-foreground"
                >
                  <AtSign aria-hidden className="size-3.5" />
                </Button>
                <TodoMentionPopover
                  open={mention.open}
                  memberOptions={mention.memberOptions}
                  issueOptions={mention.issueOptions}
                  options={mention.options}
                  activeIndex={mention.activeIndex}
                  onHoverIndex={mention.setActiveIndex}
                  selectedAssigneeIds={resolvedAssignees}
                  selectedIssueId={linkedIssue?.id ?? null}
                  currentUserId={userId}
                  issuesLoading={mention.issuesLoading}
                  onSelect={(option) => applyMentionOption(option, mention.token)}
                />
              </div>

              {linkedIssue || assignees.length > 0 ? (
                <div
                  data-testid="todo-quick-context"
                  className="flex flex-wrap items-center gap-1.5 px-3 pb-2"
                >
                  {assignees.map((memberId) => {
                    const name = memberName(memberId);
                    return (
                      <span
                        key={memberId}
                        data-assignee-chip={memberId}
                        className="inline-flex max-w-full items-center gap-1 rounded-md border border-border bg-muted/40 px-1.5 py-0.5 text-caption text-foreground"
                      >
                        <ActorAvatar actorType="member" actorId={memberId} name={name || undefined} size="xs" />
                        <span className="truncate">{name}</span>
                        <button
                          type="button"
                          aria-label={t(($) => $.quick.remove_assignee, { name })}
                          onClick={() => setAssignees((current) => current.filter((id) => id !== memberId))}
                          className="ml-0.5 rounded-sm text-muted-foreground hover:text-foreground"
                        >
                          <X aria-hidden className="size-3" />
                        </button>
                      </span>
                    );
                  })}
                  {linkedIssue ? (
                    <span
                      data-linked-issue-chip={linkedIssue.id}
                      className="inline-flex max-w-full items-center gap-1 rounded-md border border-brand/30 bg-brand/10 px-1.5 py-0.5 text-caption text-brand"
                    >
                      <ArrowUpRight aria-hidden className="size-3 shrink-0" />
                      <span className="shrink-0 font-mono">{linkedIssue.identifier}</span>
                      <span className="truncate">{linkedIssue.title}</span>
                      <button
                        type="button"
                        aria-label={t(($) => $.quick.remove_issue)}
                        onClick={() => setLinkedIssue(null)}
                        className="ml-0.5 rounded-sm text-brand/70 hover:text-brand"
                      >
                        <X aria-hidden className="size-3" />
                      </button>
                    </span>
                  ) : null}
                </div>
              ) : null}

              <div className="flex flex-wrap items-center justify-between gap-2 rounded-b-xl border-t border-border/60 bg-muted/25 px-3 py-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  {assignees.length > 1 ? (
                    <select
                      aria-label={t(($) => $.quick.add_assignee)}
                      value=""
                      onChange={(event) => {
                        const next = event.target.value;
                        if (!next) return;
                        setAssignees((current) => (current.includes(next) ? current : [...current, next]));
                      }}
                      className="h-7 min-w-0 max-w-40 rounded-input border border-input bg-background px-2 text-caption outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
                    >
                      <option value="">+ {t(($) => $.quick.add_assignee)}</option>
                      {assignableMembers
                        .filter((member) => !assignees.includes(member.user_id))
                        .map((member) => (
                          <option key={member.user_id} value={member.user_id}>{member.name}</option>
                        ))}
                    </select>
                  ) : (
                    <TodoMemberSelect
                      value={singleAssigneeValue}
                      onChange={(next) => setAssignees(next ? [next] : [])}
                      members={assignableMembers}
                      ariaLabel={t(($) => $.quick.assignee)}
                      includeUnassigned={false}
                      className="h-7 max-w-40 bg-background text-caption"
                    />
                  )}
                  <Input
                    type="date"
                    value={dueDate}
                    onChange={(event) => setDueDate(event.target.value)}
                    aria-label={t(($) => $.quick.due)}
                    className="h-7 w-auto bg-background text-caption"
                  />
                  <TodoPrioritySelect
                    value={priority}
                    onChange={setPriority}
                    ariaLabel={t(($) => $.quick.priority)}
                    className="h-7 bg-background text-caption"
                  />
                  <select
                    aria-label={t(($) => $.quick.project)}
                    value={projectId}
                    onChange={(event) => setProjectId(event.target.value)}
                    className="h-7 min-w-0 max-w-40 rounded-input border border-input bg-background px-2 text-caption outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
                  >
                    <option value="">{t(($) => $.quick.no_project)}</option>
                    {projects.map((project) => (
                      <option key={project.id} value={project.id}>{project.title}</option>
                    ))}
                  </select>
                  <TodoVisibilityToggle
                    visibility={visibility}
                    onToggle={() => setVisibility((current) => (current === "private" ? "workspace" : "private"))}
                    disabled={!assignedToSelf}
                    className="h-7 bg-background"
                  />
                </div>
                <Button size="sm" onClick={() => void submit()} disabled={create.isPending || submitting}>
                  <Plus aria-hidden className="size-3.5" />
                  {t(($) => $.quick.add)}
                </Button>
              </div>
            </div>
          ) : null}

          <div className="flex flex-wrap items-center gap-1.5">
            <label className="relative flex min-w-40 flex-1 items-center sm:max-w-64">
              <Search aria-hidden className="pointer-events-none absolute left-2 size-3.5 text-muted-foreground" />
              <Input
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder={t(($) => $.filters.search)}
                aria-label={t(($) => $.filters.search)}
                className="h-8 w-full pl-7"
              />
            </label>
            <select
              aria-label={t(($) => $.filters.status)}
              value={preferences.status}
              onChange={(event) => setPreferences(wsId, { status: event.target.value as TodoStatus | "all" })}
              className="h-8 rounded-input border border-input bg-transparent px-2 text-body outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
            >
              {STATUSES.map((status) => (
                <option key={status} value={status}>{statusLabel(t, status)}</option>
              ))}
            </select>
            <TodoMemberSelect
              value={preferences.assignee ?? ""}
              onChange={(next) => {
                const assigneeId = next || null;
                const switchToAll =
                  assigneeId !== null &&
                  assigneeId !== userId &&
                  (preferences.preset === "my" || preferences.preset === "from_agents");
                setPreferences(wsId, {
                  assignee: assigneeId,
                  ...(switchToAll ? { preset: "all" } : {}),
                });
              }}
              members={assignableMembers}
              ariaLabel={t(($) => $.filters.assignee)}
            />
            <select
              aria-label={t(($) => $.filters.creator)}
              value={preferences.creator}
              onChange={(event) => setPreferences(wsId, { creator: event.target.value as TodoCreatorType | "all" })}
              className="h-8 rounded-input border border-input bg-transparent px-2 text-body outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
            >
              {CREATORS.map((creator) => (
                <option key={creator} value={creator}>{creatorLabel(t, creator)}</option>
              ))}
            </select>
            <select
              aria-label={t(($) => $.filters.project)}
              value={preferences.project ?? ""}
              onChange={(event) => setPreferences(wsId, { project: event.target.value || null })}
              className="h-8 min-w-0 rounded-input border border-input bg-transparent px-2 text-body outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
            >
              <option value="">{t(($) => $.filters.any_project)}</option>
              {projects.map((project) => (
                <option key={project.id} value={project.id}>{project.title}</option>
              ))}
            </select>
            <select
              aria-label={t(($) => $.filters.group)}
              value={preferences.grouping}
              onChange={(event) => setPreferences(wsId, { grouping: event.target.value as TodoGrouping })}
              className="h-8 rounded-input border border-input bg-transparent px-2 text-body outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
            >
              {GROUPINGS.map((grouping) => (
                <option key={grouping} value={grouping}>{groupingLabel(t, grouping)}</option>
              ))}
            </select>
          </div>

          {list.isPending && !isGuest ? (
            <div className="flex flex-col gap-2 py-2" aria-busy="true">
              <div className="h-12 animate-pulse rounded-lg bg-muted/40" />
              <div className="h-12 animate-pulse rounded-lg bg-muted/40" />
            </div>
          ) : todos.length === 0 ? (
            hasActiveFilters || hasSearch ? (
              <CollectionNoMatches
                title={t(($) => $.row.empty_title)}
                hasFilters={hasActiveFilters}
                hasSearch={hasSearch}
                onReset={resetFiltersAndSearch}
              />
            ) : (
              <CollectionPageState
                icon={ListChecks}
                title={t(($) => $.row.empty_title)}
                actions={
                  !isGuest ? (
                    <Button size="sm" onClick={focusQuickCreate}>
                      <Plus aria-hidden className="size-3.5" />
                      {t(($) => $.quick.add)}
                    </Button>
                  ) : undefined
                }
              />
            )
          ) : (
            <div className="flex flex-col gap-3">
              {groups.map((group) => (
                <section key={group.key} aria-label={group.label || undefined} className="flex flex-col gap-1.5">
                  {group.label ? (
                    <h2 className="px-1 text-caption font-medium text-muted-foreground">
                      {group.label} <span className="tabular-nums">{group.todos.length}</span>
                    </h2>
                  ) : null}
                  <ul className="flex flex-col gap-1.5">
                    {group.todos.map((todo) => (
                      <TodoRow
                        key={todo.id}
                        todo={todo}
                        memberName={memberName}
                        agentName={agentName}
                        canComplete={canComplete(todo)}
                        showAssignee={preferences.grouping !== "assignee"}
                        onEdit={setEditTodo}
                        onPromote={setPromoteTodo}
                      />
                    ))}
                  </ul>
                </section>
              ))}
              <div className="flex items-center justify-between gap-2 pt-1">
                <span className="text-caption text-muted-foreground">{t(($) => $.list.total, { count: total })}</span>
                {list.hasNextPage ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={list.isFetchingNextPage}
                    onClick={() => void list.fetchNextPage()}
                  >
                    {t(($) => $.row.load_more)}
                  </Button>
                ) : null}
              </div>
            </div>
          )}
        </div>
      </div>

      <TodoEditDialog
        todo={editTodo}
        open={!!editTodo}
        onOpenChange={(open) => {
          if (!open) {
            setEditTodo(null);
            if (openTodoId) replace(p.todos());
          }
        }}
        members={assignableMembers}
        projects={projects}
        currentUserId={userId}
      />
      <PromoteTodoDialog
        todo={promoteTodo}
        open={!!promoteTodo}
        onOpenChange={(open) => { if (!open) setPromoteTodo(null); }}
        projects={projects}
        members={assignableMembers}
        agents={agents}
        currentUserId={userId}
      />
    </div>
  );
}

/** Reads `?todo=` without subscribing the page to every search change. */
function tabLabel(
  t: TFunction<"todos">,
  preset: TodoViewPreset,
): string {
  if (preset === "my") return t(($) => $.tabs.my);
  if (preset === "assigned_by_me") return t(($) => $.tabs.assigned_by_me);
  if (preset === "from_agents") return t(($) => $.tabs.from_agents);
  return t(($) => $.tabs.all);
}

function statusLabel(t: TFunction<"todos">, status: TodoStatus | "all"): string {
  if (status === "done") return t(($) => $.status.done);
  if (status === "cancelled") return t(($) => $.status.cancelled);
  if (status === "all") return t(($) => $.status.all);
  return t(($) => $.status.open);
}

function creatorLabel(
  t: TFunction<"todos">,
  creator: TodoCreatorType | "all",
): string {
  if (creator === "member") return t(($) => $.filters.creator_people);
  if (creator === "agent") return t(($) => $.filters.creator_agents);
  return t(($) => $.filters.creator_anyone);
}

function groupingLabel(
  t: TFunction<"todos">,
  grouping: TodoGrouping,
): string {
  if (grouping === "assignee") return t(($) => $.filters.group_assignee);
  if (grouping === "due_date") return t(($) => $.filters.group_due_date);
  return t(($) => $.filters.group_none);
}
