"use client";

import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { useAuthStore } from "@multica/core/auth";
import { cockpitPlanOptions, EMPTY_COCKPIT_SCOPE } from "@multica/core/cockpit";
import { moduleListOptions } from "@multica/core/modules/queries";
import { useCurrentMember } from "@multica/core/permissions";
import { projectListOptions } from "@multica/core/projects/queries";
import { useCompleteTodo, useReopenTodo } from "@multica/core/todos";
import { agentListOptions, memberListOptions } from "@multica/core/workspace/queries";
import type { Agent, CockpitNode, MemberWithUser, Module, Project, TodoAssignee, TodoItem, TodoPriority, TodoRecurrence } from "@multica/core/types";
import { Bot, Calendar, Check, Globe, ListChecks, Lock, Minus, RefreshCw } from "@multica/ui/icons";
import { NumberFlow } from "@multica/ui/components/ui/number-flow";
import { cn } from "@multica/ui/lib/utils";
import { Popover, PopoverContent, PopoverTrigger } from "@multica/ui/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@multica/ui/components/ui/tooltip";
import { PriorityIcon } from "../issues/components/priority-icon";
import { ActorAvatar } from "../common/actor-avatar";
import { useLocale, useT } from "../i18n";
import { flattenCockpitNodes } from "./todo-cockpit-tree";
import { dueToneClass, formatRelativeTodoDate } from "./todo-pickers";

const EMPTY_MEMBERS: MemberWithUser[] = [];
const EMPTY_AGENTS: Agent[] = [];
const EMPTY_PROJECTS: Project[] = [];
const EMPTY_MODULES: Module[] = [];
const EMPTY_COCKPIT_NODES: CockpitNode[] = [];

type TodoAssigneeSource = Pick<
  TodoItem,
  "assignee_user_id" | "status" | "completed_at" | "completed_by_type" | "completed_by_id"
> & {
  assignees?: TodoAssignee[];
};

/** Return normalized per-assignee completion rows, synthesizing one from `assignee_user_id` if omitted. */
export function getTodoAssignees(todo: TodoAssigneeSource): TodoAssignee[] {
  if (todo.assignees && todo.assignees.length > 0) {
    return todo.assignees;
  }
  if (todo.assignee_user_id) {
    const isDone = todo.status === "done";
    return [
      {
        user_id: todo.assignee_user_id,
        completed_at: isDone ? (todo.completed_at ?? "") : null,
        completed_by_type: isDone ? todo.completed_by_type : null,
        completed_by_id: isDone ? todo.completed_by_id : null,
      },
    ];
  }
  return [];
}

/** Return ordered assignee user ids for a todo. */
export function getTodoAssigneeIds(todo: TodoAssigneeSource): string[] {
  return getTodoAssignees(todo).map((assignee) => assignee.user_id);
}

/** Sign-off progress counts for a todo. */
export function getTodoProgress(todo: TodoAssigneeSource): {
  completed: number;
  total: number;
  isMulti: boolean;
} {
  const assignees = getTodoAssignees(todo);
  const total = assignees.length;
  const completed =
    todo.status === "done"
      ? total
      : assignees.filter((assignee) => assignee.completed_at !== null).length;
  return { completed, total, isMulti: total > 1 };
}

/** Whether a specific assignee has completed their part of the todo. */
export function isAssigneeDone(todo: TodoAssigneeSource, userId: string): boolean {
  if (todo.status === "done") return true;
  const row = getTodoAssignees(todo).find((assignee) => assignee.user_id === userId);
  return Boolean(row?.completed_at);
}

/** Whether the main checkbox appears checked for the current viewer. */
export function isTodoCheckedForViewer(
  todo: TodoAssigneeSource,
  userId: string | null | undefined,
): boolean {
  if (todo.status === "done") return true;
  if (!userId) return false;
  const myRow = getTodoAssignees(todo).find((assignee) => assignee.user_id === userId);
  return myRow ? Boolean(myRow.completed_at) : false;
}

/**
 * Whether the main checkbox shows a mixed/partial state: an open multi-assignee
 * todo with partial completion viewed by someone who is not one of the assignees.
 */
