import { useQuery } from "@tanstack/react-query";
import { Image } from "expo-image";
import * as Haptics from "expo-haptics";
import { router } from "expo-router";
import { Alert, Pressable, View } from "react-native";
import type { Project, TodoItem } from "@multica/core/types";
import { isPastDateOnly } from "@multica/core/issues/date";
import { SwipeableRowAction } from "@/components/inbox/swipeable-inbox-row";
import { PriorityIcon } from "@/components/ui/priority-icon";
import { Text } from "@/components/ui/text";
import { useAuthStore } from "@/data/auth-store";
import { useCompleteTodo, useDeleteTodo, useReopenTodo } from "@/data/mutations/todos";
import { memberListOptions } from "@/data/queries/members";
import { findProject, projectListOptions } from "@/data/queries/projects";
import { useT } from "@/lib/i18n";
import { PRIORITY_LABEL } from "@/lib/issue-status";
import { memberRoleOf } from "@/lib/member-role";
import { THEME } from "@/lib/theme";
import { todoDisplayPriority, todoDisplayRecurrence, todoDueLabel, todoSubtaskProgress } from "@/lib/todo-list-display";
import { cn } from "@/lib/utils";

const EMPTY_PROJECTS: Project[] = [];

export function useTodoRowContext(wsId: string | null) {
  const viewerId = useAuthStore((s) => s.user?.id ?? null);
  const { data: members } = useQuery(memberListOptions(wsId));
  const { data: projects = EMPTY_PROJECTS } = useQuery(projectListOptions(wsId));
  const role = memberRoleOf(members, viewerId);
  return { viewerId, isAdmin: role === "admin" || role === "owner", projects };
}

