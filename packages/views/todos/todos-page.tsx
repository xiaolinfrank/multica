"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import {
  DndContext,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import { restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  SortableContext,
  arrayMove,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { toast } from "sonner";
import { useAuthStore } from "@multica/core/auth";
import { useWorkspaceId } from "@multica/core/hooks";
import { useWorkspacePaths } from "@multica/core/paths";
import {
  todoDetailOptions,
  todoListOptions,
  todoSummaryOptions,
  useCreateTodo,
  useReorderTodos,
  useTodoViewPreferences,
  useTodoViewStore,
} from "@multica/core/todos";
import type {
  ListTodosParams,
  MemberWithUser,
  Module,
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
import {
  ArrowUpRight,
  AtSign,
  Blocks,
  Check,
  ChevronRight,
  FolderKanban,
  Layers,
  ListChecks,
  ListTree,
  Plus,
  X,
} from "@multica/ui/icons";
import { Button } from "@multica/ui/components/ui/button";
import { Input } from "@multica/ui/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@multica/ui/components/ui/select";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@multica/ui/components/ui/popover";
import { cn } from "@multica/ui/lib/utils";
import { ActorAvatar } from "../common/actor-avatar";
import { isPageShortcutEvent } from "../common/page-shortcut";
import {
  CollectionCreateButton,
  CollectionDisplayButton,
  CollectionFilterButton,
  CollectionNoMatches,
  CollectionPageHeader,
  CollectionPageState,
  CollectionResetButton,
  CollectionSearch,
} from "../layout/collection-page";
import { PAGE_GUTTER } from "../layout/page-header";
import { PanelDisclosure } from "../layout/panel-nav";
import { useNavigation } from "../navigation";
import { useT } from "../i18n";
import { PromoteTodoDialog } from "./promote-todo-dialog";
import {
  EMPTY_TODO_SCOPE,
  buildScopeCreateFields,
  formatCockpitNodeLabel,
  formatLinkedScopeLabel,
  isCockpitNodeFinest,
  isScopeEmpty,
  scopeFromCockpitNode,
  scopeFromIssue,
  scopeFromModule,
  type FlatCockpitNodeOption,
  type TodoScopeSelection,
} from "./todo-cockpit-tree";
import {
  TodoAssigneePicker,
  TodoDatePicker,
  TodoPriorityPicker,
  TodoProjectPicker,
  TodoScopePicker,
  addDateOnlyDays,
} from "./todo-pickers";
import { TodoRow, type TodoRowProps } from "./todo-row";
import {
  TodoMentionPopover,
  stripMentionToken,
  useTodoMentionMenu,
  type LinkedIssueRef,
  type TodoMentionOption,
  type TodoMentionToken,
} from "./todo-mention-popover";
import {
  TodoVisibilityToggle,
  getTodoAssigneeIds,
  todayDateOnly,
  useTodoContext,
  useTodoReferenceData,
} from "./todo-shared";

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
      const assigneeIds = getTodoAssigneeIds(todo);
      const targets = assigneeIds.length > 0 ? assigneeIds : [""];
      for (const userId of targets) {
        const rows = groups.get(userId) ?? [];
        rows.push(todo);
        groups.set(userId, rows);
      }
    }
    return [...groups.entries()]
      .map(([userId, rows]) => ({ key: userId, label: options.memberName(userId), todos: rows }))
      .sort((a, b) => (a.label || "~").localeCompare(b.label || "~"));
  }
  const weekEnd = addDateOnlyDays(options.today, 6);
  const buckets: Record<"overdue" | "today" | "week" | "later" | "none", TodoItem[]> = {
    overdue: [],
    today: [],
    week: [],
    later: [],
    none: [],
  };
  for (const todo of todos) {
    if (!todo.due_date) buckets.none.push(todo);
    else if (todo.due_date < options.today) buckets.overdue.push(todo);
    else if (todo.due_date === options.today) buckets.today.push(todo);
    else if (todo.due_date <= weekEnd) buckets.week.push(todo);
    else buckets.later.push(todo);
  }
  return [
    { key: "overdue", label: options.labels.overdue ?? "", todos: buckets.overdue },
    { key: "today", label: options.labels.today ?? "", todos: buckets.today },
    { key: "week", label: options.labels.this_week ?? "", todos: buckets.week },
    { key: "later", label: options.labels.later ?? "", todos: buckets.later },
    { key: "none", label: options.labels.no_due ?? "", todos: buckets.none },
  ].filter((group) => group.todos.length > 0);
}

function SortableTodoRow({
  dragEnabled,
  ...props
}: Omit<TodoRowProps, "dragHandleProps" | "isDragging" | "containerRef" | "containerStyle"> & {
  dragEnabled: boolean;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: props.todo.id, disabled: !dragEnabled });

  const style = transform || transition
    ? { transform: CSS.Transform.toString(transform), transition }
    : undefined;

  return (
    <TodoRow
      {...props}
      containerRef={setNodeRef}
      containerStyle={style}
      dragHandleProps={dragEnabled ? { ...attributes, ...listeners } : undefined}
      isDragging={isDragging}
    />
  );
}

/**
 * Lazy-fetched collapsible completed list rendered at the bottom of open views,
 * matching Things 3 / TickTick / Todoist so completed items stay out of the way
 * yet one click away when you want to verify or reopen them.
 */