export function isTodoIndeterminateForViewer(
  todo: TodoAssigneeSource,
  userId: string | null | undefined,
): boolean {
  if (todo.status !== "open") return false;
  const assignees = getTodoAssignees(todo);
  const { completed, total } = getTodoProgress(todo);
  const viewerIsAssignee = !!userId && assignees.some((assignee) => assignee.user_id === userId);
  return total > 1 && completed > 0 && completed < total && !viewerIsAssignee;
}

/** Who may tick a todo off: any assignee, its human creator, or a workspace admin. */
export function canCompleteTodo(
  todo: TodoAssigneeSource & Pick<TodoItem, "creator_type" | "creator_id">,
  userId: string | null | undefined,
  isAdmin: boolean,
): boolean {
  if (!userId) return false;
  return (
    getTodoAssigneeIds(todo).includes(userId) ||
    (todo.creator_type === "member" && todo.creator_id === userId) ||
    isAdmin
  );
}

/** Who may toggle a specific assignee's completion row: that assignee, the human creator, or an admin. */
export function canToggleAssignee(
  todo: Pick<TodoItem, "creator_type" | "creator_id">,
  targetUserId: string,
  userId: string | null | undefined,
  isAdmin: boolean,
): boolean {
  return (
    !!userId &&
    (targetUserId === userId ||
      (todo.creator_type === "member" && todo.creator_id === userId) ||
      isAdmin)
  );
}

