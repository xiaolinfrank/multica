"use client";

import { useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { useWorkspacePaths } from "@multica/core/paths";
import { issueTodosOptions, useCompleteTodo, useCreateTodo, useReopenTodo } from "@multica/core/todos";
import type { TodoItem } from "@multica/core/types";
import { ListChecks, Plus } from "@multica/ui/icons";
import { Button } from "@multica/ui/components/ui/button";
import { Input } from "@multica/ui/components/ui/input";
import { cn } from "@multica/ui/lib/utils";
import { AppLink } from "../navigation";
import { useT } from "../i18n";
import {
  TodoCheckbox,
  TodoDueChip,
  TodoMemberChip,
  todayDateOnly,
  useTodoContext,
} from "./todo-shared";

const EMPTY_TODOS: TodoItem[] = [];

/**
 * The issue detail's todo block: what this issue is still waiting on from
 * people, plus a one-line way to add another. It reads the single per-issue
 * query the timeline also uses, so a comment's chip and this list cannot
 * disagree.
 */
export function IssueTodosSection({
  wsId,
  issueId,
  projectId,
  className,
}: {
  wsId: string;
  issueId: string;
  projectId?: string | null;
  className?: string;
}) {
  const { t } = useT("todos");
  const p = useWorkspacePaths();
  const { data: todos = EMPTY_TODOS } = useQuery(issueTodosOptions(wsId, issueId));
  const { assignableMembers, userId, memberName, canComplete } = useTodoContext(wsId);
  const create = useCreateTodo();
  const complete = useCompleteTodo();
  const reopen = useReopenTodo();
  const [title, setTitle] = useState("");
  const [assignee, setAssignee] = useState("");
  const [dueDate, setDueDate] = useState("");
  const titleRef = useRef<HTMLInputElement>(null);
  const today = todayDateOnly();

  const openCount = todos.filter((todo) => todo.status === "open").length;

  const submit = () => {
    const trimmed = title.trim();
    if (!trimmed) {
      titleRef.current?.focus();
      return;
    }
    create.mutate(
      {
        title: trimmed,
        assignee_user_id: assignee || userId || undefined,
        linked_issue_id: issueId,
        source_type: "issue_action",
        ...(dueDate ? { due_date: dueDate } : {}),
        ...(projectId ? { project_id: projectId } : {}),
      },
      {
        onSuccess: () => {
          setTitle("");
          setDueDate("");
        },
        onError: (error) => {
          toast.error(error instanceof Error && error.message ? error.message : t(($) => $.issue.add_failed));
        },
      },
    );
  };

  return (
    <section
      data-testid="issue-todos"
      aria-label={t(($) => $.issue.title)}
      className={cn("mt-4 rounded-xl border border-border", className)}
    >
      <header className="flex flex-wrap items-center gap-2 px-3 py-2">
        <ListChecks aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <h2 className="text-caption font-medium text-foreground">{t(($) => $.issue.title)}</h2>
        {todos.length > 0 ? (
          <span className="text-caption text-muted-foreground">
            {t(($) => $.issue.count, { open: openCount, total: todos.length })}
          </span>
        ) : null}
        <AppLink
          href={p.todos()}
          className="ml-auto text-caption text-muted-foreground hover:text-foreground"
        >
          {t(($) => $.issue.view_all)}
        </AppLink>
      </header>

      {todos.length > 0 ? (
        <ul className="flex flex-col gap-1 border-t border-border/60 px-3 py-2">
          {todos.map((todo) => {
            const done = todo.status === "done";
            return (
              <li key={todo.id} className="flex items-start gap-2">
                <TodoCheckbox
                  todo={todo}
                  checked={done}
                  disabled={!canComplete(todo) || complete.isPending || reopen.isPending}
                  onToggle={() => (done ? reopen.mutate(todo) : complete.mutate(todo))}
                />
                <div className="min-w-0 flex-1">
                  <span className={cn("text-body text-foreground", done && "text-muted-foreground line-through")}>
                    {todo.title}
                  </span>
                  <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
                    <TodoMemberChip userId={todo.assignee_user_id} name={memberName(todo.assignee_user_id)} />
                    <TodoDueChip todo={todo} today={today} />
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}

      <div className="flex flex-wrap items-center gap-1.5 border-t border-border/60 px-3 py-2">
        <Input
          ref={titleRef}
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              submit();
            }
          }}
          placeholder={t(($) => $.issue.placeholder)}
          aria-label={t(($) => $.issue.placeholder)}
          className="h-8 min-w-40 flex-1"
        />
        <select
          aria-label={t(($) => $.quick.assignee)}
          value={assignee}
          onChange={(event) => setAssignee(event.target.value)}
          className="h-8 min-w-0 rounded-input border border-input bg-transparent px-2 text-body outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
        >
          <option value="">{memberName(userId ?? "") || t(($) => $.filters.anyone)}</option>
          {assignableMembers.map((member) => (
            <option key={member.user_id} value={member.user_id}>{member.name}</option>
          ))}
        </select>
        <Input
          type="date"
          value={dueDate}
          onChange={(event) => setDueDate(event.target.value)}
          aria-label={t(($) => $.quick.due)}
          className="h-8 w-auto"
        />
        <Button size="sm" variant="default" onClick={submit} disabled={create.isPending}>
          <Plus aria-hidden className="size-3.5" />
          {t(($) => $.issue.add)}
        </Button>
      </div>
    </section>
  );
}
