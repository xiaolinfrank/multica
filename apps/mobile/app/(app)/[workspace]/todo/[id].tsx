import { useRef, useState } from "react";
import { ActivityIndicator, Alert, KeyboardAvoidingView, Linking, Platform, Pressable, ScrollView, View } from "react-native";
import { router, useLocalSearchParams, useNavigation } from "expo-router";
import { Image } from "expo-image";
import { useColorScheme } from "nativewind";
import { useQuery } from "@tanstack/react-query";
import type { TodoCompletionOptions, TodoItem, UpdateTodoRequest } from "@multica/core/types";
import { TodoCollectionFields, TodoScheduleFields } from "@/components/todos/todo-detail-fields";
import { TodoAttributeChips, TodoTextFields } from "@/components/todos/todo-form-fields";
import { isTodoUnavailable, TodoRecordState, useTodoViewer, useTodoWorkspaceId } from "@/components/todos/todo-record-state";
import { ActorAvatar } from "@/components/ui/actor-avatar";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { useAuthStore } from "@/data/auth-store";
import { useCompleteTodo, useDeleteTodo, usePromoteTodo, useReopenTodo, useUpdateTodo } from "@/data/mutations/todos";
import { projectListOptions } from "@/data/queries/projects";
import { todoDetailOptions } from "@/data/queries/todos";
import { useT } from "@/lib/i18n";
import { THEME } from "@/lib/theme";

function TodoLink({ label, value, onPress }: { label: string; value: string; onPress?: () => void }) {
  const { colorScheme } = useColorScheme();
  const theme = colorScheme === "dark" ? THEME.dark : THEME.light;
  const content = (
    <>
      <View className="flex-1 gap-0.5">
        <Text className="text-sm text-muted-foreground">{label}</Text>
        <Text className="text-base text-foreground">{value}</Text>
      </View>
      {onPress ? <Image source="sf:arrow.up.right" tintColor={theme.mutedForeground} style={{ width: 14, height: 14 }} /> : null}
    </>
  );
  return onPress ? (
    <Pressable accessibilityRole="link" onPress={onPress} className="min-h-12 flex-row items-center gap-2 rounded-md px-2 py-2 active:bg-secondary">
      {content}
    </Pressable>
  ) : <View className="flex-row items-center gap-2 px-2 py-2">{content}</View>;
}

