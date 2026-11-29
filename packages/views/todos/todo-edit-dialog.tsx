"use client";

import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "@multica/core/api";
import { useWorkspaceId } from "@multica/core/hooks";
import { useUpdateTodo } from "@multica/core/todos";
import type { Issue, MemberWithUser, Project, TodoItem, TodoPriority, TodoVisibility, UpdateTodoRequest } from "@multica/core/types";
import { ArrowUpRight, CircleDot, Search, X } from "@multica/ui/icons";
import { Button } from "@multica/ui/components/ui/button";
import { Input } from "@multica/ui/components/ui/input";
import { Textarea } from "@multica/ui/components/ui/textarea";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@multica/ui/components/ui/dialog";
import { useT } from "../i18n";
import type { LinkedIssueRef } from "./todo-mention-popover";
import { TodoMemberSelect, TodoPrioritySelect, TodoVisibilityToggle } from "./todo-shared";

const EMPTY_ISSUES: Issue[] = [];

interface TodoEditDialogProps {
  todo: TodoItem | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  members: MemberWithUser[];
  projects: Project[];
  currentUserId: string | null;
}

const NO_PROJECT = "__none__";

/**
 * Edit a todo's own fields. Completion, deletion and promotion are separate
 * actions on the row; this dialog never changes status.
 */
