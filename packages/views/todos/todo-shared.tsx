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
import type { Agent, CockpitNode, MemberWithUser, Module, Project, TodoItem, TodoPriority } from "@multica/core/types";
import { Bot, Calendar, Check, Globe, Lock } from "@multica/ui/icons";
import { cn } from "@multica/ui/lib/utils";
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

/** Who may tick a todo off: its assignee, its human creator, or a workspace admin. */
export function canCompleteTodo(
  todo: Pick<TodoItem, "assignee_user_id" | "creator_type" | "creator_id">,
  userId: string | null | undefined,
  isAdmin: boolean,
): boolean {
  if (!userId) return false;
  return (
    todo.assignee_user_id === userId ||
    (todo.creator_type === "member" && todo.creator_id === userId) ||
    isAdmin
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
  const complete = useCompleteTodo();
  const reopen = useReopenTodo();

  const toggleTodo = (todo: TodoItem) => {
    if (todo.status === "done") {
      void reopen.mutateAsync(todo).catch((error) => {
        toast.error(error instanceof Error && error.message ? error.message : t(($) => $.edit.failed));
      });
      return;
    }
    void complete.mutateAsync(todo).then(
      (completed) => {
        toast.success(t(($) => $.row.done_toast, { title: todo.title }), {
          action: {
            label: t(($) => $.row.undo),
            onClick: () => {
              void reopen.mutateAsync(completed).catch((error) => {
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
  if (!todo.due_date) return null;
  const formatted = formatRelativeTodoDate(todo.due_date, today, locale, t, todo.status === "done");
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-micro",
        formatted.tone === "overdue"
          ? "bg-destructive/10 text-destructive"
          : formatted.tone === "today"
            ? "bg-brand/10 text-brand"
            : "bg-muted/60",
        dueToneClass(formatted.tone),
        className,
      )}
    >
      <Calendar aria-hidden className="size-3" />
      {formatted.label}
    </span>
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
  disabled,
  disabledReason,
  onToggle,
}: {
  todo: TodoItem;
  checked: boolean;
  disabled: boolean;
  disabledReason?: string;
  onToggle: () => void;
}) {
  const { t } = useT("todos");
  const label = checked ? t(($) => $.row.reopen) : t(($) => $.row.complete);
  const button = (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-label={label}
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
          : (CHECKBOX_PRIORITY_RING[todo.priority] ?? CHECKBOX_PRIORITY_RING.none),
        disabled && "cursor-not-allowed opacity-50",
      )}
    >
      {checked ? <Check aria-hidden className="size-3" /> : null}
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
