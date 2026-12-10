"use client";

import { useEffect, useRef, useState, type ButtonHTMLAttributes, type CSSProperties, type Ref } from "react";
import { toast } from "sonner";
import { cockpitObjectPath } from "@multica/core/cockpit";
import { issueRouteRef, useWorkspacePaths } from "@multica/core/paths";
import { useDeleteTodo, useUpdateTodo } from "@multica/core/todos";
import type { MemberWithUser, Module, Project, TodoItem, UpdateTodoRequest } from "@multica/core/types";
import { isImeComposing } from "@multica/core/utils";
import {
  ArrowUpRight,
  Blocks,
  Calendar,
  FolderKanban,
  GripVertical,
  Layers,
  ListTree,
  Lock,
  MoreHorizontal,
  Pencil,
  Trash2,
} from "@multica/ui/icons";
import { Button } from "@multica/ui/components/ui/button";
import { Input } from "@multica/ui/components/ui/input";
import { Textarea } from "@multica/ui/components/ui/textarea";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@multica/ui/components/ui/dropdown-menu";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@multica/ui/components/ui/alert-dialog";
import { copyText } from "@multica/ui/lib/clipboard";
import { cn } from "@multica/ui/lib/utils";
import { PanelDisclosure } from "../layout/panel-nav";
import { PriorityIcon } from "../issues/components/priority-icon";
import { AppLink } from "../navigation";
import { useT } from "../i18n";
import {
  buildScopeUpdatePatch,
  formatCockpitNodeLabel,
  formatLinkedScopeLabel,
  isCockpitNodeFinest,
  scopeFromTodo,
  type FlatCockpitNodeOption,
} from "./todo-cockpit-tree";
import { TodoDetailsEditor } from "./todo-details-editor";
import {
  TodoAssigneePicker,
  TodoDatePicker,
  TodoIssuePicker,
  TodoPriorityPicker,
  TodoScopePicker,
} from "./todo-pickers";
import {
  TodoAssigneeProgressList,
  TodoAssigneesChip,
  TodoCheckbox,
  TodoCreatorChip,
  TodoDetailsChips,
  TodoDueChip,
  TodoMemberChip,
  TodoPriorityChip,
  TodoVisibilityToggle,
  getTodoAssigneeIds,
  getTodoAssignees,
  getTodoProgress,
  isTodoCheckedForViewer,
  isTodoIndeterminateForViewer,
  todayDateOnly,
  useTodoToggleWithUndo,
} from "./todo-shared";

const EMPTY_MODULES: Module[] = [];
const EMPTY_COCKPIT_NODES: FlatCockpitNodeOption[] = [];

export interface TodoRowProps {
  todo: TodoItem;
  wsId: string;
  members: MemberWithUser[];
  projects: Project[];
  modules?: Module[];
  cockpitNodes?: FlatCockpitNodeOption[];
  currentUserId: string | null;
  isAdmin?: boolean;
  /** Resolved display names, keyed by user id and by agent id. */
  memberName: (userId: string) => string;
  agentName: (agentId: string) => string;
  canComplete: boolean;
  /** Hide the assignee chip when the list is already grouped by assignee. */
  showAssignee?: boolean;
  /** Controlled inline expansion state (Things 3 / Todoist style). */
  expanded: boolean;
  onExpandChange: (expanded: boolean) => void;
  /** Optional promote-to-issue handler. */
  onPromote?: (todo: TodoItem) => void;
  /** Compact density for embedded surfaces such as IssueTodosSection. */
  compact?: boolean;
  /** Optional drag handle props supplied by `@dnd-kit/sortable`. */
  dragHandleProps?: ButtonHTMLAttributes<HTMLButtonElement>;
  isDragging?: boolean;
  /** Optional ref and style for sortable `<li>` positioning. */
  containerRef?: Ref<HTMLLIElement>;
  containerStyle?: CSSProperties;
  className?: string;
}

/**
 * One todo row. Clicking the row expands it smoothly in place for direct
 * inline editing (title, notes, and instant-save popover pickers for assignee,
 * due date, priority, project/module/work-item scope, cockpit category at any
 * level, linked issue, and privacy) — no separate modal dialog required.
 */
