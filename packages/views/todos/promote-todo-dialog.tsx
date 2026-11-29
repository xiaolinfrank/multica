"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { issueRouteRef, useWorkspacePaths } from "@multica/core/paths";
import { usePromoteTodo } from "@multica/core/todos";
import type { Agent, MemberWithUser, Project, TodoItem, TodoPriority } from "@multica/core/types";
import { Button } from "@multica/ui/components/ui/button";
import { Checkbox } from "@multica/ui/components/ui/checkbox";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@multica/ui/components/ui/dialog";
import { useNavigation } from "../navigation";
import { useT } from "../i18n";
import { TodoPrioritySelect } from "./todo-shared";

interface PromoteTodoDialogProps {
  todo: TodoItem | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projects: Project[];
  members: MemberWithUser[];
  agents: Agent[];
  currentUserId: string | null;
}

const NO_PROJECT = "__none__";
const SELF = "__self__";

/**
 * Turn a todo into a real issue. The dialog waits for the server, then links
 * straight to the issue it created: the id and the identifier come from the
 * response, never from a prediction.
 */
export function PromoteTodoDialog({
  todo,
  open,
  onOpenChange,
  projects,
  members,
  agents,
  currentUserId,
}: PromoteTodoDialogProps) {
  const { t } = useT("todos");
  const p = useWorkspacePaths();
  const { push } = useNavigation();
  const promote = usePromoteTodo();
  const [projectId, setProjectId] = useState(NO_PROJECT);
  const [assignee, setAssignee] = useState(SELF);
  const [priority, setPriority] = useState<TodoPriority>("none");
  const [markDone, setMarkDone] = useState(true);

  useEffect(() => {
    if (!todo) return;
    setProjectId(todo.project_id ?? NO_PROJECT);
    if (todo.assignee_user_id && todo.assignee_user_id !== currentUserId && members.some((m) => m.user_id === todo.assignee_user_id && m.role !== "guest")) {
      setAssignee(`member:${todo.assignee_user_id}`);
    } else {
      setAssignee(SELF);
    }
    setPriority(todo.priority);
    setMarkDone(true);
  }, [currentUserId, members, todo]);

  if (!todo) return null;

  const submit = () => {
    const [assigneeType, assigneeId] = assignee === SELF
      ? ["member" as const, currentUserId ?? undefined]
      : (assignee.split(":", 2) as [string, string]);
    void promote.mutateAsync({
      id: todo.id,
      data: {
        ...(projectId === NO_PROJECT ? {} : { project_id: projectId }),
        ...(assigneeId ? { assignee_type: assigneeType, assignee_id: assigneeId } : {}),
        priority,
        mark_done: markDone,
      },
    }).then(
      ({ issue }) => {
        onOpenChange(false);
        const path = p.issueDetail(issueRouteRef(issue));
        toast.success(t(($) => $.promote.created, { identifier: issue.identifier }), {
          action: { label: t(($) => $.promote.open), onClick: () => push(path) },
        });
      },
      (error) => {
        toast.error(error instanceof Error && error.message ? error.message : t(($) => $.promote.failed));
      },
    );
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t(($) => $.promote.title)}</DialogTitle>
        </DialogHeader>

        <div className="flex flex-col gap-3">
          <label className="flex flex-col gap-1">
            <span className="text-caption font-medium text-muted-foreground">{t(($) => $.promote.project)}</span>
            <select
              aria-label={t(($) => $.promote.project)}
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

          <label className="flex flex-col gap-1">
            <span className="text-caption font-medium text-muted-foreground">{t(($) => $.promote.assignee)}</span>
            <select
              aria-label={t(($) => $.promote.assignee)}
              value={assignee}
              onChange={(event) => setAssignee(event.target.value)}
              className="h-8 min-w-0 rounded-input border border-input bg-transparent px-2 text-body outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
            >
              <option value={SELF}>{members.find((member) => member.user_id === currentUserId)?.name ?? ""}</option>
              {members
                .filter((member) => member.user_id !== currentUserId && member.role !== "guest")
                .map((member) => (
                  <option key={member.user_id} value={`member:${member.user_id}`}>{member.name}</option>
                ))}
              {agents.map((agent) => (
                <option key={agent.id} value={`agent:${agent.id}`}>{agent.name}</option>
              ))}
            </select>
          </label>

          <label className="flex flex-col gap-1">
            <span className="text-caption font-medium text-muted-foreground">{t(($) => $.promote.priority)}</span>
            <TodoPrioritySelect
              value={priority}
              onChange={setPriority}
              ariaLabel={t(($) => $.promote.priority)}
            />
          </label>

          <label className="flex items-center gap-2 text-body text-foreground">
            <Checkbox checked={markDone} onCheckedChange={(checked) => setMarkDone(checked === true)} />
            <span>{t(($) => $.promote.mark_done)}</span>
          </label>
        </div>

        <DialogFooter>
          <DialogClose render={<Button variant="outline" />}>{t(($) => $.promote.cancel)}</DialogClose>
          <Button onClick={submit} disabled={promote.isPending}>
            {t(($) => $.promote.submit)}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
