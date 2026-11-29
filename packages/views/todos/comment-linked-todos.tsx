"use client";

import { toast } from "sonner";
import { useCreateTodo, useCompleteTodo, useReopenTodo } from "@multica/core/todos";
import { useCurrentWorkspace } from "@multica/core/paths";
import type { TodoItem } from "@multica/core/types";
import { Circle, CircleCheck } from "@multica/ui/icons";
import { cn } from "@multica/ui/lib/utils";
import { ActorAvatar } from "../common/actor-avatar";
import { useT } from "../i18n";
import { useTodoContext } from "./todo-shared";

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
  const { canComplete, memberName } = useTodoContext(wsId);
  const complete = useCompleteTodo();
  const reopen = useReopenTodo();
  const done = todo.status === "done";
  const cancelled = todo.status === "cancelled";
  const statusLabel = cancelled
    ? t(($) => $.comment.linked_cancelled)
    : done
      ? t(($) => $.comment.linked_done)
      : t(($) => $.comment.linked_open);
  const assigneeName = memberName(todo.assignee_user_id);
  const allowed = canComplete(todo);
  const toggle = () => {
    if (done) reopen.mutate(todo);
    else complete.mutate(todo);
  };
  return (
    <span
      data-todo-id={todo.id}
      data-todo-status={todo.status}
      className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-border px-1.5 py-0.5 text-micro text-muted-foreground"
    >
      <button
        type="button"
        role="checkbox"
        aria-checked={done}
        aria-label={done ? t(($) => $.comment.linked_reopen) : t(($) => $.comment.linked_complete)}
        disabled={!allowed || complete.isPending || reopen.isPending}
        onClick={toggle}
        className={cn("shrink-0 transition-colors", done ? "text-brand" : "hover:text-foreground")}
      >
        {done ? <CircleCheck aria-hidden className="size-3.5" /> : <Circle aria-hidden className="size-3.5" />}
      </button>
      <ActorAvatar actorType="member" actorId={todo.assignee_user_id} name={assigneeName || undefined} size="xs" />
      <span className="truncate text-foreground">{todo.title}</span>
      <span className={cn("shrink-0", done && "text-brand")}>{statusLabel}</span>
    </span>
  );
}
