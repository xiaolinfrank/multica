import { useMemo, useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Image } from "expo-image";
import { router } from "expo-router";
import { ActivityIndicator, LayoutAnimation, Pressable, View } from "react-native";
import { useReducedMotion } from "react-native-reanimated";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { issueTodosOptions } from "@/data/queries/todos";
import { useWorkspaceStore } from "@/data/workspace-store";
import { useT } from "@/lib/i18n";
import { THEME } from "@/lib/theme";
import { uniqueTodosFromPages } from "@/lib/todo-list-display";
import { useColorScheme } from "@/lib/use-color-scheme";
import { TodoRow, useTodoRowContext } from "./todo-row";

const DISCLOSURE_ANIMATION = LayoutAnimation.create(
  180,
  LayoutAnimation.Types.easeOut,
  LayoutAnimation.Properties.opacity,
);

export function IssueTodosSection({
  issueId,
  issueIdentifier,
}: {
  issueId: string;
  issueIdentifier?: string;
}) {
  const wsId = useWorkspaceStore((s) => s.currentWorkspaceId);
  const wsSlug = useWorkspaceStore((s) => s.currentWorkspaceSlug);
  const { t } = useT("todos");
  const { colorScheme } = useColorScheme();
  const colors = THEME[colorScheme];
  const reduceMotion = useReducedMotion();
  const [expanded, setExpanded] = useState(false);
  const query = useInfiniteQuery(issueTodosOptions(wsId, issueId));
  const rowContext = useTodoRowContext(wsId);
  const pages = query.data?.pages;
  const todos = useMemo(() => uniqueTodosFromPages(pages), [pages]);
  const total = pages?.[0]?.total;
  const addLabel = t("issue.add", { defaultValue: "Add todo" });

  return (
    <View className="rounded-lg border border-border bg-background">
      <View className="flex-row items-center gap-1 px-2">
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          className="min-h-11 min-w-0 flex-1 flex-row items-center gap-2 rounded-md px-2 active:bg-secondary"
          onPress={() => {
            if (!reduceMotion) LayoutAnimation.configureNext(DISCLOSURE_ANIMATION);
            setExpanded((value) => !value);
          }}
        >
          <Image
            source="sf:chevron.right"
            tintColor={colors.mutedForeground}
            style={{ width: 10, height: 10, transform: [{ rotate: expanded ? "90deg" : "0deg" }] }}
          />
          <Text className="shrink text-sm font-medium">{t("issue.title", { defaultValue: "Related todos" })}</Text>
          {total !== undefined ? (
            <Text className="shrink-0 text-xs text-muted-foreground tabular-nums">{total}</Text>
          ) : null}
        </Pressable>
        <Button
          variant="ghost"
          size="sm"
          className="min-h-11 max-w-[50%] px-2"
          disabled={!wsSlug}
          accessibilityLabel={issueIdentifier
            ? t("issue.add_to_issue", { defaultValue: "Add todo to {{identifier}}", identifier: issueIdentifier })
            : addLabel}
          onPress={() => {
            if (wsSlug) router.push({
              pathname: "/[workspace]/new-todo",
              params: { workspace: wsSlug, issueId },
            });
          }}
        >
          <Image source="sf:plus" tintColor={colors.foreground} style={{ width: 12, height: 12 }} />
          <Text className="shrink text-xs" numberOfLines={1}>{addLabel}</Text>
        </Button>
      </View>
      {expanded ? (
        <View className="border-t border-border">
          {query.isPending ? (
            <ActivityIndicator className="py-4" color={colors.mutedForeground} accessibilityLabel={t("list.loading", { defaultValue: "Loading todos" })} />
          ) : total === 0 && !query.isError ? (
            <Text className="px-4 py-3 text-xs text-muted-foreground">{t("issue.empty", { defaultValue: "No related todos" })}</Text>
          ) : todos.map((todo) => (
            <TodoRow
              key={todo.id}
              todo={todo}
              wsSlug={wsSlug}
              colorScheme={colorScheme}
              hideLinkedIssue
              {...rowContext}
            />
          ))}
          {query.isError || query.hasNextPage ? (
            <View className="items-start gap-2 px-3 py-2">
              {query.isError ? (
                <Text className="text-xs text-destructive">{t("list.load_failed", { defaultValue: "Couldn’t load todos" })}</Text>
              ) : null}
              <Button
                variant="outline"
                size="sm"
                disabled={query.isFetching}
                onPress={() => {
                  if (query.isError && !query.isFetchNextPageError) void query.refetch();
                  else void query.fetchNextPage();
                }}
              >
                {query.isFetchingNextPage ? <ActivityIndicator size="small" color={colors.mutedForeground} /> : null}
                <Text>{query.isError
                  ? t("common:actions.retry")
                  : t("list.load_more", { defaultValue: "Load more" })}</Text>
              </Button>
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