/** Today as `YYYY-MM-DD` in local time, the format `due_date` uses. */
export function todayDateOnly(now: Date = new Date()): string {
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${month}-${day}`;
}

export function isTodoOverdue(todo: Pick<TodoItem, "due_date" | "status">, today: string): boolean {
  return todo.status === "open" && !!todo.due_date && todo.due_date < today;
}

/**
 * Workspace-scoped data every Todos surface needs: the member directory,
 * whether the viewer is an admin, and the permission predicate those feed.
 *
 * `wsId` is passed rather than read from context so the issue detail can render
 * a section for the issue's workspace without depending on the route.
 */
export function useTodoContext(wsId: string) {
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const { role } = useCurrentMember(wsId);
  const { data: members = EMPTY_MEMBERS } = useQuery(memberListOptions(wsId));
  const { data: agents = EMPTY_AGENTS } = useQuery(agentListOptions(wsId));
  const isAdmin = role === "owner" || role === "admin";
  const isGuest = role === "guest";
  const assignableMembers = useMemo(
    () => members.filter((member) => member.role !== "guest"),
    [members],
  );
  const memberNames = useMemo(() => {
    const names = new Map<string, string>();
    for (const member of members) names.set(member.user_id, member.name);
    return names;
  }, [members]);
  const agentNames = useMemo(() => {
    const names = new Map<string, string>();
    for (const agent of agents) names.set(agent.id, agent.name);
    return names;
  }, [agents]);
  return {
    userId,
    members,
    assignableMembers,
    agents,
    isAdmin,
    isGuest,
    memberNames,
    memberName: (id: string) => memberNames.get(id) ?? "",
    agentName: (id: string) => agentNames.get(id) ?? "",
    canComplete: (todo: TodoItem) => canCompleteTodo(todo, userId, isAdmin),
  };
}

/**
 * Shared workspace reference lists for Todos: projects, project modules, and
 * the flattened multi-level project cockpit tree (L1/L2/L3 work items/L4+).
 * Uses `retry: false` on the cockpit read so workspaces without a cockpit board
 * settle quietly into an empty array.
 */
export function useTodoReferenceData(wsId: string, enabled = true) {
  const { data: projects = EMPTY_PROJECTS } = useQuery({
    ...projectListOptions(wsId),
    enabled: Boolean(wsId) && enabled,
  });
  const { data: modules = EMPTY_MODULES } = useQuery({
    ...moduleListOptions(wsId),
    enabled: Boolean(wsId) && enabled,
  });
  const { data: planData } = useQuery({
    ...cockpitPlanOptions(wsId, EMPTY_COCKPIT_SCOPE),
    enabled: Boolean(wsId) && enabled,
    retry: false,
  });
  const cockpitNodes = useMemo(
    () => flattenCockpitNodes(planData?.nodes ?? EMPTY_COCKPIT_NODES),
    [planData?.nodes],
  );
  return { projects, modules, cockpitNodes };
}

/**
 * The private/workspace switch. Private is only meaningful for a todo assigned
 * to the viewer, so the control disables (and explains why) the moment the
 * assignee becomes someone else. The caller owns the state transition that
 * resets visibility in that case.
 */
export function TodoVisibilityToggle({
  visibility,
  onToggle,
  disabled,
  className,
}: {
  visibility: TodoItem["visibility"];
  onToggle: () => void;
  disabled: boolean;
  className?: string;
}) {
  const { t } = useT("todos");
  const isPrivate = visibility === "private";
  const hint = disabled ? t(($) => $.quick.private_locked) : isPrivate ? t(($) => $.quick.private_hint) : t(($) => $.quick.workspace_hint);
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label={disabled ? t(($) => $.quick.private_locked) : t(($) => $.quick.private)}
            aria-pressed={isPrivate}
            aria-disabled={disabled || undefined}
            disabled={disabled}
            onClick={(event) => {
              event.stopPropagation();
              onToggle();
            }}
            className={cn(
              "inline-flex h-7 items-center gap-1.5 rounded-md border border-input bg-background px-2 text-caption text-muted-foreground transition-colors hover:border-foreground/25 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50",
              isPrivate && "border-brand/40 bg-brand/5 text-brand",
              className,
            )}
          >
            {isPrivate ? <Lock aria-hidden className="size-3.5" /> : <Globe aria-hidden className="size-3.5" />}
            <span className="truncate">{t(($) => $.quick.private)}</span>
          </button>
        }
      />
      <TooltipContent>{hint}</TooltipContent>
    </Tooltip>
  );
}

export function TodoPriorityChip({ priority }: { priority: TodoPriority }) {
  const { t } = useT("todos");
  if (priority === "none") return null;
  const label =
    priority === "urgent"
      ? t(($) => $.priority.urgent)
      : priority === "high"
        ? t(($) => $.priority.high)
        : priority === "medium"
          ? t(($) => $.priority.medium)
          : t(($) => $.priority.low);
  return (
    <span className="inline-flex items-center gap-1 rounded-md bg-muted/60 px-1.5 py-0.5 text-micro text-muted-foreground">
      <PriorityIcon priority={priority} className="size-3" />
      {label}
    </span>
  );
}

/**
 * Complete/reopen helper shared by TodosPage, IssueTodosSection, and
 * CommentLinkedTodos: checking a todo off shows an immediate Undo toast so an
 * accidental click is one click to revert (matching Todoist / TickTick / Linear).
 */
export function useTodoToggleWithUndo() {
  const { t } = useT("todos");
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const complete = useCompleteTodo();
  const reopen = useReopenTodo();

  const toggleTodo = (
    todo: TodoItem,
    options?: { assigneeUserId?: string; all?: boolean },
  ) => {
    const currentlyDone = options?.assigneeUserId
      ? isAssigneeDone(todo, options.assigneeUserId)
      : options?.all
        ? todo.status === "done"
        : isTodoCheckedForViewer(todo, userId);

    const hasExplicitTarget = Boolean(options?.assigneeUserId || options?.all);
    const input = hasExplicitTarget ? { todo, ...options } : todo;

    if (currentlyDone) {
      void reopen.mutateAsync(input).catch((error) => {
        toast.error(error instanceof Error && error.message ? error.message : t(($) => $.edit.failed));
      });
      return;
    }

    void complete.mutateAsync(input).then(
      (completed) => {
        const undoInput = hasExplicitTarget ? { todo: completed, ...options } : completed;
        const message =
          completed.status === "done"
            ? t(($) => $.row.done_toast, { title: todo.title })
            : (() => {
                const progress = getTodoProgress(completed);
                const isOtherAssignee = Boolean(
                  options?.assigneeUserId && options.assigneeUserId !== userId,
                );
                return isOtherAssignee
                  ? t(($) => $.row.progress_updated_toast, {
                      completed: progress.completed,
                      total: progress.total,
                      title: todo.title,
                    })
                  : t(($) => $.row.part_done_toast, {
                      completed: progress.completed,
                      total: progress.total,
                      title: todo.title,
                    });
              })();
        toast.success(message, {
          action: {
            label: t(($) => $.row.undo),
            onClick: () => {
              void reopen.mutateAsync(undoInput).catch((error) => {
                toast.error(error instanceof Error && error.message ? error.message : t(($) => $.edit.failed));
              });
            },
          },
        });
      },
      (error) => {
        toast.error(error instanceof Error && error.message ? error.message : t(($) => $.edit.failed));
      },
    );
  };

  return {
    toggleTodo,
    isPending: complete.isPending || reopen.isPending,
  };
}

export function TodoDueChip({
  todo,
  today,
  className,
}: {
  todo: TodoItem;
  today: string;
  className?: string;
}) {
  const { t } = useT("todos");
  const locale = useLocale();
  if (!todo.due_date && !todo.due_time) return null;
  const formatted = todo.due_date
    ? formatRelativeTodoDate(todo.due_date, today, locale, t, todo.status === "done")
    : null;
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-micro",
        formatted?.tone === "overdue"
          ? "bg-destructive/10 text-destructive"
          : formatted?.tone === "today"
            ? "bg-brand/10 text-brand"
            : "bg-muted/60 text-muted-foreground",
        formatted && dueToneClass(formatted.tone),
        className,
      )}
    >
      <Calendar aria-hidden className="size-3" />
      {[formatted?.label, todo.due_time].filter(Boolean).join(" ")}
    </span>
  );
}

export function useTodoRecurrenceItems(): { value: TodoRecurrence; label: string }[] {
  const { t } = useT("todos");
  return [
    { value: "none", label: t(($) => $.unified.recurrenceNone) },
    { value: "daily", label: t(($) => $.unified.recurrenceDaily) },
    { value: "weekdays", label: t(($) => $.unified.recurrenceWeekdays) },
    { value: "weekly", label: t(($) => $.unified.recurrenceWeekly) },
    { value: "monthly", label: t(($) => $.unified.recurrenceMonthly) },
  ];
}

const TODO_META_CHIP_CLASS = "inline-flex max-w-40 items-center gap-1 rounded-md bg-muted/60 px-1.5 py-0.5 text-micro text-muted-foreground";

export function TodoDetailsChips({ todo }: { todo: TodoItem }) {
  const { t } = useT("todos");
  const recurrenceItems = useTodoRecurrenceItems();
  const total = todo.subtasks.length;
  const done = todo.subtasks.filter((subtask) => subtask.done).length;
  const recurrence = recurrenceItems.find((item) => item.value === todo.recurrence);
  const overflowTags = todo.tags.slice(3);
  return (
    <>
      {todo.recurrence !== "none" && recurrence ? (
        <span className={TODO_META_CHIP_CLASS}>
          <RefreshCw aria-hidden className="size-3 shrink-0" />
          {recurrence.label}
        </span>
      ) : null}
      {total > 0 ? (
        <span className={TODO_META_CHIP_CLASS} role="img" aria-label={t(($) => $.unified.subtaskProgress, { done, total })}>
          <ListChecks aria-hidden className="size-3 shrink-0" />
          <span aria-hidden className="inline-flex items-center"><NumberFlow value={done} />/<NumberFlow value={total} /></span>
        </span>
      ) : null}
      {todo.tags.slice(0, 3).map((tag) => (
        <span key={tag} className={TODO_META_CHIP_CLASS} title={`#${tag}`}>
          <span className="truncate">#{tag}</span>
        </span>
      ))}
      {overflowTags.length > 0 ? (
        <span className={TODO_META_CHIP_CLASS} title={overflowTags.map((tag) => `#${tag}`).join(", ")}>
          <NumberFlow value={overflowTags.length} prefix="+" />
        </span>
      ) : null}
    </>
  );
}

