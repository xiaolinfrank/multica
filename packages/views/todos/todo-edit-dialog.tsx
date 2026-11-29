"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { useUpdateTodo } from "@multica/core/todos";
import type { MemberWithUser, Project, TodoItem, TodoPriority, TodoVisibility, UpdateTodoRequest } from "@multica/core/types";
import { ArrowUpRight } from "@multica/ui/icons";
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
import { TodoMemberSelect, TodoPrioritySelect, TodoVisibilityToggle } from "./todo-shared";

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
  const update = useUpdateTodo();
  const [title, setTitle] = useState("");
  const [notes, setNotes] = useState("");
  const [assignee, setAssignee] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [priority, setPriority] = useState<TodoPriority>("none");
  const [visibility, setVisibility] = useState<TodoVisibility>("workspace");
  const [projectId, setProjectId] = useState(NO_PROJECT);
  const [unlinkIssue, setUnlinkIssue] = useState(false);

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
    setUnlinkIssue(false);
  }, [todo]);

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
    if (unlinkIssue) patch.clear_linked_issue_id = true;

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

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="text-caption font-medium text-muted-foreground">{t(($) => $.edit.visibility)}</span>
              <TodoVisibilityToggle
                visibility={canBePrivate ? visibility : "workspace"}
                onToggle={() => setVisibility((current) => (current === "private" ? "workspace" : "private"))}
                disabled={!canBePrivate}
              />
            </div>
            {todo.linked_issue_id && !unlinkIssue ? (
              <span className="inline-flex items-center gap-1 text-caption text-muted-foreground">
                {t(($) => $.edit.linked_issue)}
                <span className="inline-flex items-center gap-1 rounded-full bg-muted/60 px-1.5 py-0.5">
                  <ArrowUpRight aria-hidden className="size-3" />
                  {todo.linked_issue_identifier ?? todo.linked_issue_title ?? ""}
                </span>
                <Button variant="ghost" size="sm" onClick={() => setUnlinkIssue(true)}>
                  {t(($) => $.edit.unlink_issue)}
                </Button>
              </span>
            ) : null}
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
