import { useEffect, useRef } from "react";
import { ActivityIndicator, Alert, KeyboardAvoidingView, Platform, ScrollView, View } from "react-native";
import { Stack, router, useLocalSearchParams, useNavigation } from "expo-router";
import { useQuery } from "@tanstack/react-query";
import { TodoAttributeChips, TodoTextFields } from "@/components/todos/todo-form-fields";
import { TodoRecordState, useTodoViewer, useTodoWorkspaceId } from "@/components/todos/todo-record-state";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { useCreateTodo } from "@/data/mutations/todos";
import { issueDetailOptions } from "@/data/queries/issues";
import { projectListOptions } from "@/data/queries/projects";
import { useNewTodoDraftStore } from "@/data/stores/new-todo-draft-store";
import { useT } from "@/lib/i18n";

export default function NewTodoRoute() {
  const { t } = useT("todos");
  const { workspace, issueId } = useLocalSearchParams<{ workspace: string; issueId?: string }>();
  const navigation = useNavigation();
  const wsId = useTodoWorkspaceId(workspace);
  const { userId, directory, isGuest, role } = useTodoViewer(wsId);
  const draft = useNewTodoDraftStore();
  const { data: projects } = useQuery(projectListOptions(isGuest ? null : wsId));
  const linkedIssueId = issueId || draft.linkedIssueId;
  const { data: issue } = useQuery(issueDetailOptions(isGuest ? null : wsId, linkedIssueId ?? ""));
  const create = useCreateTodo();
  const submitting = useRef(false);

  useEffect(() => {
    const { reset, setLinkedIssueId } = useNewTodoDraftStore.getState();
    reset();
    setLinkedIssueId(issueId || null);
    return () => useNewTodoDraftStore.getState().reset();
  }, [issueId]);

  const assigneeUserIds = draft.assigneeUserIds.length || !userId
    ? draft.assigneeUserIds
    : [userId];
  const assignee = directory.data?.find((member) => member.user_id === assigneeUserIds[0]);
  const project = projects?.find((item) => item.id === (draft.projectId ?? issue?.project_id));
  const canSubmit = !!wsId && !!userId && !isGuest && !!draft.title.trim() && !create.isPending;

  async function submit() {
    if (!canSubmit || submitting.current) return;
    submitting.current = true;
    try {
      await create.mutateAsync({
        title: draft.title.trim(),
        notes: draft.notes || undefined,
        priority: draft.priority,
        due_date: draft.dueDate ?? undefined,
        visibility: draft.visibility,
        assignee_user_ids: draft.assigneeUserIds.length ? draft.assigneeUserIds : undefined,
        project_id: draft.projectId ?? undefined,
        linked_issue_id: linkedIssueId || undefined,
        source_type: linkedIssueId ? "issue_action" : "manual",
      });
      if (navigation.isFocused()) router.back();
    } catch (error) {
      Alert.alert(
        t("errors.create_failed", { defaultValue: "Couldn’t create todo" }),
        error instanceof Error ? error.message : t("common:states.error"),
      );
    } finally {
      submitting.current = false;
    }
  }

  if (!wsId || directory.isPending) return <TodoRecordState loading />;
  if (!role) return <TodoRecordState retry={directory.isError ? () => void directory.refetch() : undefined} />;
  if (isGuest) return <TodoRecordState />;

  return (
    <>
      <Stack.Screen options={{ headerRight: () => (
        <Button variant="ghost" size="sm" disabled={!canSubmit} onPress={() => void submit()} accessibilityState={{ busy: create.isPending, disabled: !canSubmit }}>
          {create.isPending ? <ActivityIndicator accessibilityLabel={t("common:states.saving")} /> : <Text>{t("common:actions.create")}</Text>}
        </Button>
      ) }} />
      <KeyboardAvoidingView className="flex-1 bg-background" behavior={Platform.OS === "ios" ? "padding" : undefined}>
        <ScrollView className="flex-1" contentContainerClassName="gap-4 px-4 pb-8 pt-4" keyboardShouldPersistTaps="handled">
          <TodoTextFields
            title={draft.title}
            notes={draft.notes}
            onTitle={draft.setTitle}
            onNotes={draft.setNotes}
            editable={!create.isPending}
            autoFocus
          />
          <TodoAttributeChips
            values={{ ...draft, assigneeUserIds }}
            assigneeName={assignee?.name}
            projectName={project?.title}
            onOpen={create.isPending ? undefined : (field) => router.push({
              pathname: `/[workspace]/new-todo-picker/${field}`,
              params: { workspace },
            })}
          />
          {linkedIssueId ? (
            <View className="gap-0.5">
              <Text className="text-sm font-medium text-muted-foreground">
                {t("detail.linked_issue", { defaultValue: "Linked issue" })}
              </Text>
              <Text className="text-sm text-foreground">
                {issue?.title ? `${issue.identifier} · ${issue.title}` : issue?.identifier ?? linkedIssueId}
              </Text>
            </View>
          ) : null}
        </ScrollView>
      </KeyboardAvoidingView>
    </>
  );
}