/** One human's avatar and name, with the "unknown" state the list can hit after a member leaves. */
export function TodoMemberChip({ userId, name }: { userId: string; name: string }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      <ActorAvatar actorType="member" actorId={userId} name={name || undefined} size="xs" profileLink={false} />
      <span className="truncate text-caption text-muted-foreground">{name}</span>
    </span>
  );
}

/** A creator attribution chip: agents get the Bot glyph so the source is unmistakable. */
export function TodoCreatorChip({ name, fromAgent }: { name: string; fromAgent: boolean }) {
  const { t } = useT("todos");
  return (
    <span
      className={cn(
        "inline-flex min-w-0 items-center gap-1 rounded-md bg-muted/60 px-1.5 py-0.5 text-micro text-muted-foreground",
        fromAgent && "text-brand",
      )}
    >
      {fromAgent ? <Bot aria-hidden className="size-3" /> : null}
      <span className="truncate">{t(($) => $.row.assigned_by, { name })}</span>
    </span>
  );
}

const CHECKBOX_PRIORITY_RING: Record<TodoPriority, string> = {
  urgent: "border-destructive/70 bg-destructive/5 hover:border-destructive",
  high: "border-warning/80 bg-warning/5 hover:border-warning",
  medium: "border-brand/60 bg-brand/5 hover:border-brand",
  low: "border-input hover:border-foreground/40",
  none: "border-input hover:border-foreground/40",
};