export function TodoRow({
  todo,
  wsSlug,
  viewerId,
  isAdmin,
  projects,
  colorScheme,
  hideLinkedIssue = false,
}: {
  todo: TodoItem;
  wsSlug: string | null;
  viewerId: string | null;
  isAdmin: boolean;
  projects: Project[];
  colorScheme: keyof typeof THEME;
  hideLinkedIssue?: boolean;
}) {
  const { t, i18n } = useT("todos");
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const colors = THEME[colorScheme];
  const complete = useCompleteTodo();
  const reopen = useReopenTodo();
  const remove = useDeleteTodo();
  const pending = complete.isPending || reopen.isPending || remove.isPending;

  const assigneeIds = todo.assignee_user_ids;
  const viewerIsAssignee = !!viewerId && assigneeIds.includes(viewerId);
  const viewerAssignee = todo.assignees.find((assignee) => assignee.user_id === viewerId);
  const viewerDone = todo.status === "done" || Boolean(viewerAssignee?.completed_at);
  const total = assigneeIds.length;
  const multiAssignee = total > 1;
  const completed = todo.status === "done"
    ? total
    : todo.assignees.filter((assignee) => assignee.completed_at !== null).length;
  const mixed = todo.status === "open" && completed > 0 && completed < total;
  const canMutate = !!viewerId && (viewerIsAssignee || isAdmin || (
    todo.creator_type === "member" && todo.creator_id === viewerId
  ));

  const toggleLabel = multiAssignee
    ? viewerIsAssignee
      ? viewerDone
        ? t("row.reopen_mine", { defaultValue: "Reopen my part" })
        : t("row.complete_mine", { defaultValue: "Complete my part" })
      : viewerDone
        ? t("row.reopen_all", { defaultValue: "Reopen for everyone" })
        : t("row.complete_all", { defaultValue: "Complete for everyone" })
    : viewerDone
      ? t("row.reopen", { defaultValue: "Reopen todo" })
      : t("row.complete", { defaultValue: "Complete todo" });

  const toggle = () => {
    if (!canMutate || pending) return;
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    const options = viewerIsAssignee && viewerId ? { assignee_user_id: viewerId } : { all: true };
    const mutation = viewerDone ? reopen : complete;
    void mutation.mutateAsync({ id: todo.id, options }).catch(() => {
      Alert.alert(t("row.update_failed", { defaultValue: "Couldn’t update completion" }));
    });
  };

  const deleteLabel = t("delete.confirm", { defaultValue: "Delete" });
  const confirmDelete = () => {
    if (!canMutate || pending) return;
    Alert.alert(
      t("delete.title", { defaultValue: "Delete todo?" }),
      todo.title,
      [
        { text: t("common:actions.cancel"), style: "cancel" },
        {
          text: deleteLabel,
          style: "destructive",
          onPress: () => {
            void remove.mutateAsync(todo.id).catch(() => {
              Alert.alert(t("delete.failed", { defaultValue: "Couldn’t delete todo" }));
            });
          },
        },
      ],
    );
  };

  const dueLabel = todoDueLabel(todo, locale);
  const recurrence = todoDisplayRecurrence(todo.recurrence);
  const subtaskProgress = todoSubtaskProgress(todo.subtasks);
  const visibleTags = todo.tags.slice(0, 3);
  const remainingTags = todo.tags.length - visibleTags.length;
  const overdue = todo.status === "open" && isPastDateOnly(todo.due_date);
  const targetIssueId = hideLinkedIssue
    ? todo.promoted_issue_id && todo.promoted_issue_id !== todo.linked_issue_id
      ? todo.promoted_issue_id
      : null
    : todo.linked_issue_id || todo.promoted_issue_id;
  const targetIssueIdentifier = hideLinkedIssue
    ? todo.promoted_issue_id && todo.promoted_issue_id !== todo.linked_issue_id
      ? todo.promoted_issue_identifier || todo.promoted_issue_title
      : null
    : todo.linked_issue_id
      ? todo.linked_issue_identifier || todo.linked_issue_title
      : todo.promoted_issue_identifier || todo.promoted_issue_title;
  const targetIssueRouteRef = targetIssueId
    ? (todo.linked_issue_id === targetIssueId ? todo.linked_issue_identifier : todo.promoted_issue_identifier) || targetIssueId
    : null;
  const issueLabel = targetIssueIdentifier;
  const project = findProject(projects, todo.project_id);
  const nodeLabel = referenceLabel(todo.linked_cockpit_node_code, todo.linked_cockpit_node_name);
  const workItemLabel = referenceLabel(todo.linked_work_item_code, todo.linked_work_item_name);
  const matchesProject = todo.linked_cockpit_node_level === 1 && todo.project_id && !todo.module_id && !todo.linked_work_item_id;
  const matchesModule = todo.linked_cockpit_node_level === 2 && todo.module_id && !todo.linked_work_item_id;
  const independentNode = todo.linked_cockpit_node_id && !matchesProject && !matchesModule &&
    todo.linked_cockpit_node_id !== todo.linked_work_item_id;
  const scopeTitle = todo.module_title || project?.title;
  const scopeLabel = (independentNode && nodeLabel) || workItemLabel ||
    (scopeTitle && referenceLabel(todo.linked_cockpit_node_code, scopeTitle)) || nodeLabel;
  const priority = todoDisplayPriority(todo.priority);
  const metadataVisible = Boolean(
    dueLabel || recurrence !== "none" || subtaskProgress.total || visibleTags.length ||
    priority !== "none" || todo.visibility === "private" || multiAssignee || scopeLabel,
  );

  const row = (
    <View className="flex-row items-start bg-background pr-3">
      <Pressable
        accessibilityRole="checkbox"
        accessibilityLabel={toggleLabel}
        accessibilityState={{ checked: mixed ? "mixed" : viewerDone, disabled: !canMutate || pending, busy: pending }}
        disabled={!canMutate || pending}
        onPress={toggle}
        className="min-h-11 w-11 shrink-0 items-center justify-center"
      >
        <View className={cn(
          "size-5 items-center justify-center rounded-sm border border-muted-foreground",
          (viewerDone || mixed) && "border-primary bg-primary",
          (!canMutate || pending) && "opacity-60",
        )}>
          {viewerDone || mixed ? (
            <Image source={mixed ? "sf:minus" : "sf:checkmark"} tintColor={colors.primaryForeground} style={{ width: 12, height: 12 }} />
          ) : null}
        </View>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityActions={canMutate ? [{ name: "delete", label: deleteLabel }] : undefined}
        onAccessibilityAction={(event) => {
          if (event.nativeEvent.actionName === "delete") confirmDelete();
        }}
        onPress={() => {
          if (wsSlug) router.push(`/${wsSlug}/todo/${todo.id}`);
        }}
        className="min-h-11 min-w-0 flex-1 justify-center gap-1 py-2 active:bg-secondary"
      >
        <View className="flex-row items-start gap-2">
          {todo.code ? (
            <Text className="shrink-0 rounded-sm bg-secondary px-1.5 py-0.5 font-mono text-xs text-muted-foreground">{todo.code}</Text>
          ) : null}
          <Text className={cn("min-w-0 flex-1 text-sm font-medium", viewerDone && "text-muted-foreground line-through")} numberOfLines={2}>
            {todo.title}
          </Text>
        </View>
        {metadataVisible ? (
          <View className="flex-row flex-wrap items-center gap-x-2 gap-y-1">
            {dueLabel ? (
              <Text
                className={cn("text-xs text-muted-foreground", overdue && "text-destructive")}
                accessibilityLabel={overdue ? t("row.overdue", { defaultValue: "Overdue: {{date}}", date: dueLabel }) : undefined}
              >
                {dueLabel}
              </Text>
            ) : null}
            {priority !== "none" ? (
              <View
                accessible
                accessibilityLabel={t("row.priority", { defaultValue: "Priority: {{priority}}", priority: t(PRIORITY_LABEL[priority]) })}
              >
                <PriorityIcon priority={priority} size={13} />
              </View>
            ) : null}
            {todo.visibility === "private" ? (
              <Image accessible accessibilityLabel={t("visibility.private", { defaultValue: "Private" })} source="sf:lock.fill" tintColor={colors.mutedForeground} style={{ width: 12, height: 12 }} />
            ) : null}
            {multiAssignee ? (
              <Text
                className="text-xs text-muted-foreground tabular-nums"
                accessibilityLabel={t("row.signoff_progress", { defaultValue: "{{completed}} of {{total}} signed off", completed, total })}
              >
                {t("row.progress", { defaultValue: "{{completed}}/{{total}}", completed, total })}
              </Text>
            ) : null}
            {recurrence !== "none" ? <TodoReferenceChip label={t(`recurrence.${recurrence}`)} /> : null}
            {subtaskProgress.total > 0 ? (
              <TodoReferenceChip
                label={t("row.progress", subtaskProgress)}
                accessibilityLabel={t("row.subtask_progress", subtaskProgress)}
              />
            ) : null}
            {visibleTags.map((tag) => <TodoReferenceChip key={tag} label={`#${tag}`} />)}
            {remainingTags > 0 ? <TodoReferenceChip label={`+${remainingTags}`} /> : null}
            {scopeLabel ? <TodoReferenceChip label={scopeLabel} /> : null}
          </View>
        ) : null}
      </Pressable>
      {wsSlug && targetIssueRouteRef ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("row.open_issue", {
            defaultValue: "Open {{identifier}}",
            identifier: issueLabel ?? "",
          })}
          onPress={() => {
            const highlight = todo.linked_issue_id === targetIssueId ? (todo.source_comment_id ?? undefined) : undefined;
            router.push({
              pathname: "/[workspace]/issue/[id]",
              params: { workspace: wsSlug, id: targetIssueRouteRef, ...(highlight ? { highlight, h: String(Date.now()) } : {}) },
            });
          }}
          className="ml-2 mt-2 shrink-0 flex-row items-center gap-1 rounded-md border border-primary/25 bg-primary/10 px-2 py-1 active:opacity-75"
        >
          <Text className="max-w-28 text-xs font-medium text-primary" numberOfLines={1}>
            {t("row.open_issue", { defaultValue: "Open {{identifier}}", identifier: issueLabel ?? "" })}
          </Text>
          <Image source="sf:arrow.up.right" tintColor={colors.primary} style={{ width: 11, height: 11 }} />
        </Pressable>
      ) : null}
    </View>
  );

  if (!canMutate) return row;

  return (
    <SwipeableRowAction
      label={deleteLabel}
      icon={<Image source="sf:trash" tintColor={colors.destructiveForeground} style={{ width: 18, height: 18 }} />}
      onAction={confirmDelete}
    >
      {row}
    </SwipeableRowAction>
  );
}

function referenceLabel(code: string | null, name: string | null): string {
  const prefix = code?.trim() ?? "";
  const title = name?.trim() ?? "";
  if (prefix && title && !title.startsWith(`${prefix} `) && title !== prefix) return `${prefix} ${title}`;
  return title || prefix;
}

function TodoReferenceChip({ label, accessibilityLabel }: { label: string; accessibilityLabel?: string }) {
  return (
    <Text accessibilityLabel={accessibilityLabel} className="max-w-full rounded-sm bg-secondary px-1.5 py-0.5 text-xs text-muted-foreground" numberOfLines={1}>
      {label}
    </Text>
  );
}
