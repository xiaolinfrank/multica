"use client";

import { useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { useWorkspacePaths } from "@multica/core/paths";
import { issueTodosOptions, useCreateTodo } from "@multica/core/todos";
import type { TodoItem } from "@multica/core/types";
import { ListChecks, Plus } from "@multica/ui/icons";
import { Button } from "@multica/ui/components/ui/button";
import { Input } from "@multica/ui/components/ui/input";
import { cn } from "@multica/ui/lib/utils";
import { AppLink } from "../navigation";
import { useT } from "../i18n";
import { PromoteTodoDialog } from "./promote-todo-dialog";
import { TodoAssigneePicker, TodoDatePicker } from "./todo-pickers";
import { TodoRow } from "./todo-row";
import { useTodoContext, useTodoReferenceData } from "./todo-shared";

const EMPTY_TODOS: TodoItem[] = [];

/**
 * The issue detail's todo block: what this issue is still waiting on from
 * people, with inline click-to-expand editing right on each row and sleek
 * popover pickers for quick capture. Reads the single per-issue query the
 * timeline also uses, so comment chips and this list never disagree.
 */
export function IssueTodosSection({
  wsId,
  issueId,
  className,
}: {
  wsId: string;
  issueId: string;
  /** Kept for callers; the backend inherits scope from the linked issue. */
  projectId?: string | null;
  className?: string;
}) {
  const { t } = useT("todos");
  const p = useWorkspacePaths();
  const { data: todos = EMPTY_TODOS } = useQuery(issueTodosOptions(wsId, issueId));
  const { projects, modules, cockpitNodes } = useTodoReferenceData(wsId);
  const { assignableMembers, agents, isAdmin, userId, memberName, agentName, canComplete } = useTodoContext(wsId);
  const create = useCreateTodo();
  const [title, setTitle] = useState("");
  const [assignees, setAssignees] = useState<string[]>([]);
  const [dueDate, setDueDate] = useState<string | null>(null);
  const [expandedTodoId, setExpandedTodoId] = useState<string | null>(null);
  const [promoteTodo, setPromoteTodo] = useState<TodoItem | null>(null);
  const titleRef = useRef<HTMLInputElement>(null);

  const openCount = todos.filter((todo) => todo.status === "open").length;
  const resolvedAssignees = assignees.length > 0 ? assignees : userId ? [userId] : [];

  const submit = () => {
    const trimmed = title.trim();
    if (!trimmed) {
      titleRef.current?.focus();
      return;
    }
    create.mutate(
      {
        title: trimmed,
        ...(resolvedAssignees.length > 0 ? { assignee_user_ids: resolvedAssignees } : {}),
        linked_issue_id: issueId,
        source_type: "issue_action",
        ...(dueDate ? { due_date: dueDate } : {}),
      },
      {
        onSuccess: () => {
          setTitle("");
          setAssignees([]);
          setDueDate(null);
          titleRef.current?.focus();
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
        <ul className="flex flex-col gap-0.5 border-t border-border/60 px-1.5 py-1.5">
          {todos.map((todo) => (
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
              showAssignee
              compact
              expanded={expandedTodoId === todo.id}
              onExpandChange={(open) => setExpandedTodoId(open ? todo.id : null)}
              onPromote={setPromoteTodo}
            />
          ))}
        </ul>
      ) : null}

      <div className="flex flex-wrap items-center gap-1.5 border-t border-border/60 bg-muted/20 px-3 py-2">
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
          className="h-7 min-w-40 flex-1 bg-background text-body"
        />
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
          value={dueDate}
          onChange={setDueDate}
          ariaLabel={t(($) => $.quick.due)}
        />
        <Button size="sm" variant="default" onClick={submit} disabled={create.isPending}>
          <Plus aria-hidden className="size-3.5" />
          {t(($) => $.issue.add)}
        </Button>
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
    </section>
  );
}
