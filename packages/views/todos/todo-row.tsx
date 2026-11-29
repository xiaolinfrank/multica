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
import { cn } from "@multica/ui/lib/utils";
import { PanelDisclosure } from "../layout/panel-nav";
import { PriorityIcon } from "../issues/components/priority-icon";
import { AppLink } from "../navigation";
import { useT } from "../i18n";
import {
  formatCockpitNodeLabel,
  type FlatCockpitNodeOption,
  type LinkedCockpitNodeRef,
} from "./todo-cockpit-tree";
import {
  TodoAssigneePicker,
  TodoCockpitNodePicker,
  TodoDatePicker,
  TodoIssuePicker,
  TodoPriorityPicker,
  TodoScopePicker,
  type TodoScopeSelection,
} from "./todo-pickers";
import {
  TodoCheckbox,
  TodoCreatorChip,
  TodoDueChip,
  TodoMemberChip,
  TodoPriorityChip,
  TodoVisibilityToggle,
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
  const titleInputRef = useRef<HTMLInputElement>(null);

  const wasExpandedRef = useRef(false);
  const cancelledRef = useRef(false);
  const committedRef = useRef(false);
  const draftRef = useRef({ title: todo.title, notes: todo.notes });
  draftRef.current = { title: draftTitle, notes: draftNotes };

  const done = todo.status === "done";
  const creatorIsAssignee = todo.creator_id === todo.assignee_user_id && todo.creator_type === "member";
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
  const showSeparateCockpitBadge =
    !!todo.linked_cockpit_node_id &&
    todo.linked_cockpit_node_id !== todo.linked_work_item_id &&
    !!cockpitNodeLabel;

  // Backend enforces that only a self-created, self-assigned human todo may be private.
  const canBePrivate =
    !!currentUserId &&
    todo.creator_type === "member" &&
    todo.creator_id === currentUserId &&
    todo.assignee_user_id === currentUserId;

  const commitPatch = (
    partial: Omit<UpdateTodoRequest, "expected_revision">,
    options?: { includeDirtyText?: boolean },
  ) => {
    if (!canComplete) return;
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
    void update.mutateAsync({ id: todo.id, ...patch }).catch((error) => {
      toast.error(error instanceof Error && error.message ? error.message : t(($) => $.edit.failed));
    });
  };

  const commitTextIfDirty = () => {
    if (!canComplete) return;
    const trimmed = draftRef.current.title.trim();
    const titleChanged = trimmed.length > 0 && trimmed !== todo.title;
    const notesChanged = draftRef.current.notes !== todo.notes;
    if (!titleChanged && !notesChanged) return;
    commitPatch(
      {
        ...(titleChanged ? { title: trimmed } : {}),
        ...(notesChanged ? { notes: draftRef.current.notes } : {}),
      },
      { includeDirtyText: false },
    );
  };

  useEffect(() => {
    if (expanded && !wasExpandedRef.current) {
      cancelledRef.current = false;
      committedRef.current = false;
      setDraftTitle(todo.title);
      setDraftNotes(todo.notes);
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

  const finishEditing = () => {
    committedRef.current = true;
    commitTextIfDirty();
    onExpandChange(false);
  };

  const cancelEditing = () => {
    cancelledRef.current = true;
    setDraftTitle(todo.title);
    setDraftNotes(todo.notes);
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

  const hasCollapsedMeta =
    showAssignee ||
    todo.priority !== "none" ||
    !!todo.due_date ||
    !!moduleTitle ||
    !!projectTitle ||
    !!workItemLabel ||
    showSeparateCockpitBadge ||
    todo.visibility === "private" ||
    (!creatorIsAssignee && !!creatorName) ||
    !!linkedHref ||
    !!promotedHref;

  const scopeValue: TodoScopeSelection = {
    projectId: todo.project_id,
    moduleId: todo.module_id,
    workItemId: todo.linked_work_item_id,
    moduleTitle: todo.module_title,
    workItemCode: todo.linked_work_item_code,
    workItemName: todo.linked_work_item_name,
  };

  const cockpitNodeValue: LinkedCockpitNodeRef | null = todo.linked_cockpit_node_id
    ? {
      id: todo.linked_cockpit_node_id,
      code: todo.linked_cockpit_node_code ?? "",
      name: todo.linked_cockpit_node_name ?? "",
      level: todo.linked_cockpit_node_level,
    }
    : null;

  const linkedIssueValue = todo.linked_issue_id
    ? {
      id: todo.linked_issue_id,
      identifier: todo.linked_issue_identifier ?? "",
      title: todo.linked_issue_title ?? "",
    }
    : null;

  const handleScopeChange = (next: TodoScopeSelection) => {
    const patch: Omit<UpdateTodoRequest, "expected_revision"> = {};
    if (next.projectId !== todo.project_id) {
      if (next.projectId) patch.project_id = next.projectId;
      else patch.clear_project_id = true;
    }
    if (next.moduleId !== todo.module_id) {
      if (next.moduleId) patch.module_id = next.moduleId;
      else patch.clear_module_id = true;
    }
    if (next.workItemId !== todo.linked_work_item_id) {
      if (next.workItemId) patch.linked_work_item_id = next.workItemId;
      else patch.clear_linked_work_item_id = true;
    }
    if (Object.keys(patch).length > 0) {
      commitPatch(patch);
    }
  };

  const renderReferenceChips = () => (
    <>
      {moduleTitle && moduleHref ? (
        <AppLink
          href={moduleHref}
          onClick={(event) => event.stopPropagation()}
          title={projectTitle ? `${projectTitle} / ${moduleTitle}` : moduleTitle}
          aria-label={t(($) => $.row.open_module, { name: moduleTitle })}
          className="inline-flex max-w-44 items-center gap-1 rounded-md bg-muted/60 px-1.5 py-0.5 text-micro text-muted-foreground hover:text-foreground"
        >
          <Blocks aria-hidden className="size-3 shrink-0" />
          <span className="truncate">{moduleTitle}</span>
        </AppLink>
      ) : projectTitle && projectHref ? (
        <AppLink
          href={projectHref}
          onClick={(event) => event.stopPropagation()}
          className="inline-flex max-w-40 items-center gap-1 rounded-md bg-muted/60 px-1.5 py-0.5 text-micro text-muted-foreground hover:text-foreground"
        >
          <FolderKanban aria-hidden className="size-3 shrink-0" />
          <span className="truncate">{projectTitle}</span>
        </AppLink>
      ) : null}

      {workItemLabel && workItemHref ? (
        <AppLink
          href={workItemHref}
          onClick={(event) => event.stopPropagation()}
          aria-label={t(($) => $.row.open_work_item, { name: workItemLabel })}
          className="inline-flex max-w-48 items-center gap-1 rounded-md bg-muted/60 px-1.5 py-0.5 text-micro text-muted-foreground hover:text-foreground"
        >
          <ListTree aria-hidden className="size-3 shrink-0" />
          <span className="truncate">{workItemLabel}</span>
        </AppLink>
      ) : null}

      {showSeparateCockpitBadge && cockpitNodeHref ? (
        <AppLink
          href={cockpitNodeHref}
          onClick={(event) => event.stopPropagation()}
          aria-label={t(($) => $.row.open_cockpit_node, { name: cockpitNodeLabel })}
          className="inline-flex max-w-52 items-center gap-1 rounded-md bg-brand/8 px-1.5 py-0.5 text-micro text-brand hover:bg-brand/15"
        >
          <Layers aria-hidden className="size-3 shrink-0" />
          {todo.linked_cockpit_node_level ? (
            <span className="shrink-0 font-mono">
              {t(($) => $.cockpit.level_tag, { level: todo.linked_cockpit_node_level })}
            </span>
          ) : null}
          <span className="truncate">{cockpitNodeLabel}</span>
        </AppLink>
      ) : null}
    </>
  );

  return (
    <li
      ref={containerRef}
      style={containerStyle}
      data-todo-row={todo.id}
      data-todo-expanded={expanded ? "true" : "false"}
      className={cn(
        "group relative list-none transition-colors",
        expanded
          ? "z-10 -mx-1 my-1 rounded-xl border border-brand/40 bg-card px-3.5 py-3 shadow-sm"
          : compact
            ? "rounded-md px-2 py-1.5 hover:bg-muted/40"
            : "border-b border-border/50 px-3 py-2.5 last:border-b-0 hover:bg-muted/35",
        isDragging && "z-20 rounded-lg border-b-0 bg-card opacity-90 shadow-md ring-1 ring-border",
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
            className="absolute -left-5 top-2.5 flex size-5 cursor-grab items-center justify-center rounded-sm text-muted-foreground/60 opacity-0 transition-opacity hover:text-muted-foreground focus-visible:opacity-100 group-hover:opacity-100 active:cursor-grabbing"
          >
            <GripVertical aria-hidden className="size-3.5" />
          </button>
        ) : null}

        <TodoCheckbox
          todo={todo}
          checked={done}
          disabled={!canComplete || toggling}
          onToggle={() => toggleTodo(todo)}
        />

        <div className="min-w-0 flex-1">
          {expanded && canComplete ? (
            <div className="flex flex-col">
              <Input
                ref={titleInputRef}
                value={draftTitle}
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
                  {showAssignee ? <TodoMemberChip userId={todo.assignee_user_id} name={assigneeName} /> : null}
                  <TodoPriorityChip priority={todo.priority} />
                  <TodoDueChip todo={todo} today={todayDateOnly()} />
                  {renderReferenceChips()}
                  {todo.visibility === "private" ? (
                    <span className="inline-flex items-center gap-1 rounded-md bg-muted/60 px-1.5 py-0.5 text-micro text-muted-foreground">
                      <Lock aria-hidden className="size-3" />
                      {t(($) => $.row.private)}
                    </span>
                  ) : null}
                  {!creatorIsAssignee && creatorName ? (
                    <TodoCreatorChip name={creatorName} fromAgent={fromAgent} />
                  ) : null}
                  {linkedHref ? (
                    <AppLink
                      href={linkedHref}
                      onClick={(event) => event.stopPropagation()}
                      aria-label={t(($) => $.row.open_issue, {
                        identifier: todo.linked_issue_identifier ?? todo.linked_issue_title ?? "",
                      })}
                      className="inline-flex items-center gap-1 rounded-md bg-muted/60 px-1.5 py-0.5 text-micro text-muted-foreground hover:text-foreground"
                    >
                      <ArrowUpRight aria-hidden className="size-3" />
                      {todo.linked_issue_identifier ?? todo.linked_issue_title ?? ""}
                    </AppLink>
                  ) : null}
                  {promotedHref ? (
                    <AppLink
                      href={promotedHref}
                      onClick={(event) => event.stopPropagation()}
                      className="inline-flex items-center gap-1 rounded-md bg-brand/10 px-1.5 py-0.5 text-micro text-brand hover:bg-brand/15"
                    >
                      <ArrowUpRight aria-hidden className="size-3" />
                      {t(($) => $.row.promoted_issue, { identifier: todo.promoted_issue_identifier ?? "" })}
                    </AppLink>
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
                  className="min-h-14 resize-y border-0 bg-muted/30 px-2.5 py-1.5 text-caption text-foreground shadow-none placeholder:text-muted-foreground/70 focus-visible:ring-1 focus-visible:ring-ring/40"
                />

                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <TodoAssigneePicker
                      members={members}
                      selectedIds={[todo.assignee_user_id]}
                      currentUserId={currentUserId}
                      ariaLabel={t(($) => $.edit.assignee)}
                      onSelectSingle={(nextUserId) => {
                        if (nextUserId === todo.assignee_user_id) return;
                        commitPatch({
                          assignee_user_id: nextUserId,
                          ...(nextUserId !== currentUserId ? { visibility: "workspace" } : {}),
                        });
                      }}
                    />
                    <TodoDatePicker
                      value={todo.due_date}
                      isDone={done}
                      ariaLabel={t(($) => $.edit.due)}
                      onChange={(next) =>
                        commitPatch(next ? { due_date: next } : { clear_due_date: true })}
                    />
                    <TodoPriorityPicker
                      value={todo.priority}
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
                      ariaLabel={t(($) => $.scope.trigger_empty)}
                      onChange={handleScopeChange}
                    />
                    <TodoCockpitNodePicker
                      cockpitNodes={cockpitNodes}
                      value={cockpitNodeValue}
                      ariaLabel={t(($) => $.cockpit.trigger_empty)}
                      onChange={(next) => {
                        if ((next?.id ?? null) === todo.linked_cockpit_node_id) return;
                        commitPatch(
                          next
                            ? { linked_cockpit_node_id: next.id }
                            : { clear_linked_cockpit_node_id: true },
                        );
                      }}
                    />
                    <TodoIssuePicker
                      wsId={wsId}
                      value={linkedIssueValue}
                      onChange={(next) => {
                        if ((next?.id ?? null) === todo.linked_issue_id) return;
                        commitPatch(next ? { linked_issue_id: next.id } : { clear_linked_issue_id: true });
                      }}
                    />
                    <TodoVisibilityToggle
                      visibility={canBePrivate ? todo.visibility : "workspace"}
                      disabled={!canBePrivate || update.isPending}
                      onToggle={() =>
                        commitPatch({
                          visibility: todo.visibility === "private" ? "workspace" : "private",
                        })}
                    />
                  </div>

                  <div className="flex items-center gap-1">
                    {linkedHref ? (
                      <AppLink
                        href={linkedHref}
                        aria-label={t(($) => $.row.open_issue, {
                          identifier: todo.linked_issue_identifier ?? todo.linked_issue_title ?? "",
                        })}
                        className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-caption text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                      >
                        <ArrowUpRight aria-hidden className="size-3" />
                        <span>{t(($) => $.promote.open)}</span>
                      </AppLink>
                    ) : null}
                    {promotedHref ? (
                      <AppLink
                        href={promotedHref}
                        className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-caption text-brand transition-colors hover:bg-brand/10"
                      >
                        <ArrowUpRight aria-hidden className="size-3" />
                        <span>{t(($) => $.row.promoted_issue, { identifier: todo.promoted_issue_identifier ?? "" })}</span>
                      </AppLink>
                    ) : null}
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
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <TodoMemberChip userId={todo.assignee_user_id} name={assigneeName} />
                    <TodoPriorityChip priority={todo.priority} />
                    <TodoDueChip todo={todo} today={todayDateOnly()} />
                    {renderReferenceChips()}
                    {!creatorIsAssignee && creatorName ? (
                      <TodoCreatorChip name={creatorName} fromAgent={fromAgent} />
                    ) : null}
                    {linkedHref ? (
                      <AppLink
                        href={linkedHref}
                        className="inline-flex items-center gap-1 rounded-md bg-muted/60 px-1.5 py-0.5 text-micro text-muted-foreground hover:text-foreground"
                      >
                        <ArrowUpRight aria-hidden className="size-3" />
                        {todo.linked_issue_identifier ?? todo.linked_issue_title ?? ""}
                      </AppLink>
                    ) : null}
                  </div>
                  <Button type="button" variant="ghost" size="xs" onClick={() => onExpandChange(false)}>
                    {t(($) => $.row.dismiss_pinned)}
                  </Button>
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
