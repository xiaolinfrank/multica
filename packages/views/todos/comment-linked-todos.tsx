"use client";

import { toast } from "sonner";
import { useCreateTodo } from "@multica/core/todos";
import { useCurrentWorkspace } from "@multica/core/paths";
import type { TodoItem } from "@multica/core/types";
import { Circle, CircleCheck, CircleDot } from "@multica/ui/icons";
import { Tooltip, TooltipContent, TooltipTrigger } from "@multica/ui/components/ui/tooltip";
import { cn } from "@multica/ui/lib/utils";
import { ActorAvatar } from "../common/actor-avatar";
import { useT } from "../i18n";
import {
  getTodoAssignees,
  getTodoProgress,
  isAssigneeDone,
  isTodoCheckedForViewer,
  isTodoIndeterminateForViewer,
  useTodoContext,
  useTodoToggleWithUndo,
} from "./todo-shared";

const MAX_TITLE = 140;

/**
 * A short, human title for a todo created from a comment: the first non-empty
 * line with mention links flattened to their labels, so the todo reads as
 * "确认 CRO 报价上限" instead of markdown. Falls back to the caller's label.
 */
export function todoTitleFromComment(content: string | null | undefined, fallback: string): string {
  const plain = (content ?? "")
    .replace(/\[@?([^\]]*)\]\(mention:\/\/[^)]*\)/g, "$1")
    .replace(/^[#>\s*-]+/g, "")
    .replace(/[*_`]/g, "")
    .trim();
  const firstLine = plain.split("\n").map((line) => line.trim()).find((line) => line.length > 0) ?? "";
  return firstLine.slice(0, MAX_TITLE) || fallback;
}

/**
 * The "turn this comment into a todo" action. The todo is linked to the issue
 * and the comment, so the new row shows up under both surfaces and the comment
 * carries its own status pill from then on.
 */
export function useCommentTodoAction(issueId: string, currentUserId: string | null | undefined) {
  const { t } = useT("todos");
  const create = useCreateTodo();
  return {
    pending: create.isPending,
    createFromComment: (commentId: string, content: string | null | undefined) => {
      if (!currentUserId) return;
      create.mutate(
        {
          title: todoTitleFromComment(content, t(($) => $.comment.menu_action)),
          assignee_user_id: currentUserId,
          linked_issue_id: issueId,
          source_comment_id: commentId,
          source_type: "issue_action",
        },
        {
          onSuccess: () => toast.success(t(($) => $.comment.created)),
          onError: (error) => {
            toast.error(error instanceof Error && error.message ? error.message : t(($) => $.comment.create_failed));
          },
        },
      );
    },
  };
}

/**
 * Todo pills under a comment. Every card filters the single per-issue query, so
 * this component never fetches: it renders whatever todos name this comment.
 */
export function CommentLinkedTodos({
  todos,
  className,
}: {
  todos: TodoItem[];
  className?: string;
}) {
  if (todos.length === 0) return null;
  return (
    <div data-testid="comment-linked-todos" className={cn("mt-1.5 flex flex-wrap items-center gap-1.5", className)}>
      {todos.map((todo) => (
        <CommentTodoPill key={todo.id} todo={todo} />
      ))}
    </div>
  );
}

function CommentTodoPill({ todo }: { todo: TodoItem }) {
  const { t } = useT("todos");
  const wsId = useCurrentWorkspace()?.id ?? "";
  const { userId, canComplete, memberName } = useTodoContext(wsId);
  const { toggleTodo, isPending } = useTodoToggleWithUndo();
  const done = todo.status === "done";
  const cancelled = todo.status === "cancelled";
  const assignees = getTodoAssignees(todo);
  const progress = getTodoProgress(todo);
  const viewerChecked = isTodoCheckedForViewer(todo, userId);
  const viewerIndeterminate = isTodoIndeterminateForViewer(todo, userId);
  const viewerIsAssignee = !!userId && assignees.some((assignee) => assignee.user_id === userId);
  const statusLabel = cancelled
    ? t(($) => $.comment.linked_cancelled)
    : done
      ? t(($) => $.comment.linked_done)
      : t(($) => $.comment.linked_open);
  const checkboxLabel = progress.isMulti
    ? viewerIsAssignee
      ? viewerChecked
        ? t(($) => $.row.reopen_mine)
        : t(($) => $.row.complete_mine)
      : done
        ? t(($) => $.row.reopen_all)
        : t(($) => $.row.complete_all)
    : viewerChecked
      ? t(($) => $.comment.linked_reopen)
      : t(($) => $.comment.linked_complete);
  const assigneeName = memberName(todo.assignee_user_id);
  const allowed = canComplete(todo);

  const visibleAssignees = assignees.slice(0, 3);
  const overflowCount = Math.max(0, assignees.length - visibleAssignees.length);

  return (
    <span
      data-todo-id={todo.id}
      data-todo-status={todo.status}
      className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-border px-1.5 py-0.5 text-micro text-muted-foreground"
    >
      <button
        type="button"
        role="checkbox"
        aria-checked={viewerChecked ? true : viewerIndeterminate ? "mixed" : false}
        aria-label={checkboxLabel}
        disabled={!allowed || isPending}
        onClick={() => toggleTodo(todo)}
        className={cn(
          "shrink-0 transition-colors",
          viewerChecked || viewerIndeterminate ? "text-brand" : "hover:text-foreground",
        )}
      >
        {viewerChecked ? (
          <CircleCheck aria-hidden className="size-3.5" />
        ) : viewerIndeterminate ? (
          <CircleDot aria-hidden className="size-3.5" />
        ) : (
          <Circle aria-hidden className="size-3.5" />
        )}
      </button>
      {progress.isMulti ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <span className="inline-flex shrink-0 items-center gap-1">
                <span className="flex items-center -space-x-1.5">
                  {visibleAssignees.map((assignee) => {
                    const assigneeDone = isAssigneeDone(todo, assignee.user_id);
                    const name = memberName(assignee.user_id);
                    return (
                      <span
                        key={assignee.user_id}
                        className={cn(
                          "inline-flex rounded-full ring-[1.5px]",
                          assigneeDone ? "ring-brand" : "ring-background",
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
                {overflowCount > 0 ? (
                  <span className="tabular-nums text-muted-foreground">+{overflowCount}</span>
                ) : null}
              </span>
            }
          />
          <TooltipContent>
            <div className="flex flex-col gap-0.5">
              <div className="font-medium">
                {t(($) => $.row.signoff_progress, {
                  completed: progress.completed,
                  total: progress.total,
                })}
              </div>
              {assignees.map((assignee) => {
                const assigneeDone = isAssigneeDone(todo, assignee.user_id);
                const name = memberName(assignee.user_id);
                return (
                  <div key={assignee.user_id} className="flex items-center justify-between gap-3">
                    <span>{name}</span>
                    <span className="opacity-80">
                      {assigneeDone ? t(($) => $.row.assignee_done) : t(($) => $.row.assignee_open)}
                    </span>
                  </div>
                );
              })}
            </div>
          </TooltipContent>
        </Tooltip>
      ) : (
        <ActorAvatar actorType="member" actorId={todo.assignee_user_id} name={assigneeName || undefined} size="xs" />
      )}
      <span className="truncate text-foreground">{todo.title}</span>
      {progress.isMulti && !cancelled ? (
        <span
          className={cn(
            "shrink-0 tabular-nums",
            done ? "text-brand" : progress.completed > 0 ? "text-foreground" : "text-muted-foreground",
          )}
        >
          {progress.completed}/{progress.total}
        </span>
      ) : (
        <span className={cn("shrink-0", done && "text-brand")}>{statusLabel}</span>
      )}
    </span>
  );
}
