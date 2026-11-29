"use client";

import { useState } from "react";
import { toast } from "sonner";
import { issueRouteRef, useWorkspacePaths } from "@multica/core/paths";
import { useCompleteTodo, useDeleteTodo, useReopenTodo } from "@multica/core/todos";
import type { TodoItem } from "@multica/core/types";
import { ArrowUpRight, Lock, MoreHorizontal, Pencil, Trash2 } from "@multica/ui/icons";
import { Button } from "@multica/ui/components/ui/button";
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
import { AppLink } from "../navigation";
import { useT } from "../i18n";
import {
  TodoCheckbox,
  TodoCreatorChip,
  TodoDueChip,
  TodoMemberChip,
  TodoPriorityChip,
  todayDateOnly,
} from "./todo-shared";

interface TodoRowProps {
  todo: TodoItem;
  /** Resolved display names, keyed by user id and by agent id. */
  memberName: (userId: string) => string;
  agentName: (agentId: string) => string;
  canComplete: boolean;
  /** Hide the assignee chip when the list is already grouped by assignee. */
  showAssignee?: boolean;
  onEdit: (todo: TodoItem) => void;
  onPromote: (todo: TodoItem) => void;
  /** Rendered inside a compact surface (the issue section) with no card chrome. */
  compact?: boolean;
  className?: string;
}

/**
 * One todo. The checkbox is the whole point of the surface, so it is a single
 * click; everything else (edit, promote, delete) lives behind the row menu.
 */
export function TodoRow({
  todo,
  memberName,
  agentName,
  canComplete,
  showAssignee = true,
  onEdit,
  onPromote,
  compact = false,
  className,
}: TodoRowProps) {
  const { t } = useT("todos");
  const p = useWorkspacePaths();
  const complete = useCompleteTodo();
  const reopen = useReopenTodo();
  const remove = useDeleteTodo();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const done = todo.status === "done";
  const creatorIsAssignee = todo.creator_id === todo.assignee_user_id && todo.creator_type === "member";
  const fromAgent = todo.creator_type === "agent";
  const creatorName = fromAgent ? agentName(todo.creator_id) : memberName(todo.creator_id);
  const assigneeName = memberName(todo.assignee_user_id);

  const toggle = () => {
    const req = done ? reopen.mutateAsync(todo) : complete.mutateAsync(todo);
    void req.catch((error) => {
      toast.error(error instanceof Error && error.message ? error.message : t(($) => $.edit.failed));
    });
  };

  const linkedHref = todo.linked_issue_id
    ? `${p.issueDetail(issueRouteRef({
      id: todo.linked_issue_id,
      identifier: todo.linked_issue_identifier,
    }))}${todo.source_comment_id ? `#comment-${todo.source_comment_id}` : ""}`
    : null;
  const promotedHref = todo.promoted_issue_id
    ? p.issueDetail(issueRouteRef({ id: todo.promoted_issue_id, identifier: todo.promoted_issue_identifier }))
    : null;

  return (
    <li
      data-todo-row={todo.id}
      className={cn(
        "group flex items-start gap-2.5",
        compact ? "py-1.5" : "rounded-lg border border-border bg-card px-3 py-2.5 transition-colors hover:border-foreground/15",
        className,
      )}
    >
      <TodoCheckbox
        todo={todo}
        checked={done}
        disabled={!canComplete || complete.isPending || reopen.isPending}
        onToggle={toggle}
      />
      <div className="min-w-0 flex-1">
        <div className="flex items-start gap-2">
          <span
            className={cn(
              "min-w-0 flex-1 text-body text-foreground",
              done && "text-muted-foreground line-through",
            )}
          >
            {todo.title}
          </span>
          {canComplete ? (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className="-mt-0.5 shrink-0 opacity-0 transition-opacity focus-visible:opacity-100 group-hover:opacity-100"
                    aria-label={t(($) => $.row.edit)}
                  >
                    <MoreHorizontal aria-hidden className="size-4" />
                  </Button>
                }
              />
              <DropdownMenuContent align="end" className="w-auto min-w-44">
                <DropdownMenuItem onClick={() => onEdit(todo)}>
                  <Pencil aria-hidden className="size-3.5" />
                  {t(($) => $.row.edit)}
                </DropdownMenuItem>
                {!todo.promoted_issue_id ? (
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
          ) : null}
        </div>

        {todo.notes && !compact ? (
          <p className="mt-0.5 line-clamp-2 text-caption whitespace-pre-wrap text-muted-foreground">{todo.notes}</p>
        ) : null}

        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
          {showAssignee ? <TodoMemberChip userId={todo.assignee_user_id} name={assigneeName} /> : null}
          <TodoPriorityChip priority={todo.priority} />
          <TodoDueChip todo={todo} today={todayDateOnly()} />
          {todo.visibility === "private" ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-muted/60 px-1.5 py-0.5 text-micro text-muted-foreground">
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
              className="inline-flex items-center gap-1 rounded-md bg-brand/10 px-1.5 py-0.5 text-micro text-brand hover:bg-brand/15"
            >
              <ArrowUpRight aria-hidden className="size-3" />
              {t(($) => $.row.promoted_issue, { identifier: todo.promoted_issue_identifier ?? "" })}
            </AppLink>
          ) : null}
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