export function TodoCheckbox({
  todo,
  checked,
  indeterminate = false,
  label,
  disabled,
  disabledReason,
  onToggle,
}: {
  todo: TodoItem;
  checked: boolean;
  indeterminate?: boolean;
  label?: string;
  disabled: boolean;
  disabledReason?: string;
  onToggle: () => void;
}) {
  const { t } = useT("todos");
  const ariaLabel = label ?? (checked ? t(($) => $.row.reopen) : t(($) => $.row.complete));
  const isMixed = !checked && indeterminate;
  const button = (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked ? true : isMixed ? "mixed" : false}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={(event) => {
        event.stopPropagation();
        onToggle();
      }}
      data-todo-id={todo.id}
      className={cn(
        "mt-0.5 flex size-[18px] shrink-0 items-center justify-center rounded-sm border transition-colors",
        checked
          ? "border-brand bg-brand text-brand-foreground"
          : isMixed
            ? "border-brand/70 bg-brand/15 text-brand"
            : (CHECKBOX_PRIORITY_RING[todo.priority] ?? CHECKBOX_PRIORITY_RING.none),
        disabled && "cursor-not-allowed opacity-50",
      )}
    >
      {checked ? <Check aria-hidden className="size-3" /> : isMixed ? <Minus aria-hidden className="size-3" /> : null}
    </button>
  );
  if (!disabled) return button;
  const reason = disabledReason ?? t(($) => $.row.cannot_complete);
  return (
    <Tooltip>
      <TooltipTrigger render={button} />
      <TooltipContent>{reason}</TooltipContent>
    </Tooltip>
  );
}

/**
 * Per-assignee sign-off checklist rendered inside both the collapsed-row
 * assignees popover and the expanded inline editor.
 */
