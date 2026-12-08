import { ActivityIndicator, View } from "react-native";
import { useQuery } from "@tanstack/react-query";
import type { TodoItem } from "@multica/core/types";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { ApiError } from "@/data/api";
import { useAuthStore } from "@/data/auth-store";
import { memberListOptions } from "@/data/queries/members";
import { useWorkspaceStore } from "@/data/workspace-store";
import { useT } from "@/lib/i18n";
import { memberRoleOf } from "@/lib/member-role";

export function useTodoWorkspaceId(workspace: string) {
  return useWorkspaceStore((s) => s.currentWorkspaceSlug === workspace ? s.currentWorkspaceId : null);
}

export function useTodoViewer(wsId: string | null, todo?: TodoItem) {
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const directory = useQuery(memberListOptions(wsId));
  const role = memberRoleOf(directory.data, userId);
  const isAssignee = !!userId && !!todo?.assignee_user_ids.includes(userId);
  const isCreator = !!userId && todo?.creator_type === "member" && todo.creator_id === userId;
  const canToggleOthers = isCreator || role === "admin" || role === "owner";
  const isGuest = role === "guest";

  return {
    userId,
    directory,
    isGuest,
    role,
    isAssignee,
    canToggleOthers: !isGuest && canToggleOthers,
    canEdit: !isGuest && (isAssignee || canToggleOthers),
  };
}

export function isTodoUnavailable(error: unknown) {
  return error instanceof ApiError && [400, 403, 404, 410].includes(error.status);
}

export function TodoRecordState({ loading, retry }: { loading?: boolean; retry?: () => void }) {
  const { t } = useT("todos");
  return (
    <View className="flex-1 items-center justify-center gap-3 bg-background px-6 py-8">
      {loading ? (
        <ActivityIndicator accessibilityLabel={t("common:states.loading")} />
      ) : (
        <>
          <Text className="text-center text-muted-foreground">
            {retry
              ? t("common:states.error")
              : t("detail.unavailable", { defaultValue: "This todo is unavailable." })}
          </Text>
          {retry ? <Button variant="outline" onPress={retry}><Text>{t("common:actions.retry")}</Text></Button> : null}
        </>
      )}
    </View>
  );
}