function TodoDetail({ todo, workspace, wsId }: { todo: TodoItem; workspace: string; wsId: string | null }) {
  const { t } = useT("todos");
  const { colorScheme } = useColorScheme();
  const theme = colorScheme === "dark" ? THEME.dark : THEME.light;
  const navigation = useNavigation();
  const { userId, directory, canEdit, isAssignee, canToggleOthers } = useTodoViewer(wsId, todo);
  const user = useAuthStore((s) => s.user);
  const { data: projects } = useQuery(projectListOptions(wsId));
  const update = useUpdateTodo();
  const complete = useCompleteTodo();
  const reopen = useReopenTodo();
  const promote = usePromoteTodo();
  const remove = useDeleteTodo();
  const acting = useRef(false);
  const [draft, setDraft] = useState<Pick<TodoItem, "title" | "notes" | "revision"> | null>(null);
  const pending = update.isPending || complete.isPending || reopen.isPending || promote.isPending || remove.isPending;
  const canAct = canEdit && !pending && !draft;
  const done = todo.status === "done";
  const myDone = todo.assignees.some((assignee) => assignee.user_id === userId && assignee.completed_at !== null);
  const checked = done || myDone;
  const multi = todo.assignees.length > 1;
  const completedCount = todo.assignees.filter((assignee) => done || assignee.completed_at !== null).length;
  const linkedProjectId = todo.project_id ?? todo.effective_project_id;
  const project = projects?.find((item) => item.id === linkedProjectId);
  const assignee = directory.data?.find((item) => item.user_id === todo.assignee_user_ids[0]);

  function openIssue(id: string, highlight?: string) {
    router.push({
      pathname: "/[workspace]/issue/[id]",
      params: { workspace, id, ...(highlight ? { highlight, h: String(Date.now()) } : {}) },
    });
  }

  async function act(errorTitle: string, action: () => Promise<void>) {
    if (acting.current) return false;
    acting.current = true;
    try {
      await action();
      return true;
    } catch (error) {
      Alert.alert(errorTitle, error instanceof Error ? error.message : t("common:states.error"));
      return false;
    } finally {
      acting.current = false;
    }
  }

  async function saveFields(patch: UpdateTodoRequest) {
    if (!canAct) return false;
    return act(t("errors.update_failed"), async () => {
      await update.mutateAsync({ id: todo.id, body: { ...patch, expected_revision: todo.revision } });
    });
  }

  function toggle(isDone: boolean, options: TodoCompletionOptions = {}) {
    if (!canAct) return;
    const mutation = isDone ? reopen : complete;
    void act(t("row.update_failed"), async () => {
      await mutation.mutateAsync({ id: todo.id, options });
    });
  }

  function saveText() {
    if (!draft || !canEdit || pending || !draft.title.trim()) return;
    if (draft.title.trim() === todo.title && draft.notes === todo.notes) {
      setDraft(null);
      return;
    }
    void act(t("errors.update_failed", { defaultValue: "Couldn’t save changes" }), async () => {
      await update.mutateAsync({ id: todo.id, body: { title: draft.title.trim(), notes: draft.notes, expected_revision: draft.revision } });
      setDraft(null);
    });
  }

  const promoteLabel = t("detail.promote", { defaultValue: "Promote to issue" });
  function confirmPromote() {
    const members = directory.data;
    if (!user || !canAct || !members) return;
    const assignableMembers = new Map(members.filter((member) => member.role !== "guest").map((member) => [member.user_id, member]));
    const firstAssigneeId = todo.assignee_user_ids.find((id) => assignableMembers.has(id));
    const issueAssignee = assignableMembers.get(firstAssigneeId ?? user.id);
    const assigneeId = issueAssignee?.user_id ?? user.id;
    const name = issueAssignee?.name || issueAssignee?.email || user.name || user.email;
    const message = todo.visibility === "private"
      ? t("detail.promote_private_confirm", { defaultValue: "Create an issue assigned to {{assignee}} and mark this todo complete? Others with access to the issue will be able to see this todo’s title and notes.", assignee: name })
      : t("detail.promote_confirm", { defaultValue: "Create an issue assigned to {{assignee}} and mark this todo complete?", assignee: name });
    Alert.alert(promoteLabel, message,
      [
        { text: t("common:actions.cancel"), style: "cancel" },
        { text: promoteLabel, onPress: () => void act(t("errors.promote_failed", { defaultValue: "Couldn’t promote todo" }), async () => {
          const result = await promote.mutateAsync({ id: todo.id, body: { assignee_type: "member", assignee_id: assigneeId, mark_done: true } });
          const issueId = result.issue.identifier || result.issue.id;
          if (issueId && navigation.isFocused()) openIssue(issueId);
        }) },
      ],
    );
  }

  function confirmDelete() {
    Alert.alert(
      t("detail.delete", { defaultValue: "Delete todo" }),
      t("detail.delete_confirm", { defaultValue: "Delete this todo for everyone who can see it?" }),
      [
        { text: t("common:actions.cancel"), style: "cancel" },
        { text: t("common:actions.delete"), style: "destructive", onPress: () => void act(t("delete.failed"), async () => {
          await remove.mutateAsync(todo.id);
          if (navigation.isFocused()) router.back();
        }) },
      ],
    );
  }

  const statusLabel = done ? t("common:actions.done") : todo.status === "cancelled"
    ? t("detail.cancelled", { defaultValue: "Cancelled" })
    : t("status.open");
  const completionLabels = multi
    ? isAssignee ? { reopen: t("row.reopen_mine"), complete: t("row.complete_mine") }
      : { reopen: t("row.reopen_all"), complete: t("row.complete_all") }
    : { reopen: t("row.reopen"), complete: t("row.complete") };
  const completeLabel = checked ? completionLabels.reopen : completionLabels.complete;

  return (
    <KeyboardAvoidingView className="flex-1 bg-background" behavior={Platform.OS === "ios" ? "padding" : undefined}>
      <ScrollView className="flex-1" contentContainerClassName="gap-5 px-4 pt-4 pb-10" keyboardShouldPersistTaps="handled">
        {draft ? (
          <View className="gap-3">
            <TodoTextFields
              title={draft.title}
              notes={draft.notes}
              onTitle={(title) => setDraft({ ...draft, title })}
              onNotes={(notes) => setDraft({ ...draft, notes })}
              editable={!pending}
              autoFocus
            />
            <View className="flex-row flex-wrap justify-end gap-2">
              <Button variant="ghost" disabled={pending} onPress={() => setDraft(null)}><Text>{t("common:actions.cancel")}</Text></Button>
              <Button disabled={pending || !draft.title.trim() || !canEdit} onPress={saveText}><Text>{t("common:actions.save")}</Text></Button>
            </View>
          </View>
        ) : (
          <View className="gap-2">
            {todo.code ? <Text selectable className="self-start rounded-sm bg-secondary px-1.5 py-0.5 font-mono text-xs text-muted-foreground">{todo.code}</Text> : null}
            <View className="flex-row items-start justify-between gap-2">
              <Text className="flex-1 text-2xl font-semibold text-foreground" accessibilityRole="header" selectable>{todo.title}</Text>
              {canEdit ? <Button variant="ghost" size="sm" disabled={pending} onPress={() => setDraft({ title: todo.title, notes: todo.notes, revision: todo.revision })}><Text>{t("common:actions.edit")}</Text></Button> : null}
            </View>
            {todo.notes ? <Text selectable className="text-base text-foreground">{todo.notes}</Text> : null}
          </View>
        )}
        {pending ? <ActivityIndicator accessibilityLabel={t("common:states.saving")} /> : null}
        <View className="flex-row flex-wrap items-center justify-between gap-2">
          <Text className="text-sm font-medium text-muted-foreground">{statusLabel}</Text>
          {canEdit ? (
            <Button variant="outline" disabled={!canAct} onPress={() => toggle(checked)}>
              <Text>{completeLabel}</Text>
            </Button>
          ) : null}
        </View>
        <TodoAttributeChips
          values={{ priority: todo.priority, dueDate: todo.due_date, visibility: todo.visibility, assigneeUserIds: todo.assignee_user_ids, projectId: todo.project_id }}
          assigneeName={assignee?.name}
          projectName={todo.project_id ? project?.title : undefined}
          onOpen={canAct ? (field) => router.push({
            pathname: `/[workspace]/todo/[id]/picker/${field}`,
            params: { workspace, id: todo.id },
          }) : undefined}
        />
        <TodoScheduleFields
          todo={todo}
          onOpen={canAct ? (field) => router.push({
            pathname: `/[workspace]/todo/[id]/picker/${field}`,
            params: { workspace, id: todo.id },
          }) : undefined}
          onUpdate={saveFields}
        />
        {multi ? (
          <View className="gap-1">
            <Text accessibilityRole="header" className="text-base font-semibold text-foreground">
              {t("detail.signoffs", { defaultValue: "Sign-offs ({{completed}}/{{total}})", completed: completedCount, total: todo.assignees.length })}
            </Text>
            {todo.assignees.map((row) => {
              const member = directory.data?.find((person) => person.user_id === row.user_id);
              const name = member?.name || member?.email || t("detail.unknown_assignee", { defaultValue: "Unknown assignee" });
              const signedOff = done || row.completed_at !== null;
              const canToggle = canAct && (canToggleOthers || row.user_id === userId);
              return (
                <Pressable
                  key={row.user_id}
                  disabled={!canToggle}
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: signedOff, disabled: !canToggle }}
                  accessibilityLabel={name}
                  onPress={() => toggle(signedOff, { assignee_user_id: row.user_id })}
                  className="min-h-12 flex-row items-center gap-3 rounded-md py-2 active:bg-secondary"
                >
                  <ActorAvatar type="member" id={row.user_id} name={name} avatarUrl={member?.avatar_url} size={28} />
                  <Text className="flex-1 text-foreground">{name}</Text>
                  <Text className="text-sm text-muted-foreground">{signedOff ? t("common:actions.done") : t("status.open")}</Text>
                  <Image source={signedOff ? "sf:checkmark.circle.fill" : "sf:circle"} tintColor={signedOff ? theme.primary : theme.mutedForeground} style={{ width: 18, height: 18 }} />
                </Pressable>
              );
            })}
          </View>
        ) : null}
        <TodoDetailLinks todo={todo} workspace={workspace} projectTitle={project?.title} openIssue={openIssue} />
        <TodoCollectionFields todo={todo} canEdit={canEdit} editable={canAct} onUpdate={saveFields} />
        {canEdit ? (
          <View className="flex-row flex-wrap gap-2">
            {!todo.promoted_issue_id ? (
              <Button variant="outline" disabled={!canAct || !directory.data || !user} onPress={confirmPromote}><Text>{promoteLabel}</Text></Button>
            ) : null}
            <Button variant="ghost" disabled={!canAct} onPress={confirmDelete}>
              <Text className="text-destructive">{t("detail.delete", { defaultValue: "Delete todo" })}</Text>
            </Button>
          </View>
        ) : null}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

