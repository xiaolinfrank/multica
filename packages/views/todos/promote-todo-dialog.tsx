"use client";

import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { issueRouteRef, useWorkspacePaths } from "@multica/core/paths";
import { usePromoteTodo } from "@multica/core/todos";
import type { Agent, MemberWithUser, Project, TodoItem, TodoPriority } from "@multica/core/types";
import { Bot, User } from "@multica/ui/icons";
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
import { cn } from "@multica/ui/lib/utils";
import { ActorAvatar } from "../common/actor-avatar";
import { matchesPinyin } from "../editor/extensions/pinyin-match";
import { PickerItem, PropertyPicker } from "../issues/components/pickers/property-picker";
import { useNavigation } from "../navigation";
import { useT } from "../i18n";
import { TODO_PILL_CLASS, TodoPriorityPicker, TodoProjectPicker } from "./todo-pickers";
import { getTodoAssigneeIds } from "./todo-shared";

interface PromoteTodoDialogProps {
  todo: TodoItem | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projects: Project[];
  members: MemberWithUser[];
  agents: Agent[];
  currentUserId: string | null;
}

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
  const [projectId, setProjectId] = useState<string | null>(null);
  const [assignee, setAssignee] = useState(SELF);
  const [assigneePickerOpen, setAssigneePickerOpen] = useState(false);
  const [assigneeQuery, setAssigneeQuery] = useState("");
  const [priority, setPriority] = useState<TodoPriority>("none");
  const [markDone, setMarkDone] = useState(true);

  useEffect(() => {
    if (!todo) return;
    setProjectId(todo.project_id ?? null);
    const firstValidAssignee = getTodoAssigneeIds(todo).find((id) =>
      members.some((m) => m.user_id === id && m.role !== "guest"),
    );
    if (firstValidAssignee && firstValidAssignee !== currentUserId) {
      setAssignee(`member:${firstValidAssignee}`);
    } else {
      setAssignee(SELF);
    }
    setPriority(todo.priority);
    setMarkDone(true);
    setAssigneeQuery("");
  }, [currentUserId, members, todo]);

  const humanOptions = useMemo(() => {
    const q = assigneeQuery.trim().toLowerCase();
    return members
      .filter((member) => {
        if (member.role === "guest") return false;
        if (!q) return true;
        return (
          member.name.toLowerCase().includes(q) ||
          member.email.toLowerCase().includes(q) ||
          matchesPinyin(member.name, q)
        );
      })
      .sort((a, b) => {
        if (a.user_id === currentUserId) return -1;
        if (b.user_id === currentUserId) return 1;
        return a.name.localeCompare(b.name);
      });
  }, [assigneeQuery, currentUserId, members]);

  const agentOptions = useMemo(() => {
    const q = assigneeQuery.trim().toLowerCase();
    return agents.filter((agent) => {
      if (!q) return true;
      return agent.name.toLowerCase().includes(q) || matchesPinyin(agent.name, q);
    });
  }, [agents, assigneeQuery]);

  if (!todo) return null;

  const resolvedAssignee = (() => {
    if (assignee === SELF) {
      const self = members.find((member) => member.user_id === currentUserId);
      return self ? { type: "member" as const, id: self.user_id, name: self.name } : null;
    }
    const [type, id] = assignee.split(":", 2);
    if (type === "agent") {
      const agent = agents.find((a) => a.id === id);
      return agent ? { type: "agent" as const, id: agent.id, name: agent.name } : null;
    }
    const member = members.find((m) => m.user_id === id);
    return member ? { type: "member" as const, id: member.user_id, name: member.name } : null;
  })();

  const submit = () => {
    const [assigneeType, assigneeId] = assignee === SELF
      ? ["member" as const, currentUserId ?? undefined]
      : (assignee.split(":", 2) as [string, string]);
    void promote.mutateAsync({
      id: todo.id,
      data: {
        ...(projectId ? { project_id: projectId } : {}),
        ...(todo.module_id && projectId === todo.project_id ? { module_id: todo.module_id } : {}),
        ...(todo.linked_work_item_id && projectId === todo.project_id ? { work_item_id: todo.linked_work_item_id } : {}),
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
          <div className="flex flex-col gap-1">
            <span className="text-caption font-medium text-muted-foreground">{t(($) => $.promote.project)}</span>
            <TodoProjectPicker
              projects={projects}
              value={projectId}
              onChange={setProjectId}
              ariaLabel={t(($) => $.promote.project)}
              className="h-8 max-w-none justify-start"
            />
          </div>

          <div className="flex flex-col gap-1">
            <span className="text-caption font-medium text-muted-foreground">{t(($) => $.promote.assignee)}</span>
            <PropertyPicker
              open={assigneePickerOpen}
              onOpenChange={(next) => {
                setAssigneePickerOpen(next);
                if (!next) setAssigneeQuery("");
              }}
              searchable
              searchPlaceholder={t(($) => $.filters.search_placeholder)}
              onSearchChange={setAssigneeQuery}
              width="w-64"
              triggerRender={
                <button
                  type="button"
                  aria-label={t(($) => $.promote.assignee)}
                  className={cn(TODO_PILL_CLASS, "h-8 max-w-none justify-start text-foreground")}
                />
              }
              trigger={
                resolvedAssignee ? (
                  <>
                    <ActorAvatar
                      actorType={resolvedAssignee.type}
                      actorId={resolvedAssignee.id}
                      name={resolvedAssignee.name}
                      size="xs"
                      profileLink={false}
                    />
                    <span className="truncate">{resolvedAssignee.name}</span>
                  </>
                ) : (
                  <>
                    <User aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                    <span className="truncate">{t(($) => $.promote.assignee)}</span>
                  </>
                )
              }
            >
              {humanOptions.map((member) => {
                const optionValue = member.user_id === currentUserId ? SELF : `member:${member.user_id}`;
                return (
                  <PickerItem
                    key={member.user_id}
                    selected={assignee === optionValue}
                    onClick={() => {
                      setAssignee(optionValue);
                      setAssigneePickerOpen(false);
                    }}
                  >
                    <ActorAvatar
                      actorType="member"
                      actorId={member.user_id}
                      name={member.name}
                      size="xs"
                      profileLink={false}
                    />
                    <span className="min-w-0 flex-1 truncate">{member.name}</span>
                  </PickerItem>
                );
              })}
              {agentOptions.map((agent) => {
                const optionValue = `agent:${agent.id}`;
                return (
                  <PickerItem
                    key={agent.id}
                    selected={assignee === optionValue}
                    onClick={() => {
                      setAssignee(optionValue);
                      setAssigneePickerOpen(false);
                    }}
                  >
                    <ActorAvatar
                      actorType="agent"
                      actorId={agent.id}
                      name={agent.name}
                      size="xs"
                      profileLink={false}
                    />
                    <span className="min-w-0 flex-1 truncate">{agent.name}</span>
                    <Bot aria-hidden className="size-3 shrink-0 text-muted-foreground" />
                  </PickerItem>
                );
              })}
            </PropertyPicker>
          </div>

          <div className="flex flex-col gap-1">
            <span className="text-caption font-medium text-muted-foreground">{t(($) => $.promote.priority)}</span>
            <TodoPriorityPicker
              value={priority}
              onChange={setPriority}
              ariaLabel={t(($) => $.promote.priority)}
              className="h-8 max-w-none justify-start"
            />
          </div>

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