export function TodoRow({
  todo,
  wsId,
  members,
  projects,
  modules = EMPTY_MODULES,
  cockpitNodes = EMPTY_COCKPIT_NODES,
  currentUserId,
  isAdmin = false,
  memberName,
  agentName,
  canComplete,
  showAssignee = true,
  expanded,
  onExpandChange,
  onPromote,
  compact = false,
  dragHandleProps,
  isDragging = false,
  containerRef,
  containerStyle,
  className,
}: TodoRowProps) {
  const { t } = useT("todos");
  const p = useWorkspacePaths();
  const { toggleTodo, isPending: toggling } = useTodoToggleWithUndo();
  const update = useUpdateTodo();
  const remove = useDeleteTodo();

  const [confirmDelete, setConfirmDelete] = useState(false);
  const [draftTitle, setDraftTitle] = useState(todo.title);
  const [draftNotes, setDraftNotes] = useState(todo.notes);
  const [assigneePickerOpen, setAssigneePickerOpen] = useState(false);
  const [draftAssigneeIds, setDraftAssigneeIds] = useState<string[]>(() => getTodoAssigneeIds(todo));
  const titleInputRef = useRef<HTMLInputElement>(null);

  const wasExpandedRef = useRef(false);
  const cancelledRef = useRef(false);
  const committedRef = useRef(false);
  const draftRef = useRef({ title: todo.title, notes: todo.notes });
  draftRef.current = { title: draftTitle, notes: draftNotes };
  const draftAssigneeIdsRef = useRef<string[]>(draftAssigneeIds);
  draftAssigneeIdsRef.current = draftAssigneeIds;
  const submittedAssigneeKeyRef = useRef<string | null>(null);

  const done = todo.status === "done";
  const assignees = getTodoAssignees(todo);
  const assigneeIds = getTodoAssigneeIds(todo);
  const assigneeIdsKey = assigneeIds.join(",");
  const progress = getTodoProgress(todo);
  const viewerChecked = isTodoCheckedForViewer(todo, currentUserId);
  const viewerIndeterminate = isTodoIndeterminateForViewer(todo, currentUserId);
  const viewerIsAssignee = !!currentUserId && assigneeIds.includes(currentUserId);
  const mainCheckboxLabel = progress.isMulti
    ? viewerIsAssignee
      ? viewerChecked
        ? t(($) => $.row.reopen_mine)
        : t(($) => $.row.complete_mine)
      : done
        ? t(($) => $.row.reopen_all)
        : t(($) => $.row.complete_all)
    : undefined;
  const creatorIsAssignee =
    todo.creator_type === "member" &&
    assignees.length === 1 &&
    assignees[0]?.user_id === todo.creator_id;
  const fromAgent = todo.creator_type === "agent";
  const creatorName = fromAgent ? agentName(todo.creator_id) : memberName(todo.creator_id);
  const assigneeName = memberName(todo.assignee_user_id);

  const projectTitle = todo.project_id
    ? projects.find((project) => project.id === todo.project_id)?.title ?? null
    : null;
  const matchedModule = todo.module_id
    ? modules.find((mod) => mod.id === todo.module_id) ?? null
    : null;
  const moduleTitle = todo.module_title ?? matchedModule?.title ?? null;
  const moduleProjectId = todo.project_id ?? matchedModule?.project_id ?? null;

  const workItemLabel = todo.linked_work_item_id
    ? formatCockpitNodeLabel(todo.linked_work_item_code, todo.linked_work_item_name)
    : "";
  const cockpitNodeLabel = todo.linked_cockpit_node_id
    ? formatCockpitNodeLabel(todo.linked_cockpit_node_code, todo.linked_cockpit_node_name)
    : "";
  const ownershipLevel = todo.linked_cockpit_node_level ?? 0;
  const scopeValue = scopeFromTodo(todo);
  const cockpitNodeIsFinest = isCockpitNodeFinest(scopeValue, ownershipLevel);

  // Backend enforces that only a self-created, single self-assigned human todo may be private.
  const canBePrivate =
    !!currentUserId &&
    todo.creator_type === "member" &&
    todo.creator_id === currentUserId &&
    assignees.length === 1 &&
    assignees[0]?.user_id === currentUserId;
  const canDraftBePrivate = canBePrivate && draftAssigneeIds.length === 1 && draftAssigneeIds[0] === currentUserId;
  const editingPending = update.isPending || toggling;

  const commitPatch = (
    partial: Omit<UpdateTodoRequest, "expected_revision">,
    options?: { includeDirtyText?: boolean },
  ): Promise<boolean> => {
    if (!canComplete) return Promise.resolve(false);
    const includeText = options?.includeDirtyText ?? true;
    const patch: UpdateTodoRequest = {
      ...partial,
      expected_revision: todo.revision,
    };
    if (includeText) {
      const trimmed = draftRef.current.title.trim();
      if (trimmed && trimmed !== todo.title && patch.title === undefined) {
        patch.title = trimmed;
      }
      if (draftRef.current.notes !== todo.notes && patch.notes === undefined) {
        patch.notes = draftRef.current.notes;
      }
    }
    return update.mutateAsync({ id: todo.id, ...patch }).then(() => true, (error) => {
      if (patch.assignee_user_ids) {
        submittedAssigneeKeyRef.current = null;
        const previousIds = getTodoAssigneeIds(todo);
        draftAssigneeIdsRef.current = previousIds;
        setDraftAssigneeIds(previousIds);
      }
      toast.error(error instanceof Error && error.message ? error.message : t(($) => $.edit.failed));
      return false;
    });
  };

  const assigneesDiffer = (nextIds: string[], currentIds: string[]) =>
    nextIds.length !== currentIds.length ||
    nextIds.some((id, index) => id !== currentIds[index]);

  const buildAssigneePatch = (nextIds: string[]): Omit<UpdateTodoRequest, "expected_revision"> | null => {
    if (nextIds.length === 0) return null;
    const nextKey = nextIds.join(",");
    if (submittedAssigneeKeyRef.current === nextKey) return null;
    const currentIds = getTodoAssigneeIds(todo);
    if (!assigneesDiffer(nextIds, currentIds)) return null;
    const notSoleSelf =
      !currentUserId ||
      todo.creator_type !== "member" ||
      todo.creator_id !== currentUserId ||
      nextIds.length !== 1 ||
      nextIds[0] !== currentUserId;
    return {
      assignee_user_ids: nextIds,
      ...(todo.visibility === "private" && notSoleSelf ? { visibility: "workspace" as const } : {}),
    };
  };

  const commitAssigneesIfDirty = (nextIds: string[]) => {
    const patch = buildAssigneePatch(nextIds);
    if (!patch) return;
    submittedAssigneeKeyRef.current = nextIds.join(",");
    commitPatch(patch);
  };

  const commitTextIfDirty = () => {
    if (!canComplete) return;
    const trimmed = draftRef.current.title.trim();
    const titleChanged = trimmed.length > 0 && trimmed !== todo.title;
    const notesChanged = draftRef.current.notes !== todo.notes;
    const assigneePatch = buildAssigneePatch(draftAssigneeIdsRef.current);
    if (!titleChanged && !notesChanged && !assigneePatch) return;
    commitPatch(
      {
        ...(titleChanged ? { title: trimmed } : {}),
        ...(notesChanged ? { notes: draftRef.current.notes } : {}),
        ...(assigneePatch ?? {}),
      },
      { includeDirtyText: false },
    );
  };

  useEffect(() => {
    if (expanded && !wasExpandedRef.current) {
      cancelledRef.current = false;
      committedRef.current = false;
      submittedAssigneeKeyRef.current = null;
      setDraftTitle(todo.title);
      setDraftNotes(todo.notes);
      const initialIds = getTodoAssigneeIds(todo);
      draftAssigneeIdsRef.current = initialIds;
      setDraftAssigneeIds(initialIds);
      requestAnimationFrame(() => {
        titleInputRef.current?.focus();
      });
    } else if (!expanded && wasExpandedRef.current) {
      if (!cancelledRef.current && !committedRef.current) {
        commitTextIfDirty();
      }
      cancelledRef.current = false;
      committedRef.current = false;
    }
    wasExpandedRef.current = expanded;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- intentionally keyed to expansion edge transitions
  }, [expanded]);

  useEffect(() => {
    if (!expanded) {
      setDraftTitle(todo.title);
      setDraftNotes(todo.notes);
    }
  }, [expanded, todo.notes, todo.title]);

  useEffect(() => {
    if (assigneePickerOpen) return;
    submittedAssigneeKeyRef.current = null;
    const nextIds = getTodoAssigneeIds(todo);
    draftAssigneeIdsRef.current = nextIds;
    setDraftAssigneeIds(nextIds);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- opening loads the draft and closing keeps it until the server responds
  }, [assigneeIdsKey, todo.revision]);

  const finishEditing = () => {
    committedRef.current = true;
    commitTextIfDirty();
    onExpandChange(false);
  };

  const cancelEditing = () => {
    cancelledRef.current = true;
    setDraftTitle(todo.title);
    setDraftNotes(todo.notes);
    const resetIds = getTodoAssigneeIds(todo);
    draftAssigneeIdsRef.current = resetIds;
    setDraftAssigneeIds(resetIds);
    setAssigneePickerOpen(false);
    onExpandChange(false);
  };

  const projectHref = todo.project_id ? p.projectDetail(todo.project_id) : null;
  const moduleHref = todo.module_id && moduleProjectId
    ? `${p.projectDetail(moduleProjectId)}?module=${encodeURIComponent(todo.module_id)}`
    : null;
  const workItemHref = todo.linked_work_item_id
    ? cockpitObjectPath(p.cockpit(), { kind: "node", id: todo.linked_work_item_id })
    : null;
  const cockpitNodeHref = todo.linked_cockpit_node_id
    ? cockpitObjectPath(p.cockpit(), { kind: "node", id: todo.linked_cockpit_node_id })
    : null;
  const linkedHref = todo.linked_issue_id
    ? `${p.issueDetail(issueRouteRef({
      id: todo.linked_issue_id,
      identifier: todo.linked_issue_identifier,
    }))}${todo.source_comment_id ? `#comment-${todo.source_comment_id}` : ""}`
    : null;
  const promotedHref = todo.promoted_issue_id
    ? p.issueDetail(issueRouteRef({ id: todo.promoted_issue_id, identifier: todo.promoted_issue_identifier }))
    : null;
  const linkedIssueLabel = todo.linked_issue_identifier ?? todo.linked_issue_title ?? "";
  const promotedIssueLabel = todo.promoted_issue_identifier ?? todo.promoted_issue_title ?? "";
  const buildIssueAction = (
    key: "linked" | "promoted",
    href: string,
    identifier: string,
    issueTitle: string | null | undefined,
  ) => {
    const label = identifier
      ? t(($) => $.row.open_issue, { identifier })
      : t(($) => $.promote.open);
    return {
      key,
      href,
      label,
      ariaLabel: label,
      title: issueTitle || identifier || label,
    };
  };
  const rowIssueActions = [
    linkedHref && !compact
      ? buildIssueAction("linked", linkedHref, linkedIssueLabel, todo.linked_issue_title)
      : null,
    promotedHref && todo.promoted_issue_id !== todo.linked_issue_id
      ? buildIssueAction("promoted", promotedHref, promotedIssueLabel, todo.promoted_issue_title)
      : null,
  ].filter((action): action is NonNullable<typeof action> => action !== null);
  const expandedIssueActions = [
    linkedHref
      ? buildIssueAction("linked", linkedHref, linkedIssueLabel, todo.linked_issue_title)
      : null,
    promotedHref && todo.promoted_issue_id !== todo.linked_issue_id
      ? buildIssueAction("promoted", promotedHref, promotedIssueLabel, todo.promoted_issue_title)
      : null,
  ].filter((action): action is NonNullable<typeof action> => action !== null);

  const hasCollapsedMeta =
    progress.isMulti ||
    showAssignee ||
    todo.priority !== "none" ||
    !!todo.due_date ||
    !!todo.due_time ||
    todo.recurrence !== "none" ||
    todo.subtasks.length > 0 ||
    todo.tags.length > 0 ||
    !!moduleTitle ||
    !!projectTitle ||
    !!workItemLabel ||
    !!cockpitNodeLabel ||
    todo.visibility === "private" ||
    (!creatorIsAssignee && !!creatorName);

  const linkedIssueValue = todo.linked_issue_id
    ? {
      id: todo.linked_issue_id,
      identifier: todo.linked_issue_identifier ?? "",
      title: todo.linked_issue_title ?? "",
    }
    : null;

  const handleScopeChange = (next: Parameters<typeof buildScopeUpdatePatch>[1]) => {
    const patch = buildScopeUpdatePatch(todo, next);
    if (Object.keys(patch).length > 0) {
      commitPatch(patch);
    }
  };

  const ownershipTitle = [
    projectTitle,
    moduleTitle,
    workItemLabel,
    cockpitNodeIsFinest ? cockpitNodeLabel : "",
  ]
    .filter(Boolean)
    .join(" / ");

  const renderOwnershipChip = () => {
    if (cockpitNodeIsFinest && todo.linked_cockpit_node_id && cockpitNodeHref && cockpitNodeLabel) {
      return (
        <AppLink
          href={cockpitNodeHref}
          onClick={(event) => event.stopPropagation()}
          title={ownershipTitle || cockpitNodeLabel}
          aria-label={t(($) => $.row.open_cockpit_node, { name: cockpitNodeLabel })}
          className="inline-flex max-w-52 items-center gap-1 rounded-md bg-brand/8 px-1.5 py-0.5 text-micro text-brand hover:bg-brand/15"
        >
          <Layers aria-hidden className="size-3 shrink-0" />
          {ownershipLevel ? (
            <span className="shrink-0 font-mono">
              {t(($) => $.cockpit.level_tag, { level: ownershipLevel })}
            </span>
          ) : null}
          <span className="truncate">{cockpitNodeLabel}</span>
        </AppLink>
      );
    }

    if (todo.linked_work_item_id && workItemHref) {
      return (
        <AppLink
          href={workItemHref}
          onClick={(event) => event.stopPropagation()}
          title={ownershipTitle || workItemLabel}
          aria-label={t(($) => $.row.open_work_item, { name: workItemLabel })}
          className="inline-flex max-w-48 items-center gap-1 rounded-md bg-muted/60 px-1.5 py-0.5 text-micro text-muted-foreground hover:text-foreground"
        >
          <ListTree aria-hidden className="size-3 shrink-0" />
          <span className="truncate">{workItemLabel}</span>
        </AppLink>
      );
    }

    if (todo.module_id && moduleTitle && moduleHref) {
      const label = formatLinkedScopeLabel(todo.linked_cockpit_node_code, moduleTitle);
      return (
        <AppLink
          href={moduleHref}
          onClick={(event) => event.stopPropagation()}
          title={ownershipTitle || label}
          aria-label={t(($) => $.row.open_module, { name: moduleTitle })}
          className="inline-flex max-w-44 items-center gap-1 rounded-md bg-muted/60 px-1.5 py-0.5 text-micro text-muted-foreground hover:text-foreground"
        >
          <Blocks aria-hidden className="size-3 shrink-0" />
          <span className="truncate">{label}</span>
        </AppLink>
      );
    }

    if (todo.project_id && projectTitle && projectHref) {
      const label = formatLinkedScopeLabel(todo.linked_cockpit_node_code, projectTitle);
      return (
        <AppLink
          href={projectHref}
          onClick={(event) => event.stopPropagation()}
          title={ownershipTitle || label}
          aria-label={t(($) => $.row.open_project, { name: projectTitle })}
          className="inline-flex max-w-40 items-center gap-1 rounded-md bg-muted/60 px-1.5 py-0.5 text-micro text-muted-foreground hover:text-foreground"
        >
          <FolderKanban aria-hidden className="size-3 shrink-0" />
          <span className="truncate">{label}</span>
        </AppLink>
      );
    }

    if (todo.linked_cockpit_node_id && cockpitNodeHref && cockpitNodeLabel) {
      return (
        <AppLink
          href={cockpitNodeHref}
          onClick={(event) => event.stopPropagation()}
          title={ownershipTitle || cockpitNodeLabel}
          aria-label={t(($) => $.row.open_cockpit_node, { name: cockpitNodeLabel })}
          className="inline-flex max-w-52 items-center gap-1 rounded-md bg-brand/8 px-1.5 py-0.5 text-micro text-brand hover:bg-brand/15"
        >
          <Layers aria-hidden className="size-3 shrink-0" />
          {ownershipLevel ? (
            <span className="shrink-0 font-mono">
              {t(($) => $.cockpit.level_tag, { level: ownershipLevel })}
            </span>
          ) : null}
          <span className="truncate">{cockpitNodeLabel}</span>
        </AppLink>
      );
    }

    return null;
  };

  return (
    <li
      ref={containerRef}
      style={containerStyle}
      data-todo-row={todo.id}
      data-todo-expanded={expanded ? "true" : "false"}
      className={cn(
        "group relative list-none transition-colors",
        expanded
          ? "z-10 -mx-1 my-1 rounded-xl border border-brand/40 bg-card px-3.5 py-3 shadow-surface"
          : compact
            ? "rounded-md px-2 py-1.5 hover:bg-muted/40"
            : "border-b border-border/50 px-3 py-2.5 last:border-b-0 hover:bg-muted/35",
        isDragging && "z-20 rounded-lg border-b-0 bg-card opacity-90 shadow-menu ring-1 ring-border",
        className,
      )}
    >
      <div className="flex items-start gap-2.5">
        {dragHandleProps && !expanded ? (
          <button
            type="button"
            aria-label={t(($) => $.row.drag_reorder)}
            onClick={(event) => event.stopPropagation()}
            {...dragHandleProps}
            className="absolute -left-5 top-2.5 flex size-5 cursor-grab items-center justify-center rounded-sm text-faint-foreground opacity-0 transition-opacity hover:text-muted-foreground focus-visible:opacity-100 group-hover:opacity-100 active:cursor-grabbing"
          >
            <GripVertical aria-hidden className="size-3.5" />
          </button>
        ) : null}

        <TodoCheckbox
          todo={todo}
          checked={viewerChecked}
          indeterminate={viewerIndeterminate}
          label={mainCheckboxLabel}
          disabled={!canComplete || toggling}
          onToggle={() => toggleTodo(todo)}
        />

        <div className="min-w-0 flex-1">
          {expanded && canComplete ? (
            <div className="flex flex-col">
              <Input
                ref={titleInputRef}
                value={draftTitle}
                maxLength={300}
                onChange={(event) => setDraftTitle(event.target.value)}
                onKeyDown={(event) => {
                  if (isImeComposing(event)) return;
                  if (event.key === "Enter") {
                    event.preventDefault();
                    finishEditing();
                  } else if (event.key === "Escape") {
                    event.preventDefault();
                    cancelEditing();
                  }
                }}
                aria-label={t(($) => $.edit.title_label)}
                className="h-7 border-0 bg-transparent px-0 text-body font-medium text-foreground shadow-none focus-visible:ring-0"
              />
            </div>
          ) : (
            <div
              onClick={() => onExpandChange(!expanded)}
              className="cursor-pointer"
            >
              <div className="flex items-start gap-2">
                <span
                  className={cn(
                    "min-w-0 flex-1 text-body text-foreground",
                    done && "text-muted-foreground line-through",
                    expanded && "font-medium",
                  )}
                >
                  {todo.title}
                </span>
                {!expanded && todo.code ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="shrink-0 bg-muted/60 font-mono text-micro tabular-nums text-muted-foreground"
                    aria-label={t(($) => $.unified.copyCode, { code: todo.code })}
                    onClick={async (event) => {
                      event.stopPropagation();
                      if (await copyText(todo.code)) toast.success(t(($) => $.unified.codeCopied));
                      else toast.error(t(($) => $.unified.codeCopyFailed));
                    }}
                  >
                    {todo.code}
                  </Button>
                ) : null}

                {!expanded && rowIssueActions.length > 0 ? (
                  <div
                    onClick={(event) => event.stopPropagation()}
                    className="-my-0.5 flex shrink-0 items-center gap-1"
                  >
                    {rowIssueActions.map((action) => (
                      <AppLink
                        key={action.key}
                        href={action.href}
                        title={action.title}
                        aria-label={action.ariaLabel}
                        data-testid={`todo-open-issue-${action.key}`}
                        className="inline-flex h-6 max-w-44 items-center gap-1 rounded-md border border-brand/30 bg-brand/10 px-2 text-micro font-medium text-brand transition-colors hover:border-brand/50 hover:bg-brand/15 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
                      >
                        <span className="truncate">{action.label}</span>
                        <ArrowUpRight aria-hidden className="size-3 shrink-0" />
                      </AppLink>
                    ))}
                  </div>
                ) : null}

                {!expanded && canComplete ? (
                  <div
                    onClick={(event) => event.stopPropagation()}
                    className="-my-0.5 flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100"
                  >
                    <TodoDatePicker
                      value={todo.due_date}
                      isDone={done}
                      align="end"
                      ariaLabel={t(($) => $.dates.set_due)}
                      onChange={(next) =>
                        commitPatch(
                          next ? { due_date: next } : { clear_due_date: true },
                          { includeDirtyText: false },
                        )}
                      className="size-6 justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
                      trigger={<Calendar aria-hidden className="size-3.5" />}
                    />
                    <TodoPriorityPicker
                      value={todo.priority}
                      align="end"
                      ariaLabel={t(($) => $.edit.priority)}
                      onChange={(next) =>
                        commitPatch({ priority: next }, { includeDirtyText: false })}
                      className="size-6 justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
                      trigger={<PriorityIcon priority={todo.priority} className="size-3.5" />}
                    />
                    <DropdownMenu>
                      <DropdownMenuTrigger
                        render={
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            className="size-6 text-muted-foreground hover:text-foreground"
                            aria-label={t(($) => $.row.more_actions)}
                          >
                            <MoreHorizontal aria-hidden className="size-3.5" />
                          </Button>
                        }
                      />
                      <DropdownMenuContent align="end" className="w-auto min-w-44">
                        <DropdownMenuItem onClick={() => onExpandChange(true)}>
                          <Pencil aria-hidden className="size-3.5" />
                          {t(($) => $.row.edit)}
                        </DropdownMenuItem>
                        {onPromote && !todo.promoted_issue_id ? (
                          <DropdownMenuItem onClick={() => onPromote(todo)}>
                            <ArrowUpRight aria-hidden className="size-3.5" />
                            {t(($) => $.row.promote)}
                          </DropdownMenuItem>
                        ) : null}
                        <DropdownMenuSeparator />
                        <DropdownMenuItem variant="destructive" onClick={() => setConfirmDelete(true)}>
                          <Trash2 aria-hidden className="size-3.5" />
                          {t(($) => $.row.delete)}
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                ) : null}
              </div>

              {!expanded && todo.notes && !compact ? (
                <p className="mt-0.5 line-clamp-1 text-caption text-muted-foreground">{todo.notes}</p>
              ) : null}

              {!expanded && hasCollapsedMeta ? (
                <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                  {progress.isMulti ? (
                    <TodoAssigneesChip
                      todo={todo}
                      currentUserId={currentUserId}
                      isAdmin={isAdmin}
                      memberName={memberName}
                      onToggleAssignee={(targetUserId) =>
                        toggleTodo(todo, { assigneeUserId: targetUserId })}
                      pending={toggling}
                    />
                  ) : showAssignee ? (
                    <TodoMemberChip userId={todo.assignee_user_id} name={assigneeName} />
                  ) : null}
                  <TodoPriorityChip priority={todo.priority} />
                  <TodoDueChip todo={todo} today={todayDateOnly()} />
                  <TodoDetailsChips todo={todo} />
                  {renderOwnershipChip()}
                  {todo.visibility === "private" ? (
                    <span className="inline-flex items-center gap-1 rounded-md bg-muted/60 px-1.5 py-0.5 text-micro text-muted-foreground">
                      <Lock aria-hidden className="size-3" />
                      {t(($) => $.edit.private)}
                    </span>
                  ) : null}
                  {!creatorIsAssignee && creatorName ? (
                    <TodoCreatorChip name={creatorName} fromAgent={fromAgent} />
                  ) : null}
                </div>
              ) : null}
            </div>
          )}

          <PanelDisclosure open={expanded}>
            {canComplete ? (
              <div
                data-testid="todo-inline-editor"
                className="mt-1.5 flex flex-col gap-2.5"
              >
                <Textarea
                  value={draftNotes}
                  onChange={(event) => setDraftNotes(event.target.value)}
                  onKeyDown={(event) => {
                    if (isImeComposing(event)) return;
                    if (event.key === "Escape") {
                      event.preventDefault();
                      cancelEditing();
                    } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                      event.preventDefault();
                      finishEditing();
                    }
                  }}
                  placeholder={t(($) => $.row.add_notes)}
                  aria-label={t(($) => $.edit.notes_label)}
                  rows={2}
                  className="min-h-14 resize-y border-0 bg-muted/30 px-2.5 py-1.5 text-caption text-foreground shadow-none placeholder:text-muted-foreground focus-visible:ring-1 focus-visible:ring-ring/40"
                />

                {progress.isMulti ? (
                  <div
                    data-testid="todo-assignee-progress"
                    className="flex flex-col gap-1.5 rounded-lg border border-border/60 bg-muted/20 p-2"
                  >
                    <div className="px-1 text-micro font-medium text-muted-foreground">
                      {t(($) => $.row.signoff_progress, {
                        completed: progress.completed,
                        total: progress.total,
                      })}
                    </div>
                    <TodoAssigneeProgressList
                      todo={todo}
                      currentUserId={currentUserId}
                      isAdmin={isAdmin}
                      memberName={memberName}
                      onToggleAssignee={(targetUserId) =>
                        toggleTodo(todo, { assigneeUserId: targetUserId })}
                      pending={toggling}
                    />
                  </div>
                ) : null}

                <TodoDetailsEditor todo={todo} pending={editingPending} onPatch={commitPatch} />

                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <TodoAssigneePicker
                      members={members}
                      selectedIds={draftAssigneeIds}
                      currentUserId={currentUserId}
                      multiple
                      minSelected={1}
                      disabled={editingPending}
                      ariaLabel={t(($) => $.edit.assignee)}
                      onOpenChange={(nextOpen) => {
                        setAssigneePickerOpen(nextOpen);
                        if (nextOpen) {
                          const currentIds = getTodoAssigneeIds(todo);
                          draftAssigneeIdsRef.current = currentIds;
                          setDraftAssigneeIds(currentIds);
                        } else {
                          commitAssigneesIfDirty(draftAssigneeIdsRef.current);
                        }
                      }}
                      onToggleId={(memberId) => {
                        const current = draftAssigneeIdsRef.current;
                        let next: string[];
                        if (current.includes(memberId)) {
                          if (current.length <= 1) return;
                          next = current.filter((id) => id !== memberId);
                        } else {
                          next = [...current, memberId];
                        }
                        draftAssigneeIdsRef.current = next;
                        setDraftAssigneeIds(next);
                      }}
                    />
                    <TodoPriorityPicker
                      value={todo.priority}
                      disabled={editingPending}
                      ariaLabel={t(($) => $.edit.priority)}
                      onChange={(next) => {
                        if (next === todo.priority) return;
                        commitPatch({ priority: next });
                      }}
                    />
                    <TodoScopePicker
                      projects={projects}
                      modules={modules}
                      cockpitNodes={cockpitNodes}
                      value={scopeValue}
                      disabled={editingPending}
                      ariaLabel={t(($) => $.scope.trigger_empty)}
                      onChange={handleScopeChange}
                    />
                    <TodoIssuePicker
                      wsId={wsId}
                      value={linkedIssueValue}
                      disabled={editingPending}
                      onChange={(next) => {
                        if ((next?.id ?? null) === todo.linked_issue_id) return;
                        commitPatch(next ? { linked_issue_id: next.id } : { clear_linked_issue_id: true });
                      }}
                    />
                    <TodoVisibilityToggle
                      visibility={canDraftBePrivate ? todo.visibility : "workspace"}
                      disabled={!canDraftBePrivate || editingPending}
                      onToggle={() =>
                        commitPatch({
                          visibility: todo.visibility === "private" ? "workspace" : "private",
                        })}
                    />
                  </div>

                  <div className="flex items-center gap-1">
                    {expandedIssueActions.map((action) => (
                      <AppLink
                        key={action.key}
                        href={action.href}
                        title={action.title}
                        aria-label={action.ariaLabel}
                        data-testid={`todo-expanded-open-issue-${action.key}`}
                        className="inline-flex h-6 max-w-44 items-center gap-1 rounded-md border border-brand/30 bg-brand/10 px-2 text-caption font-medium text-brand transition-colors hover:border-brand/50 hover:bg-brand/15 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
                      >
                        <span className="truncate">{action.label}</span>
                        <ArrowUpRight aria-hidden className="size-3 shrink-0" />
                      </AppLink>
                    ))}
                    {onPromote && !todo.promoted_issue_id ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() => onPromote(todo)}
                        className="text-muted-foreground hover:text-foreground"
                      >
                        <ArrowUpRight aria-hidden className="size-3" />
                        {t(($) => $.row.promote)}
                      </Button>
                    ) : null}
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label={t(($) => $.row.delete)}
                      onClick={() => setConfirmDelete(true)}
                      className="text-muted-foreground hover:text-destructive"
                    >
                      <Trash2 aria-hidden className="size-3.5" />
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      onClick={finishEditing}
                      disabled={!draftTitle.trim() || update.isPending}
                    >
                      {t(($) => $.row.done_editing)}
                    </Button>
                  </div>
                </div>
              </div>
            ) : (
              <div className="mt-2 flex flex-col gap-2">
                {todo.notes ? (
                  <p className="text-caption whitespace-pre-wrap text-muted-foreground">{todo.notes}</p>
                ) : null}
                {progress.isMulti ? (
                  <div
                    data-testid="todo-assignee-progress"
                    className="flex flex-col gap-1.5 rounded-lg border border-border/60 bg-muted/20 p-2"
                  >
                    <div className="px-1 text-micro font-medium text-muted-foreground">
                      {t(($) => $.row.signoff_progress, {
                        completed: progress.completed,
                        total: progress.total,
                      })}
                    </div>
                    <TodoAssigneeProgressList
                      todo={todo}
                      currentUserId={currentUserId}
                      isAdmin={isAdmin}
                      memberName={memberName}
                      onToggleAssignee={(targetUserId) =>
                        toggleTodo(todo, { assigneeUserId: targetUserId })}
                      pending={toggling}
                    />
                  </div>
                ) : null}
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {progress.isMulti ? (
                      <TodoAssigneesChip
                        todo={todo}
                        currentUserId={currentUserId}
                        isAdmin={isAdmin}
                        memberName={memberName}
                        onToggleAssignee={(targetUserId) =>
                          toggleTodo(todo, { assigneeUserId: targetUserId })}
                        pending={toggling}
                      />
                    ) : (
                      <TodoMemberChip userId={todo.assignee_user_id} name={assigneeName} />
                    )}
                    <TodoPriorityChip priority={todo.priority} />
                    <TodoDueChip todo={todo} today={todayDateOnly()} />
                    <TodoDetailsChips todo={todo} />
                    {renderOwnershipChip()}
                    {!creatorIsAssignee && creatorName ? (
                      <TodoCreatorChip name={creatorName} fromAgent={fromAgent} />
                    ) : null}
                  </div>
                  <div className="flex items-center gap-1">
                    {expandedIssueActions.map((action) => (
                      <AppLink
                        key={action.key}
                        href={action.href}
                        title={action.title}
                        aria-label={action.ariaLabel}
                        data-testid={`todo-expanded-open-issue-${action.key}`}
                        className="inline-flex h-6 max-w-44 items-center gap-1 rounded-md border border-brand/30 bg-brand/10 px-2 text-caption font-medium text-brand transition-colors hover:border-brand/50 hover:bg-brand/15 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
                      >
                        <span className="truncate">{action.label}</span>
                        <ArrowUpRight aria-hidden className="size-3 shrink-0" />
                      </AppLink>
                    ))}
                    <Button type="button" variant="ghost" size="xs" onClick={() => onExpandChange(false)}>
                      {t(($) => $.row.dismiss_pinned)}
                    </Button>
                  </div>
                </div>
              </div>
            )}
          </PanelDisclosure>
        </div>
      </div>

      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t(($) => $.delete.title)}</AlertDialogTitle>
            <AlertDialogDescription>{t(($) => $.delete.description)}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t(($) => $.delete.cancel)}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                void remove.mutateAsync(todo).then(
                  () => {
                    setConfirmDelete(false);
                    onExpandChange(false);
                    toast.success(t(($) => $.delete.done));
                  },
                  (error) => {
                    toast.error(error instanceof Error && error.message ? error.message : t(($) => $.delete.failed));
                  },
                );
              }}
            >
              {t(($) => $.delete.confirm)}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </li>
  );
}