export function TodoAssigneeProgressList({
  todo,
  currentUserId,
  isAdmin,
  memberName,
  onToggleAssignee,
  pending = false,
}: {
  todo: TodoItem;
  currentUserId: string | null;
  isAdmin: boolean;
  memberName: (userId: string) => string;
  onToggleAssignee: (assigneeUserId: string) => void;
  pending?: boolean;
}) {
  const { t } = useT("todos");
  const assignees = getTodoAssignees(todo);

  return (
    <ul className="flex flex-col gap-1">
      {assignees.map((assignee) => {
        const done = isAssigneeDone(todo, assignee.user_id);
        const allowed = canToggleAssignee(todo, assignee.user_id, currentUserId, isAdmin);
        const name = memberName(assignee.user_id);
        const isSelf = assignee.user_id === currentUserId;
        const toggleLabel = done
          ? t(($) => $.row.toggle_assignee_reopen, { name })
          : t(($) => $.row.toggle_assignee_done, { name });

        const checkbox = (
          <button
            type="button"
            role="checkbox"
            aria-checked={done}
            aria-label={toggleLabel}
            disabled={!allowed || pending}
            data-assignee-toggle={assignee.user_id}
            onClick={(event) => {
              event.stopPropagation();
              onToggleAssignee(assignee.user_id);
            }}
            className={cn(
              "flex size-4 shrink-0 items-center justify-center rounded-sm border transition-colors",
              done
                ? "border-brand bg-brand text-brand-foreground"
                : "border-input hover:border-foreground/40",
              (!allowed || pending) && "cursor-not-allowed opacity-50",
            )}
          >
            {done ? <Check aria-hidden className="size-2.5" /> : null}
          </button>
        );

        return (
          <li
            key={assignee.user_id}
            data-assignee-progress-row={assignee.user_id}
            className="flex items-center gap-2 rounded-md px-1 py-0.5 text-caption"
          >
            {!allowed ? (
              <Tooltip>
                <TooltipTrigger render={checkbox} />
                <TooltipContent>{t(($) => $.row.cannot_toggle_member, { name })}</TooltipContent>
              </Tooltip>
            ) : (
              checkbox
            )}
            <ActorAvatar
              actorType="member"
              actorId={assignee.user_id}
              name={name || undefined}
              size="xs"
              profileLink={false}
            />
            <span
              className={cn(
                "min-w-0 flex-1 truncate",
                done ? "text-muted-foreground line-through" : "text-foreground",
              )}
            >
              {name}
            </span>
            {isSelf ? (
              <span className="shrink-0 rounded-sm bg-muted px-1 text-micro text-muted-foreground">
                {t(($) => $.quick.mention_you)}
              </span>
            ) : null}
            <span
              className={cn(
                "shrink-0 text-micro",
                done ? "text-brand" : "text-muted-foreground",
              )}
            >
              {done ? t(($) => $.row.assignee_done) : t(($) => $.row.assignee_open)}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * Interactive multi-assignee avatar stack + progress count (`1/2`) shown on
 * collapsed rows. Clicking opens a popover to inspect and toggle per-member
 * sign-off completion without leaving the list.
 */
export function TodoAssigneesChip({
  todo,
  currentUserId,
  isAdmin,
  memberName,
  onToggleAssignee,
  pending = false,
  className,
}: {
  todo: TodoItem;
  currentUserId: string | null;
  isAdmin: boolean;
  memberName: (userId: string) => string;
  onToggleAssignee: (assigneeUserId: string) => void;
  pending?: boolean;
  className?: string;
}) {
  const { t } = useT("todos");
  const assignees = getTodoAssignees(todo);
  const { completed, total } = getTodoProgress(todo);
  const visible = assignees.slice(0, 3);
  const overflow = Math.max(0, total - visible.length);

  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            data-testid="todo-assignees-chip"
            aria-label={t(($) => $.row.signoff_progress, { completed, total })}
            onClick={(event) => event.stopPropagation()}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-md bg-muted/60 px-1.5 py-0.5 text-micro transition-colors hover:bg-muted",
              className,
            )}
          >
            <span className="flex items-center -space-x-1.5">
              {visible.map((assignee) => {
                const done = isAssigneeDone(todo, assignee.user_id);
                const name = memberName(assignee.user_id);
                return (
                  <span
                    key={assignee.user_id}
                    className={cn(
                      "inline-flex rounded-full ring-[1.5px]",
                      done ? "ring-brand" : "ring-card",
                    )}
                  >
                    <ActorAvatar
                      actorType="member"
                      actorId={assignee.user_id}
                      name={name || undefined}
                      size="xs"
                      profileLink={false}
                    />
                  </span>
                );
              })}
            </span>
            {overflow > 0 ? (
              <span className="tabular-nums text-muted-foreground">+{overflow}</span>
            ) : null}
            <span
              className={cn(
                "font-medium tabular-nums",
                completed === total
                  ? "text-brand"
                  : completed > 0
                    ? "text-foreground"
                    : "text-muted-foreground",
              )}
            >
              {completed}/{total}
            </span>
          </button>
        }
      />
      <PopoverContent
        align="start"
        className="w-64 p-2"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="mb-1.5 flex items-center justify-between px-1 text-micro font-medium text-muted-foreground">
          <span>{t(($) => $.row.signoff_progress, { completed, total })}</span>
        </div>
        <TodoAssigneeProgressList
          todo={todo}
          currentUserId={currentUserId}
          isAdmin={isAdmin}
          memberName={memberName}
          onToggleAssignee={onToggleAssignee}
          pending={pending}
        />
      </PopoverContent>
    </Popover>
  );
}