export function TodoEditDialog({
  todo,
  open,
  onOpenChange,
  members,
  projects,
  currentUserId,
}: TodoEditDialogProps) {
  const { t } = useT("todos");
  const wsId = useWorkspaceId();
  const update = useUpdateTodo();
  const [title, setTitle] = useState("");
  const [notes, setNotes] = useState("");
  const [assignee, setAssignee] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [priority, setPriority] = useState<TodoPriority>("none");
  const [visibility, setVisibility] = useState<TodoVisibility>("workspace");
  const [projectId, setProjectId] = useState(NO_PROJECT);
  const [linkedIssue, setLinkedIssue] = useState<LinkedIssueRef | null>(null);
  const [issueQuery, setIssueQuery] = useState("");
  const [debouncedIssueQuery, setDebouncedIssueQuery] = useState("");
  const [issueSearchOpen, setIssueSearchOpen] = useState(false);

  // Seed from the row whenever the dialog opens on a different todo. Editing
  // state must not leak between rows.
  useEffect(() => {
    if (!todo) return;
    setTitle(todo.title);
    setNotes(todo.notes);
    setAssignee(todo.assignee_user_id);
    setDueDate(todo.due_date ?? "");
    setPriority(todo.priority);
    setVisibility(todo.visibility);
    setProjectId(todo.project_id ?? NO_PROJECT);
    setLinkedIssue(
      todo.linked_issue_id
        ? {
          id: todo.linked_issue_id,
          identifier: todo.linked_issue_identifier ?? "",
          title: todo.linked_issue_title ?? "",
        }
        : null,
    );
    setIssueQuery("");
    setDebouncedIssueQuery("");
    setIssueSearchOpen(false);
  }, [todo]);

  useEffect(() => {
    if (!issueSearchOpen) return;
    if (issueQuery === "") {
      setDebouncedIssueQuery("");
      return;
    }
    const timer = setTimeout(() => setDebouncedIssueQuery(issueQuery), 150);
    return () => clearTimeout(timer);
  }, [issueQuery, issueSearchOpen]);

  const { data: issueResults = EMPTY_ISSUES } = useQuery({
    queryKey: ["todos", "edit-link-issues", wsId, debouncedIssueQuery],
    queryFn: async ({ signal }) => {
      const q = debouncedIssueQuery.trim();
      if (!q) {
        const res = await api.listIssues({ limit: 6 });
        return res.issues;
      }
      const res = await api.searchIssues({ q, limit: 6, include_closed: true, signal });
      return res.issues;
    },
    enabled: open && issueSearchOpen && !!wsId,
    staleTime: 15_000,
  });

  if (!todo) return null;

  // Backend enforces that only a self-created, self-assigned human todo may be private.
  const canBePrivate =
    !!currentUserId &&
    todo.creator_type === "member" &&
    todo.creator_id === currentUserId &&
    assignee === currentUserId;

  const submit = () => {
    const trimmed = title.trim();
    if (!trimmed) return;
    const patch: UpdateTodoRequest = {
      title: trimmed,
      notes,
      priority,
      assignee_user_id: assignee,
      visibility: canBePrivate ? visibility : "workspace",
      expected_revision: todo.revision,
    };
    if (dueDate) patch.due_date = dueDate;
    else patch.clear_due_date = true;
    if (projectId === NO_PROJECT) patch.clear_project_id = true;
    else patch.project_id = projectId;
    if (linkedIssue && linkedIssue.id !== todo.linked_issue_id) {
      patch.linked_issue_id = linkedIssue.id;
    } else if (!linkedIssue && todo.linked_issue_id) {
      patch.clear_linked_issue_id = true;
    }

    void update.mutateAsync({ id: todo.id, ...patch }).then(
      () => {
        toast.success(t(($) => $.edit.saved));
        onOpenChange(false);
      },
      (error) => {
        toast.error(error instanceof Error && error.message ? error.message : t(($) => $.edit.failed));
      },
    );
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t(($) => $.edit.title)}</DialogTitle>
        </DialogHeader>

        <div className="flex flex-col gap-3">
          <label className="flex flex-col gap-1">
            <span className="text-caption font-medium text-muted-foreground">{t(($) => $.edit.title_label)}</span>
            <Input value={title} onChange={(event) => setTitle(event.target.value)} autoFocus />
          </label>

          <label className="flex flex-col gap-1">
            <span className="text-caption font-medium text-muted-foreground">{t(($) => $.edit.notes_label)}</span>
            <Textarea
              value={notes}
              onChange={(event) => setNotes(event.target.value)}
              placeholder={t(($) => $.edit.notes_placeholder)}
              rows={3}
            />
          </label>

          <div className="grid grid-cols-2 gap-3">
            <label className="flex flex-col gap-1">
              <span className="text-caption font-medium text-muted-foreground">{t(($) => $.edit.assignee)}</span>
              <TodoMemberSelect
                value={assignee}
                onChange={(next) => {
                  setAssignee(next);
                  if (next !== currentUserId) setVisibility("workspace");
                }}
                members={members}
                ariaLabel={t(($) => $.edit.assignee)}
                includeUnassigned={false}
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-caption font-medium text-muted-foreground">{t(($) => $.edit.due)}</span>
              <Input type="date" value={dueDate} onChange={(event) => setDueDate(event.target.value)} />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-caption font-medium text-muted-foreground">{t(($) => $.edit.priority)}</span>
              <TodoPrioritySelect
                value={priority}
                onChange={setPriority}
                ariaLabel={t(($) => $.edit.priority)}
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-caption font-medium text-muted-foreground">{t(($) => $.edit.project)}</span>
              <select
                aria-label={t(($) => $.edit.project)}
                value={projectId}
                onChange={(event) => setProjectId(event.target.value)}
                className="h-8 min-w-0 rounded-input border border-input bg-transparent px-2 text-body outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
              >
                <option value={NO_PROJECT}>{t(($) => $.edit.no_project)}</option>
                {projects.map((project) => (
                  <option key={project.id} value={project.id}>{project.title}</option>
                ))}
              </select>
            </label>
          </div>

          <div className="flex flex-col gap-2">
            <div className="flex items-center gap-2">
              <span className="text-caption font-medium text-muted-foreground">{t(($) => $.edit.visibility)}</span>
              <TodoVisibilityToggle
                visibility={canBePrivate ? visibility : "workspace"}
                onToggle={() => setVisibility((current) => (current === "private" ? "workspace" : "private"))}
                disabled={!canBePrivate}
              />
            </div>

            <div className="flex flex-col gap-1">
              <span className="text-caption font-medium text-muted-foreground">{t(($) => $.edit.linked_issue)}</span>
              {linkedIssue ? (
                <div className="flex items-center gap-2">
                  <span className="inline-flex min-w-0 items-center gap-1 rounded-md border border-brand/30 bg-brand/10 px-2 py-1 text-caption text-brand">
                    <ArrowUpRight aria-hidden className="size-3 shrink-0" />
                    {linkedIssue.identifier ? <span className="shrink-0 font-mono">{linkedIssue.identifier}</span> : null}
                    <span className="truncate">{linkedIssue.title}</span>
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setLinkedIssue(null);
                      setIssueQuery("");
                    }}
                  >
                    <X aria-hidden className="size-3.5" />
                    {t(($) => $.edit.unlink_issue)}
                  </Button>
                </div>
              ) : (
                <div className="relative">
                  <Search aria-hidden className="pointer-events-none absolute left-2 top-2.5 size-3.5 text-muted-foreground" />
                  <Input
                    value={issueQuery}
                    onFocus={() => setIssueSearchOpen(true)}
                    onBlur={() => setTimeout(() => setIssueSearchOpen(false), 120)}
                    onChange={(event) => {
                      setIssueQuery(event.target.value);
                      setIssueSearchOpen(true);
                    }}
                    placeholder={t(($) => $.edit.link_issue_placeholder)}
                    aria-label={t(($) => $.edit.link_issue)}
                    className="h-8 pl-7"
                  />
                  {issueSearchOpen && issueResults.length > 0 ? (
                    <div
                      role="listbox"
                      aria-label={t(($) => $.edit.link_issue)}
                      className="absolute left-0 right-0 top-full z-50 mt-1 max-h-48 overflow-y-auto rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-md"
                    >
                      {issueResults.map((issue) => (
                        <button
                          key={issue.id}
                          type="button"
                          role="option"
                          aria-selected={false}
                          onMouseDown={(event) => {
                            event.preventDefault();
                            setLinkedIssue({ id: issue.id, identifier: issue.identifier, title: issue.title });
                            setIssueQuery("");
                            setIssueSearchOpen(false);
                          }}
                          className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-body hover:bg-accent"
                        >
                          <CircleDot aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                          <span className="shrink-0 font-mono text-caption text-muted-foreground">{issue.identifier}</span>
                          <span className="min-w-0 flex-1 truncate">{issue.title}</span>
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
              )}
            </div>
          </div>
        </div>

        <DialogFooter>
          <DialogClose render={<Button variant="outline" />}>{t(($) => $.edit.cancel)}</DialogClose>
          <Button onClick={submit} disabled={!title.trim() || update.isPending}>
            {t(($) => $.edit.save)}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