function TodoDetailLinks({ todo, workspace, projectTitle, openIssue }: {
  todo: TodoItem;
  workspace: string;
  projectTitle?: string;
  openIssue: (id: string, highlight?: string) => void;
}) {
  const { t } = useT("todos");
  const linkedIssue = todo.linked_issue_identifier || todo.linked_issue_id;
  const promotedIssue = todo.promoted_issue_identifier || todo.promoted_issue_id;
  const projectId = todo.project_id ?? todo.effective_project_id;
  const cockpitNodes = [
    { id: todo.linked_cockpit_node_id, code: todo.linked_cockpit_node_code, name: todo.linked_cockpit_node_name },
    { id: todo.linked_work_item_id, code: todo.linked_work_item_code, name: todo.linked_work_item_name },
  ];
  const webUrl = process.env.EXPO_PUBLIC_WEB_URL?.replace(/\/+$/, "");
  const canOpenWeb = !!webUrl && /^https?:\/\//i.test(webUrl);

  function openCockpitNode(id: string) {
    // The web cockpit resolves its node via the same `node` query parameter.
    const url = `${webUrl}/${encodeURIComponent(workspace)}/cockpit?node=${encodeURIComponent(id)}`;
    void Linking.openURL(url).catch(() => Alert.alert(t("errors.link_failed", { defaultValue: "Couldn’t open link" })));
  }

  return (
    <View className="gap-1">
      {linkedIssue ? (
        <TodoLink label={t("detail.linked_issue", { defaultValue: "Linked issue" })} value={[linkedIssue, todo.linked_issue_title].filter(Boolean).join(" · ")} onPress={() => openIssue(linkedIssue, todo.source_comment_id ?? undefined)} />
      ) : null}
      {promotedIssue ? (
        <TodoLink label={t("detail.promoted_issue", { defaultValue: "Promoted issue" })} value={[promotedIssue, todo.promoted_issue_title].filter(Boolean).join(" · ")} onPress={() => openIssue(promotedIssue)} />
      ) : null}
      {projectId ? (
        <TodoLink
          label={t("common:fields.project")}
          value={projectTitle || t("detail.linked_project", { defaultValue: "Linked project" })}
          onPress={() => router.push({ pathname: "/[workspace]/project/[id]", params: { workspace, id: projectId } })}
        />
      ) : null}
      {cockpitNodes.map(({ id, code, name }, index) => {
        if (!id || (index === 1 && id === cockpitNodes[0].id)) return null;
        const label = t("detail.cockpit", { defaultValue: "Cockpit" });
        return <TodoLink key={id} label={label} value={[code, name].filter(Boolean).join(" · ") || label} onPress={canOpenWeb ? () => openCockpitNode(id) : undefined} />;
      })}
    </View>
  );
}

export default function TodoDetailRoute() {
  const { workspace, id } = useLocalSearchParams<{ workspace: string; id: string }>();
  const wsId = useTodoWorkspaceId(workspace);
  const { isGuest } = useTodoViewer(wsId);
  const query = useQuery(todoDetailOptions(isGuest ? null : wsId, id));

  if (isGuest || isTodoUnavailable(query.error)) return <TodoRecordState />;
  if (query.isPending) return <TodoRecordState loading />;
  if (!query.data?.id) return <TodoRecordState retry={query.isError ? () => void query.refetch() : undefined} />;

  return <TodoDetail key={query.data.id} todo={query.data} workspace={workspace} wsId={wsId} />;
}
