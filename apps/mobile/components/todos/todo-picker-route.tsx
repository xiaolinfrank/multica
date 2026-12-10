import { useRef } from "react";
import { Alert } from "react-native";
import { router, useLocalSearchParams, useNavigation } from "expo-router";
import { useQuery } from "@tanstack/react-query";
import type { UpdateTodoRequest } from "@multica/core/types";
import { useUpdateTodo } from "@/data/mutations/todos";
import { todoDetailOptions } from "@/data/queries/todos";
import { useNewTodoDraftStore } from "@/data/stores/new-todo-draft-store";
import { useT } from "@/lib/i18n";
import type { TodoPickerField, TodoScheduleField } from "./todo-form-fields";
import { TodoPickerContent } from "./todo-picker-content";
import { isTodoUnavailable, TodoRecordState, useTodoViewer, useTodoWorkspaceId } from "./todo-record-state";

export function DraftTodoPickerRoute({ field }: { field: TodoPickerField }) {
  const { workspace } = useLocalSearchParams<{ workspace: string }>();
  const wsId = useTodoWorkspaceId(workspace);
  const { userId, directory, isGuest, role } = useTodoViewer(wsId);
  const draft = useNewTodoDraftStore();
  const assigneeUserIds = draft.assigneeUserIds.length || !userId
    ? draft.assigneeUserIds
    : [userId];

  if (!wsId || directory.isPending) return <TodoRecordState loading />;
  if (!role) return <TodoRecordState retry={directory.isError ? () => void directory.refetch() : undefined} />;
  if (isGuest) return <TodoRecordState />;

  return (
    <TodoPickerContent
      field={field}
      values={{ ...draft, assigneeUserIds }}
      wsId={wsId}
      members={directory.data}
      membersLoading={directory.isPending}
      retryMembers={() => void directory.refetch()}
      canMakePrivate={!!userId && assigneeUserIds.length === 1 && assigneeUserIds[0] === userId}
      onCommit={(patch) => {
        useNewTodoDraftStore.setState((current) => ({
          priority: patch.priority ?? current.priority,
          dueDate: patch.clear_due_date ? null : patch.due_date ?? current.dueDate,
          visibility: patch.visibility ?? current.visibility,
          assigneeUserIds: patch.assignee_user_ids ?? current.assigneeUserIds,
          projectId: patch.clear_project_id ? null : patch.project_id ?? current.projectId,
        }));
        router.back();
      }}
    />
  );
}

export function ExistingTodoPickerRoute({ field }: { field: TodoPickerField | TodoScheduleField }) {
  const { t } = useT("todos");
  const { workspace, id } = useLocalSearchParams<{ workspace: string; id: string }>();
  const navigation = useNavigation();
  const wsId = useTodoWorkspaceId(workspace);
  const query = useQuery(todoDetailOptions(wsId, id));
  const todo = query.data;
  const { userId, directory, isGuest, canEdit } = useTodoViewer(wsId, todo);
  const update = useUpdateTodo();
  const saving = useRef(false);

  if (isGuest || isTodoUnavailable(query.error)) return <TodoRecordState />;
  if (query.isPending) return <TodoRecordState loading />;
  if (!todo?.id) return <TodoRecordState retry={query.isError ? () => void query.refetch() : undefined} />;
  if (!canEdit) {
    return <TodoRecordState loading={directory.isPending} retry={directory.isError ? () => void directory.refetch() : undefined} />;
  }

  async function commit(body: UpdateTodoRequest) {
    if (!todo || saving.current) return;
    if (Object.keys(body).length === 0) {
      router.back();
      return;
    }
    saving.current = true;
    try {
      await update.mutateAsync({ id: todo.id, body: { ...body, expected_revision: todo.revision } });
      if (navigation.isFocused()) router.back();
    } catch (error) {
      Alert.alert(
        t("errors.update_failed", { defaultValue: "Couldn’t save changes" }),
        error instanceof Error ? error.message : t("common:states.error"),
      );
    } finally {
      saving.current = false;
    }
  }

  return (
    <TodoPickerContent
      field={field}
      values={{
        priority: todo.priority,
        dueDate: todo.due_date,
        visibility: todo.visibility,
        assigneeUserIds: todo.assignee_user_ids,
        projectId: todo.project_id,
      }}
      schedule={todo}
      wsId={wsId}
      members={directory.data}
      membersLoading={directory.isPending}
      retryMembers={() => void directory.refetch()}
      canMakePrivate={!!userId && todo.creator_type === "member" && todo.creator_id === userId
        && todo.assignee_user_ids.length === 1 && todo.assignee_user_ids[0] === userId}
      busy={update.isPending}
      onCommit={(body) => void commit(body)}
    />
  );
}