function CompletedTodosDrawer({
  wsId,
  baseParams,
  members,
  projects,
  modules,
  cockpitNodes,
  currentUserId,
  isAdmin,
  memberName,
  agentName,
  canComplete,
  showAssignee,
  expandedTodoId,
  onExpandTodo,
  onPromote,
}: {
  wsId: string;
  baseParams: ListTodosParams;
  members: MemberWithUser[];
  projects: Project[];
  modules: Module[];
  cockpitNodes: FlatCockpitNodeOption[];
  currentUserId: string | null;
  isAdmin: boolean;
  memberName: (userId: string) => string;
  agentName: (agentId: string) => string;
  canComplete: (todo: TodoItem) => boolean;
  showAssignee: boolean;
  expandedTodoId: string | null;
  onExpandTodo: (id: string | null) => void;
  onPromote: (todo: TodoItem) => void;
}) {
  const { t } = useT("todos");
  const doneParams: ListTodosParams = useMemo(
    () => ({ ...baseParams, status: "done", limit: 20 }),
    [baseParams],
  );
  const doneQuery = useInfiniteQuery({
    ...todoListOptions(wsId, doneParams),
    enabled: !!wsId,
  });
  const doneTodos = useMemo(
    () => doneQuery.data?.pages.flatMap((page) => page.todos) ?? [],
    [doneQuery.data],
  );

  if (doneQuery.isPending) {
    return (
      <div className="mt-2 flex flex-col gap-1.5" aria-busy="true">
        <div className="h-10 animate-pulse motion-reduce:animate-none rounded-lg bg-muted/40" />
      </div>
    );
  }
  if (doneTodos.length === 0) {
    return (
      <p className="mt-1.5 px-2 text-caption text-muted-foreground">
        {t(($) => $.row.empty_title)}
      </p>
    );
  }
  return (
    <div className="mt-2 flex flex-col gap-2">
      <ul className="rounded-xl border border-border/70 bg-card/60">
        {doneTodos.map((todo) => (
          <TodoRow
            key={todo.id}
            todo={todo}
            wsId={wsId}
            members={members}
            projects={projects}
            modules={modules}
            cockpitNodes={cockpitNodes}
            currentUserId={currentUserId}
            isAdmin={isAdmin}
            memberName={memberName}
            agentName={agentName}
            canComplete={canComplete(todo)}
            showAssignee={showAssignee}
            expanded={expandedTodoId === todo.id}
            onExpandChange={(open) => onExpandTodo(open ? todo.id : null)}
            onPromote={onPromote}
          />
        ))}
      </ul>
      {doneQuery.hasNextPage ? (
        <div className="flex justify-end">
          <Button
            size="xs"
            variant="ghost"
            disabled={doneQuery.isFetchingNextPage}
            onClick={() => void doneQuery.fetchNextPage()}
          >
            {t(($) => $.row.load_more)}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * 待办清单 — the workspace's shared "until it is ticked off" ledger.
 */
export function TodosPage() {
  const { t } = useT("todos");
  const wsId = useWorkspaceId();
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const preferences = useTodoViewPreferences(wsId);
  const setPreferences = useTodoViewStore((s) => s.setPreferences);
  const { assignableMembers, agents, isAdmin, isGuest, memberName, agentName, canComplete } = useTodoContext(wsId);
  const { projects, modules, cockpitNodes } = useTodoReferenceData(wsId, !isGuest);
  const { data: summary } = useQuery({
    ...todoSummaryOptions(wsId),
    enabled: !!wsId && !isGuest,
  });
  const create = useCreateTodo();
  const reorder = useReorderTodos();
  const p = useWorkspacePaths();
  const { searchParams, replace } = useNavigation();
  const openTodoId = searchParams.get("todo");

  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [tag, setTag] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search.trim()), 250);
    return () => clearTimeout(timer);
  }, [search]);

  const baseParams: ListTodosParams = useMemo(() => ({
    view: preferences.preset,
    status: preferences.status,
    limit: PAGE_SIZE,
    ...(preferences.assignee ? { assignee_user_id: preferences.assignee } : {}),
    ...(preferences.creator !== "all" ? { creator_type: preferences.creator } : {}),
    ...(preferences.project ? { project_id: preferences.project } : {}),
    ...(debouncedSearch ? { q: debouncedSearch } : {}),
  }), [preferences, debouncedSearch]);

  const params = useMemo(() => tag ? { ...baseParams, tag } : baseParams, [baseParams, tag]);
  const list = useInfiniteQuery({
    ...todoListOptions(wsId, params),
    enabled: !!wsId && !isGuest,
  });
  // Preserve the other loaded tags when the active filter narrows the main list.
  const { data: unfilteredByTag } = useInfiniteQuery({
    ...todoListOptions(wsId, baseParams),
    enabled: false,
  });
  const tagOptions = useMemo(() => {
    const available = new Set(tag ? [tag] : []);
    for (const data of [unfilteredByTag, list.data]) {
      for (const page of data?.pages ?? []) {
        for (const todo of page.todos) {
          for (const value of todo.tags) available.add(value);
        }
      }
    }
    return [...available].sort((a, b) => a.localeCompare(b));
  }, [list.data, tag, unfilteredByTag]);
  const tagItems = [
    { value: "", label: t(($) => $.unified.allTags) },
    ...tagOptions.map((value) => ({ value, label: `#${value}` })),
  ];
  const serverTodos = useMemo(
    () => list.data?.pages.flatMap((page) => page.todos) ?? [],
    [list.data],
  );
  const total = list.data?.pages[0]?.total ?? 0;

  const [optimisticOrder, setOptimisticOrder] = useState<string[] | null>(null);
  useEffect(() => {
    setOptimisticOrder(null);
  }, [serverTodos]);

  const todos = useMemo(() => {
    if (!optimisticOrder) return serverTodos;
    const byId = new Map(serverTodos.map((item) => [item.id, item]));
    const ordered: TodoItem[] = [];
    for (const id of optimisticOrder) {
      const item = byId.get(id);
      if (item) {
        ordered.push(item);
        byId.delete(id);
      }
    }
    for (const rest of byId.values()) ordered.push(rest);
    return ordered;
  }, [optimisticOrder, serverTodos]);

  // Quick create: defaults to the viewer; `@` can add assignees (incl. self)
  // and link issues, project modules, work items, or any-level cockpit nodes.
  const [title, setTitle] = useState("");
  const [caret, setCaret] = useState(0);
  const [assignees, setAssignees] = useState<string[]>([]);
  const [linkedIssue, setLinkedIssue] = useState<LinkedIssueRef | null>(null);
  const [scope, setScope] = useState<TodoScopeSelection>(EMPTY_TODO_SCOPE);
  const [dueDate, setDueDate] = useState("");
  const [priority, setPriority] = useState<TodoPriority>("none");
  const [visibility, setVisibility] = useState<TodoVisibility>("workspace");
  const [promptTitle, setPromptTitle] = useState(false);
  const titleRef = useRef<HTMLInputElement>(null);

  const focusQuickCreate = () => {
    setPromptTitle(true);
    titleRef.current?.focus();
    titleRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  };

  useEffect(() => {
    if (isGuest) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (!isPageShortcutEvent(event)) return;
      const key = event.key.toLowerCase();
      if (key === "n" || key === "c") {
        event.preventDefault();
        focusQuickCreate();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [isGuest]);

  const resolvedAssignees = useMemo(
    () => (assignees.length > 0 ? assignees : userId ? [userId] : []),
    [assignees, userId],
  );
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
    projects,
    modules,
    cockpitNodes,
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
    } else if (option.kind === "issue") {
      setLinkedIssue(option.issue);
      // Picking an issue fills the scope from it only while the scope is empty.
      if (isScopeEmpty(scope)) {
        setScope(scopeFromIssue(option.issue, modules, cockpitNodes));
      }
    } else if (option.kind === "module") {
      const mod = modules.find((candidate) => candidate.id === option.module.id) ?? {
        id: option.module.id,
        project_id: option.module.projectId,
        title: option.module.title,
      };
      setScope(scopeFromModule(mod, cockpitNodes));
    } else if (option.kind === "cockpit_node") {
      setScope(scopeFromCockpitNode(option.node, modules, cockpitNodes));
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

  const [expandedTodoId, setExpandedTodoId] = useState<string | null>(null);
  const [dismissedDeepLinkId, setDismissedDeepLinkId] = useState<string | null>(null);
  const [promoteTodo, setPromoteTodo] = useState<TodoItem | null>(null);
  const [showCompleted, setShowCompleted] = useState(false);
  const [displayOpen, setDisplayOpen] = useState(false);

  const matchedInList = openTodoId ? todos.find((todo) => todo.id === openTodoId) ?? null : null;
  const activeDeepLinkId = openTodoId && dismissedDeepLinkId !== openTodoId ? openTodoId : null;
  const { data: deepLinkedTodo } = useQuery({
    ...todoDetailOptions(wsId, activeDeepLinkId ?? ""),
    enabled: !!wsId && !isGuest && !!activeDeepLinkId && !matchedInList,
  });

  const expandedDeepLinkRef = useRef<string | null>(null);
  useEffect(() => {
    if (!openTodoId) {
      expandedDeepLinkRef.current = null;
      setDismissedDeepLinkId(null);
      return;
    }
    if (dismissedDeepLinkId === openTodoId) return;
    if (matchedInList && expandedDeepLinkRef.current !== openTodoId) {
      expandedDeepLinkRef.current = openTodoId;
      setExpandedTodoId(openTodoId);
    }
  }, [dismissedDeepLinkId, matchedInList, openTodoId]);

  const dismissDeepLink = () => {
    if (openTodoId) {
      setDismissedDeepLinkId(openTodoId);
      replace(p.todos());
    }
  };

  const handleRowExpandChange = (id: string, open: boolean) => {
    setExpandedTodoId(open ? id : null);
    if (!open && openTodoId === id) {
      dismissDeepLink();
    }
  };

  const pinnedSpotlightTodo =
    activeDeepLinkId && !matchedInList && deepLinkedTodo?.id === activeDeepLinkId
      ? deepLinkedTodo
      : null;

  const resetComposerAfterCreate = () => {
    setTitle("");
    setCaret(0);
    setDueDate("");
    setPriority("none");
    setLinkedIssue(null);
    setScope(EMPTY_TODO_SCOPE);
    setAssignees([]);
    titleRef.current?.focus();
  };

  const submit = () => {
    const trimmed = title.trim();
    if (isGuest || create.isPending) return;
    if (!trimmed) {
      focusQuickCreate();
      return;
    }
    setPromptTitle(false);
    create.mutate(
      {
        title: trimmed,
        visibility: assignedToSelf ? visibility : "workspace",
        ...(resolvedAssignees.length > 0 ? { assignee_user_ids: resolvedAssignees } : {}),
        ...(priority !== "none" ? { priority } : {}),
        ...(dueDate ? { due_date: dueDate } : {}),
        ...buildScopeCreateFields(scope),
        ...(linkedIssue ? { linked_issue_id: linkedIssue.id } : {}),
      },
      {
        onSuccess: resetComposerAfterCreate,
        onError: (error) => {
          toast.error(error instanceof Error && error.message ? error.message : t(($) => $.quick.failed));
        },
      },
    );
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

  const activeFilterCount =
    (preferences.status !== "open" ? 1 : 0) +
    (preferences.assignee !== null ? 1 : 0) +
    (preferences.creator !== "all" ? 1 : 0) +
    (preferences.project !== null ? 1 : 0) +
    (tag ? 1 : 0);
  const hasActiveFilters = activeFilterCount > 0;
  const hasSearch = debouncedSearch.length > 0;
  const resetFiltersAndSearch = () => {
    setSearch("");
    setDebouncedSearch("");
    setTag("");
    setPreferences(wsId, {
      status: "open",
      assignee: null,
      creator: "all",
      project: null,
    });
  };

  const setAssigneeFilter = (assigneeId: string | null) => {
    const switchToAll =
      assigneeId !== null &&
      assigneeId !== userId &&
      (preferences.preset === "my" || preferences.preset === "from_agents");
    setPreferences(wsId, {
      assignee: assigneeId,
      ...(switchToAll ? { preset: "all" } : {}),
    });
  };

  const showTeammateStrip =
    (preferences.preset === "all" || preferences.preset === "assigned_by_me") &&
    assignableMembers.length > 1;
  const sortedTeammates = useMemo(
    () =>
      [...assignableMembers]
        .sort((a, b) => {
          if (a.user_id === userId) return -1;
          if (b.user_id === userId) return 1;
          return a.name.localeCompare(b.name);
        })
        .slice(0, 6),
    [assignableMembers, userId],
  );

  const dragEnabled =
    preferences.grouping === "none" &&
    preferences.status === "open" &&
    !expandedTodoId &&
    !tag &&
    !isGuest &&
    todos.length > 1;

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
  );

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const oldIndex = todos.findIndex((item) => item.id === String(active.id));
    const newIndex = todos.findIndex((item) => item.id === String(over.id));
    if (oldIndex < 0 || newIndex < 0) return;
    const reordered = arrayMove(todos, oldIndex, newIndex);
    setOptimisticOrder(reordered.map((item) => item.id));
    reorder.mutate(
      reordered.map((item, idx) => ({ id: item.id, position: (idx + 1) * 1000 })),
      {
        onError: () => {
          setOptimisticOrder(null);
        },
      },
    );
  };

  const showAssigneeOnRow =
    preferences.grouping !== "assignee" &&
    preferences.preset !== "my" &&
    preferences.preset !== "from_agents";

  const activeProjectTitle = preferences.project
    ? projects.find((project) => project.id === preferences.project)?.title ?? null
    : null;

  const quickScopeNode = scope.cockpitNodeId
    ? cockpitNodes.find((node) => node.id === scope.cockpitNodeId)
    : undefined;
  const quickScopeLevel = quickScopeNode?.level ?? scope.cockpitNodeLevel ?? null;
  const quickScopeShowsCockpit = isCockpitNodeFinest(scope, quickScopeLevel);
  const quickScopeModuleTitle = scope.moduleId
    ? scope.moduleTitle ?? modules.find((m) => m.id === scope.moduleId)?.title ?? ""
    : "";
  const quickScopeProjectTitle = scope.projectId
    ? projects.find((project) => project.id === scope.projectId)?.title ?? ""
    : "";
  const quickScopeCode = quickScopeNode?.code ?? scope.cockpitNodeCode ?? "";
  const quickScopeWorkItemLabel = quickScopeNode?.isWorkItem
    ? formatCockpitNodeLabel(quickScopeNode.code, quickScopeNode.name)
    : formatCockpitNodeLabel(scope.workItemCode, scope.workItemName);
  const quickScopeCockpitLabel = formatCockpitNodeLabel(
    quickScopeNode?.code ?? scope.cockpitNodeCode,
    quickScopeNode?.name ?? scope.cockpitNodeName,
  );
  const quickScopeLabel = quickScopeShowsCockpit
    ? quickScopeCockpitLabel
    : scope.workItemId
      ? quickScopeWorkItemLabel
      : scope.moduleId
        ? formatLinkedScopeLabel(quickScopeCode, quickScopeModuleTitle)
        : formatLinkedScopeLabel(quickScopeCode, quickScopeProjectTitle);
  const QuickScopeIcon = quickScopeShowsCockpit
    ? Layers
    : scope.workItemId
      ? ListTree
      : scope.moduleId
        ? Blocks
        : FolderKanban;
  const hasQuickContextChips =
    assignees.length > 0 ||
    !!linkedIssue ||
    !isScopeEmpty(scope);

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <CollectionPageHeader
        icon={ListChecks}
        title={t(($) => $.page.title)}
        tools={
          <>
            <CollectionSearch
              value={search}
              onChange={setSearch}
              label={t(($) => $.filters.search)}
              placeholder={t(($) => $.unified.searchPlaceholder)}
            />
            <Popover>
              <PopoverTrigger render={<CollectionFilterButton count={activeFilterCount} />} />
              <PopoverContent align="start" className="w-72 p-3">
                <div className="flex flex-col gap-3">
                  <div className="flex items-center justify-between">
                    <span className="text-caption font-medium text-foreground">
                      {t(($) => $.filters.title)}
                    </span>
                    {hasActiveFilters ? (
                      <button
                        type="button"
                        onClick={resetFiltersAndSearch}
                        className="text-micro text-muted-foreground hover:text-foreground"
                      >
                        {t(($) => $.filters.clear)}
                      </button>
                    ) : null}
                  </div>

                  <div className="flex flex-col gap-1">
                    <span className="text-micro font-medium text-muted-foreground">
                      {t(($) => $.filters.status)}
                    </span>
                    <div className="grid grid-cols-4 gap-1 rounded-md bg-muted/50 p-0.5">
                      {STATUSES.map((status) => {
                        const active = preferences.status === status;
                        return (
                          <button
                            key={status}
                            type="button"
                            aria-pressed={active}
                            onClick={() => setPreferences(wsId, { status })}
                            className={cn(
                              "h-6 rounded-sm px-1.5 text-micro transition-colors",
                              active
                                ? "bg-background font-medium text-foreground shadow-surface"
                                : "text-muted-foreground hover:text-foreground",
                            )}
                          >
                            {statusLabel(t, status)}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="flex flex-col gap-1">
                    <span className="text-micro font-medium text-muted-foreground">
                      {t(($) => $.filters.creator)}
                    </span>
                    <div className="grid grid-cols-3 gap-1 rounded-md bg-muted/50 p-0.5">
                      {CREATORS.map((creator) => {
                        const active = preferences.creator === creator;
                        return (
                          <button
                            key={creator}
                            type="button"
                            aria-pressed={active}
                            onClick={() => setPreferences(wsId, { creator })}
                            className={cn(
                              "h-6 rounded-sm px-2 text-micro transition-colors",
                              active
                                ? "bg-background font-medium text-foreground shadow-surface"
                                : "text-muted-foreground hover:text-foreground",
                            )}
                          >
                            {creatorLabel(t, creator)}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="flex flex-col gap-1">
                    <div className="flex items-center justify-between">
                      <span className="text-micro font-medium text-muted-foreground">
                        {t(($) => $.filters.assignee)}
                      </span>
                      {preferences.assignee ? (
                        <button
                          type="button"
                          onClick={() => setAssigneeFilter(null)}
                          className="text-micro text-muted-foreground hover:text-foreground"
                        >
                          {t(($) => $.filters.anyone)}
                        </button>
                      ) : null}
                    </div>
                    <TodoAssigneePicker
                      members={assignableMembers}
                      selectedIds={preferences.assignee ? [preferences.assignee] : []}
                      currentUserId={userId}
                      ariaLabel={t(($) => $.filters.assignee)}
                      placeholderLabel={t(($) => $.filters.anyone)}
                      onSelectSingle={(next) => setAssigneeFilter(next)}
                      className="max-w-none justify-start"
                    />
                  </div>

                  <div className="flex flex-col gap-1">
                    <span className="text-micro font-medium text-muted-foreground">
                      {t(($) => $.filters.project)}
                    </span>
                    <TodoProjectPicker
                      projects={projects}
                      value={preferences.project}
                      ariaLabel={t(($) => $.filters.project)}
                      emptyLabel={t(($) => $.filters.any_project)}
                      onChange={(next) => setPreferences(wsId, { project: next })}
                      className="max-w-none justify-start"
                    />
                  </div>
                  {tagOptions.length > 0 ? (
                    <div className="flex flex-col gap-1">
                      <span className="text-micro font-medium text-muted-foreground">
                        {t(($) => $.unified.filterTag)}
                      </span>
                      <Select items={tagItems} value={tag} onValueChange={(next) => setTag(next ?? "")}>
                        <SelectTrigger size="sm" className="w-full text-caption" aria-label={t(($) => $.unified.filterTag)}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent alignItemWithTrigger={false}>
                          {tagItems.map(({ value, label }) => <SelectItem key={value} value={value}>{label}</SelectItem>)}
                        </SelectContent>
                      </Select>
                    </div>
                  ) : null}
                </div>
              </PopoverContent>
            </Popover>
            {hasActiveFilters || hasSearch ? (
              <CollectionResetButton onClick={resetFiltersAndSearch} />
            ) : null}
          </>
        }
        actions={
          <>
            <Popover open={displayOpen} onOpenChange={setDisplayOpen}>
              <PopoverTrigger
                render={<CollectionDisplayButton label={t(($) => $.filters.display)} />}
              />
              <PopoverContent align="end" className="w-48 p-1.5">
                <div className="px-2 py-1 text-micro font-medium text-muted-foreground">
                  {t(($) => $.filters.group)}
                </div>
                {GROUPINGS.map((grouping) => {
                  const active = preferences.grouping === grouping;
                  return (
                    <button
                      key={grouping}
                      type="button"
                      onClick={() => {
                        setPreferences(wsId, { grouping });
                        setDisplayOpen(false);
                      }}
                      className={cn(
                        "flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-caption transition-colors hover:bg-accent",
                        active ? "font-medium text-foreground" : "text-muted-foreground",
                      )}
                    >
                      <span>{groupingLabel(t, grouping)}</span>
                      {active ? <Check aria-hidden className="size-3.5 text-brand" /> : null}
                    </button>
                  );
                })}
              </PopoverContent>
            </Popover>
            {!isGuest ? (
              <CollectionCreateButton label={t(($) => $.quick.add)} onClick={focusQuickCreate} />
            ) : null}
          </>
        }
      />

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className={cn("mx-auto flex w-full max-w-4xl flex-col gap-3 py-3", PAGE_GUTTER)}>
          {/* Tabs + 1-click teammate avatar filter strip */}
          <div className="flex flex-wrap items-center justify-between gap-2">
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

            {showTeammateStrip ? (
              <div
                data-testid="todo-member-pills"
                className="flex flex-wrap items-center gap-1"
              >
                <button
                  type="button"
                  aria-pressed={preferences.assignee === null}
                  onClick={() => setAssigneeFilter(null)}
                  className={cn(
                    "inline-flex h-6 items-center rounded-md px-2 text-micro transition-colors",
                    preferences.assignee === null
                      ? "bg-muted font-medium text-foreground"
                      : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                  )}
                >
                  {t(($) => $.filters.all_members)}
                </button>
                {sortedTeammates.map((member) => {
                  const active = preferences.assignee === member.user_id;
                  return (
                    <button
                      key={member.user_id}
                      type="button"
                      aria-label={member.name}
                      aria-pressed={active}
                      onClick={() => setAssigneeFilter(active ? null : member.user_id)}
                      className={cn(
                        "inline-flex h-6 max-w-32 items-center gap-1 rounded-md border px-1.5 text-micro transition-colors",
                        active
                          ? "border-brand/40 bg-brand/10 font-medium text-brand"
                          : "border-transparent text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                      )}
                    >
                      <span aria-hidden="true" className="inline-flex shrink-0">
                        <ActorAvatar
                          actorType="member"
                          actorId={member.user_id}
                          name={member.name}
                          size="xs"
                          profileLink={false}
                        />
                      </span>
                      <span className="truncate">{member.name}</span>
                    </button>
                  );
                })}
              </div>
            ) : null}
          </div>

          {/* Active filter summary pills */}
          {hasActiveFilters ? (
            <div className="flex flex-wrap items-center gap-1.5">
              {tag ? (
                <span className="inline-flex max-w-full items-center gap-1 rounded-md border border-border bg-muted/40 px-2 py-0.5 text-micro text-foreground">
                  <span className="truncate">#{tag}</span>
                  <button
                    type="button"
                    aria-label={t(($) => $.unified.removeTag, { tag })}
                    onClick={() => setTag("")}
                    className="shrink-0 rounded-sm text-muted-foreground hover:text-foreground"
                  >
                    <X aria-hidden className="size-3" />
                  </button>
                </span>
              ) : null}
              {preferences.status !== "open" ? (
                <span className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 px-2 py-0.5 text-micro text-foreground">
                  {statusLabel(t, preferences.status)}
                  <button
                    type="button"
                    aria-label={t(($) => $.filters.clear)}
                    onClick={() => setPreferences(wsId, { status: "open" })}
                    className="rounded-sm text-muted-foreground hover:text-foreground"
                  >
                    <X aria-hidden className="size-3" />
                  </button>
                </span>
              ) : null}
              {preferences.creator !== "all" ? (
                <span className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 px-2 py-0.5 text-micro text-foreground">
                  {creatorLabel(t, preferences.creator)}
                  <button
                    type="button"
                    aria-label={t(($) => $.filters.clear)}
                    onClick={() => setPreferences(wsId, { creator: "all" })}
                    className="rounded-sm text-muted-foreground hover:text-foreground"
                  >
                    <X aria-hidden className="size-3" />
                  </button>
                </span>
              ) : null}
              {preferences.assignee && !showTeammateStrip ? (
                <span className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 px-2 py-0.5 text-micro text-foreground">
                  {memberName(preferences.assignee)}
                  <button
                    type="button"
                    aria-label={t(($) => $.filters.clear)}
                    onClick={() => setAssigneeFilter(null)}
                    className="rounded-sm text-muted-foreground hover:text-foreground"
                  >
                    <X aria-hidden className="size-3" />
                  </button>
                </span>
              ) : null}
              {activeProjectTitle ? (
                <span className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 px-2 py-0.5 text-micro text-foreground">
                  {activeProjectTitle}
                  <button
                    type="button"
                    aria-label={t(($) => $.filters.clear)}
                    onClick={() => setPreferences(wsId, { project: null })}
                    className="rounded-sm text-muted-foreground hover:text-foreground"
                  >
                    <X aria-hidden className="size-3" />
                  </button>
                </span>
              ) : null}
            </div>
          ) : null}

          {/* Quick-Add Composer */}
          {!isGuest ? (
            <div
              data-testid="todo-quick-create"
              className={cn(
                "rounded-xl border bg-card shadow-surface transition-[border-color,box-shadow] focus-within:border-brand/50 focus-within:ring-2 focus-within:ring-brand/15",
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
                  maxLength={300}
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
                  className="h-7 min-w-0 flex-1 border-0 bg-transparent px-0 text-body shadow-none placeholder:text-muted-foreground focus-visible:ring-0"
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
                  moduleOptions={mention.moduleOptions}
                  cockpitOptions={mention.cockpitOptions}
                  options={mention.options}
                  activeIndex={mention.activeIndex}
                  onHoverIndex={mention.setActiveIndex}
                  selectedAssigneeIds={resolvedAssignees}
                  selectedIssueId={linkedIssue?.id ?? null}
                  selectedModuleId={scope.moduleId}
                  selectedWorkItemId={scope.workItemId}
                  selectedCockpitNodeId={scope.cockpitNodeId}
                  currentUserId={userId}
                  issuesLoading={mention.issuesLoading}
                  onSelect={(option) => applyMentionOption(option, mention.token)}
                />
              </div>

              {hasQuickContextChips ? (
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
                        <ActorAvatar actorType="member" actorId={memberId} name={name || undefined} size="xs" profileLink={false} />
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
                  {!isScopeEmpty(scope) ? (
                    <span
                      data-linked-scope-chip={
                        scope.cockpitNodeId ?? scope.workItemId ?? scope.moduleId ?? scope.projectId ?? ""
                      }
                      className={cn(
                        "inline-flex max-w-full items-center gap-1 rounded-md border px-1.5 py-0.5 text-caption",
                        quickScopeShowsCockpit
                          ? "border-brand/30 bg-brand/10 text-brand"
                          : "border-border bg-muted/40 text-foreground",
                      )}
                    >
                      <QuickScopeIcon aria-hidden className="size-3 shrink-0" />
                      {quickScopeShowsCockpit && quickScopeLevel ? (
                        <span className="shrink-0 font-mono text-micro">
                          {t(($) => $.cockpit.level_tag, { level: quickScopeLevel })}
                        </span>
                      ) : null}
                      <span className="truncate">{quickScopeLabel}</span>
                      <button
                        type="button"
                        aria-label={t(($) => $.scope.clear)}
                        onClick={() => setScope(EMPTY_TODO_SCOPE)}
                        className="ml-0.5 rounded-sm opacity-70 hover:opacity-100"
                      >
                        <X aria-hidden className="size-3" />
                      </button>
                    </span>
                  ) : null}
                </div>
              ) : null}

              <div className="flex flex-wrap items-center justify-between gap-2 rounded-b-xl border-t border-border/60 bg-muted/25 px-3 py-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <TodoAssigneePicker
                    members={assignableMembers}
                    selectedIds={resolvedAssignees}
                    currentUserId={userId}
                    multiple
                    ariaLabel={t(($) => $.quick.assignee)}
                    onToggleId={(memberId) =>
                      setAssignees((current) => {
                        const base = current.length > 0 ? current : userId ? [userId] : [];
                        if (base.includes(memberId)) {
                          const next = base.filter((id) => id !== memberId);
                          if (next.length === 0) {
                            return memberId === userId ? base : [];
                          }
                          return next;
                        }
                        return [...base, memberId];
                      })}
                  />
                  <TodoDatePicker
                    value={dueDate || null}
                    onChange={(next) => setDueDate(next ?? "")}
                    ariaLabel={t(($) => $.quick.due)}
                  />
                  <TodoPriorityPicker
                    value={priority}
                    onChange={setPriority}
                    ariaLabel={t(($) => $.quick.priority)}
                  />
                  <TodoScopePicker
                    projects={projects}
                    modules={modules}
                    cockpitNodes={cockpitNodes}
                    value={scope}
                    onChange={setScope}
                    ariaLabel={t(($) => $.scope.trigger_empty)}
                  />
                  <TodoVisibilityToggle
                    visibility={visibility}
                    onToggle={() => setVisibility((current) => (current === "private" ? "workspace" : "private"))}
                    disabled={!assignedToSelf}
                  />
                </div>
                <Button size="sm" onClick={submit} disabled={create.isPending}>
                  <Plus aria-hidden className="size-3.5" />
                  {t(($) => $.quick.add)}
                </Button>
              </div>
            </div>
          ) : null}

          {/* Deep-link spotlight card */}
          {pinnedSpotlightTodo ? (
            <section
              data-testid="todo-pinned-spotlight"
              aria-label={t(($) => $.row.pinned_notice)}
              className="flex flex-col gap-1"
            >
              <div className="flex items-center justify-between px-1">
                <span className="text-micro font-medium text-brand">
                  {t(($) => $.row.pinned_notice)}
                </span>
                <Button type="button" variant="ghost" size="xs" onClick={dismissDeepLink}>
                  <X aria-hidden className="size-3" />
                  {t(($) => $.row.dismiss_pinned)}
                </Button>
              </div>
              <ul className="p-0">
                <TodoRow
                  todo={pinnedSpotlightTodo}
                  wsId={wsId}
                  members={assignableMembers}
                  projects={projects}
                  modules={modules}
                  cockpitNodes={cockpitNodes}
                  currentUserId={userId}
                  isAdmin={isAdmin}
                  memberName={memberName}
                  agentName={agentName}
                  canComplete={canComplete(pinnedSpotlightTodo)}
                  showAssignee
                  expanded
                  onExpandChange={(open) => {
                    if (!open) dismissDeepLink();
                  }}
                  onPromote={setPromoteTodo}
                  className="mx-0 my-0"
                />
              </ul>
            </section>
          ) : null}

          {/* Main Todo List */}
          {list.isPending && !isGuest ? (
            <div className="flex flex-col gap-2 py-2" aria-busy="true">
              <div className="h-12 animate-pulse motion-reduce:animate-none rounded-lg bg-muted/40" />
              <div className="h-12 animate-pulse motion-reduce:animate-none rounded-lg bg-muted/40" />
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
            <div className="flex flex-col gap-4">
              {preferences.grouping === "none" ? (
                <DndContext
                  sensors={sensors}
                  collisionDetection={closestCenter}
                  modifiers={[restrictToVerticalAxis]}
                  onDragEnd={handleDragEnd}
                >
                  <SortableContext items={todos.map((item) => item.id)} strategy={verticalListSortingStrategy}>
                    <ul className="rounded-xl border border-border bg-card">
                      {todos.map((todo) => (
                        <SortableTodoRow
                          key={todo.id}
                          dragEnabled={dragEnabled}
                          todo={todo}
                          wsId={wsId}
                          members={assignableMembers}
                          projects={projects}
                          modules={modules}
                          cockpitNodes={cockpitNodes}
                          currentUserId={userId}
                          isAdmin={isAdmin}
                          memberName={memberName}
                          agentName={agentName}
                          canComplete={canComplete(todo)}
                          showAssignee={showAssigneeOnRow}
                          expanded={expandedTodoId === todo.id}
                          onExpandChange={(open) => handleRowExpandChange(todo.id, open)}
                          onPromote={setPromoteTodo}
                        />
                      ))}
                    </ul>
                  </SortableContext>
                </DndContext>
              ) : (
                groups.map((group) => (
                  <section key={group.key} aria-label={group.label || undefined} className="flex flex-col gap-1.5">
                    {group.label ? (
                      <h2 className="flex items-center gap-1.5 px-1 text-caption font-medium text-muted-foreground">
                        <span>{group.label}</span>
                        <span className="tabular-nums text-muted-foreground">{group.todos.length}</span>
                      </h2>
                    ) : null}
                    <ul className="rounded-xl border border-border bg-card">
                      {group.todos.map((todo) => (
                        <TodoRow
                          key={todo.id}
                          todo={todo}
                          wsId={wsId}
                          members={assignableMembers}
                          projects={projects}
                          modules={modules}
                          cockpitNodes={cockpitNodes}
                          currentUserId={userId}
                          isAdmin={isAdmin}
                          memberName={memberName}
                          agentName={agentName}
                          canComplete={canComplete(todo)}
                          showAssignee={showAssigneeOnRow}
                          expanded={expandedTodoId === todo.id}
                          onExpandChange={(open) => handleRowExpandChange(todo.id, open)}
                          onPromote={setPromoteTodo}
                        />
                      ))}
                    </ul>
                  </section>
                ))
              )}

              <div className="flex items-center justify-between gap-2 px-1">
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

          {/* Collapsible Completed section */}
          {preferences.status === "open" && !isGuest ? (
            <section className="pt-1">
              <button
                type="button"
                data-testid="todo-completed-toggle"
                aria-expanded={showCompleted}
                onClick={() => setShowCompleted((open) => !open)}
                className="inline-flex h-7 items-center gap-1.5 rounded-md px-1.5 text-caption text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
              >
                <ChevronRight
                  aria-hidden
                  className={cn(
                    "size-3.5 transition-transform duration-150",
                    showCompleted && "rotate-90",
                  )}
                />
                <span>{t(($) => $.row.completed_section)}</span>
              </button>
              <PanelDisclosure open={showCompleted}>
                <CompletedTodosDrawer
                  wsId={wsId}
                  baseParams={params}
                  members={assignableMembers}
                  projects={projects}
                  modules={modules}
                  cockpitNodes={cockpitNodes}
                  currentUserId={userId}
                  isAdmin={isAdmin}
                  memberName={memberName}
                  agentName={agentName}
                  canComplete={canComplete}
                  showAssignee={showAssigneeOnRow}
                  expandedTodoId={expandedTodoId}
                  onExpandTodo={setExpandedTodoId}
                  onPromote={setPromoteTodo}
                />
              </PanelDisclosure>
            </section>
          ) : null}
        </div>
      </div>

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

function tabLabel(t: TFunction<"todos">, preset: TodoViewPreset): string {
  if (preset === "my") return t(($) => $.tabs.my);
  if (preset === "assigned_by_me") return t(($) => $.tabs.assigned_by_me);
  if (preset === "from_agents") return t(($) => $.tabs.from_agents);
  return t(($) => $.tabs.all);
}

function statusLabel(t: TFunction<"todos">, status: TodoStatus | "all"): string {
  if (status === "open") return t(($) => $.status.open);
  if (status === "done") return t(($) => $.status.done);
  if (status === "cancelled") return t(($) => $.status.cancelled);
  return t(($) => $.status.all);
}

function creatorLabel(t: TFunction<"todos">, creator: TodoCreatorType | "all"): string {
  if (creator === "member") return t(($) => $.filters.creator_people);
  if (creator === "agent") return t(($) => $.filters.creator_agents);
  return t(($) => $.filters.creator_anyone);
}

function groupingLabel(t: TFunction<"todos">, grouping: TodoGrouping): string {
  if (grouping === "assignee") return t(($) => $.filters.group_assignee);
  if (grouping === "due_date") return t(($) => $.filters.group_due_date);
  return t(($) => $.filters.group_none);
}
