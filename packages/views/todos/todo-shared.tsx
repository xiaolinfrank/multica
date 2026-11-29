"use client";

import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { useAuthStore } from "@multica/core/auth";
import { useCurrentMember } from "@multica/core/permissions";
import { agentListOptions, memberListOptions } from "@multica/core/workspace/queries";
import type { Agent, MemberWithUser, TodoItem, TodoPriority } from "@multica/core/types";
import { Bot, Calendar, Check, Globe, Lock } from "@multica/ui/icons";
import { cn } from "@multica/ui/lib/utils";
import { Tooltip, TooltipContent, TooltipTrigger } from "@multica/ui/components/ui/tooltip";
import { PriorityIcon } from "../issues/components/priority-icon";
import { ActorAvatar } from "../common/actor-avatar";
import { useT } from "../i18n";

const EMPTY_MEMBERS: MemberWithUser[] = [];
const EMPTY_AGENTS: Agent[] = [];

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
 * Native select for a member. The bar is compact and lives inside a form row;
 * a native control keeps keyboard and mobile behavior for free, and the label
 * is always supplied by the caller (never a placeholder-only field).
 */
export function TodoMemberSelect({
  value,
  onChange,
  members,
  ariaLabel,
  disabled,
  className,
  includeUnassigned = true,
}: {
  value: string;
  onChange: (userId: string) => void;
  members: MemberWithUser[];
  ariaLabel: string;
  disabled?: boolean;
  className?: string;
  includeUnassigned?: boolean;
}) {
  const { t } = useT("todos");
  return (
    <select
      aria-label={ariaLabel}
      value={value}
      disabled={disabled}
      onChange={(event) => onChange(event.target.value)}
      className={cn(
        "h-8 min-w-0 rounded-input border border-input bg-transparent px-2 text-body outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-50",
        className,
      )}
    >
      {includeUnassigned && <option value="">{t(($) => $.filters.anyone)}</option>}
      {members.map((member) => (
        <option key={member.user_id} value={member.user_id}>{member.name}</option>
      ))}
    </select>
  );
}

export function TodoPrioritySelect({
  value,
  onChange,
  ariaLabel,
  className,
}: {
  value: TodoPriority;
  onChange: (priority: TodoPriority) => void;
  ariaLabel: string;
  className?: string;
}) {
  const { t } = useT("todos");
  return (
    <select
      aria-label={ariaLabel}
      value={value}
      onChange={(event) => onChange(event.target.value as TodoPriority)}
      className={cn(
        "h-8 min-w-0 rounded-input border border-input bg-transparent px-2 text-body outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50",
        className,
      )}
    >
      <option value="none">{t(($) => $.priority.none)}</option>
      <option value="low">{t(($) => $.priority.low)}</option>
      <option value="medium">{t(($) => $.priority.medium)}</option>
      <option value="high">{t(($) => $.priority.high)}</option>
      <option value="urgent">{t(($) => $.priority.urgent)}</option>
    </select>
  );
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
            onClick={onToggle}
            className={cn(
              "inline-flex h-8 items-center gap-1.5 rounded-input border border-input px-2 text-caption text-muted-foreground transition-colors hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50",
              isPrivate && "border-brand/40 text-brand",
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
    <span className="inline-flex items-center gap-1 rounded-full bg-muted/60 px-1.5 py-0.5 text-micro text-muted-foreground">
      <PriorityIcon priority={priority} className="size-3" />
      {label}
    </span>
  );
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
  if (!todo.due_date) return null;
  const overdue = isTodoOverdue(todo, today);
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full bg-muted/60 px-1.5 py-0.5 text-micro",
        overdue ? "text-destructive" : "text-muted-foreground",
        className,
      )}
    >
      <Calendar aria-hidden className="size-3" />
      {overdue ? t(($) => $.row.overdue) : t(($) => $.row.due_on, { date: todo.due_date })}
    </span>
  );
}

/** One human's avatar and name, with the "unknown" state the list can hit after a member leaves. */
export function TodoMemberChip({ userId, name }: { userId: string; name: string }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      <ActorAvatar actorType="member" actorId={userId} name={name || undefined} size="xs" />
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
        "inline-flex min-w-0 items-center gap-1 rounded-full bg-muted/60 px-1.5 py-0.5 text-micro text-muted-foreground",
        fromAgent && "text-brand",
      )}
    >
      {fromAgent ? <Bot aria-hidden className="size-3" /> : null}
      <span className="truncate">{t(($) => $.row.assigned_by, { name })}</span>
    </span>
  );
}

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
      onClick={onToggle}
      data-todo-id={todo.id}
      className={cn(
        "mt-0.5 flex size-[18px] shrink-0 items-center justify-center rounded-sm border transition-colors",
        checked ? "border-brand bg-brand text-brand-foreground" : "border-input hover:border-foreground/40",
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
