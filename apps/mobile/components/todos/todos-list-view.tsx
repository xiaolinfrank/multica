import { useEffect, useMemo, useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Image } from "expo-image";
import type { TodoPriority } from "@multica/core/types";
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  View,
} from "react-native";
import Animated, { Easing, LinearTransition, ReduceMotion } from "react-native-reanimated";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Text } from "@/components/ui/text";
import { TextField } from "@/components/ui/text-field";
import { todoListOptions } from "@/data/queries/todos";
import { useTodosViewStore } from "@/data/stores/todos-view-store";
import { useWorkspaceStore } from "@/data/workspace-store";
import { useT } from "@/lib/i18n";
import { PRIORITY_LABEL } from "@/lib/issue-status";
import { THEME } from "@/lib/theme";
import { TODO_PRIORITIES, uniqueTodosFromPages } from "@/lib/todo-list-display";
import { useColorScheme } from "@/lib/use-color-scheme";
import { cn } from "@/lib/utils";
import { TodoRow, useTodoRowContext } from "./todo-row";

const ROW_LAYOUT = LinearTransition.duration(150)
  .easing(Easing.bezier(0.23, 1, 0.32, 1))
  .reduceMotion(ReduceMotion.System);

export function TodosListView() {
  const { t } = useT("todos");
  const wsId = useWorkspaceStore((s) => s.currentWorkspaceId);
  const wsSlug = useWorkspaceStore((s) => s.currentWorkspaceSlug);
  const view = useTodosViewStore((s) => s.view);
  const setView = useTodosViewStore((s) => s.setView);
  const status = useTodosViewStore((s) => s.statusFilter);
  const setStatus = useTodosViewStore((s) => s.setStatusFilter);
  const priority = useTodosViewStore((s) => s.priorityFilter);
  const setPriority = useTodosViewStore((s) => s.setPriorityFilter);
  const searchQuery = useTodosViewStore((s) => s.searchQuery);
  const setSearchQuery = useTodosViewStore((s) => s.setSearchQuery);
  const [search, setSearch] = useState(searchQuery.trim());
  const { colorScheme } = useColorScheme();
  const colors = THEME[colorScheme];

  useEffect(() => {
    const timer = setTimeout(() => setSearch(searchQuery.trim()), 250);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  const query = useInfiniteQuery(todoListOptions(wsId, {
    view,
    status,
    priority: priority ?? undefined,
    q: search || undefined,
  }));
  const rowContext = useTodoRowContext(wsId);
  const pages = query.data?.pages;
  const todos = useMemo(() => uniqueTodosFromPages(pages), [pages]);
  const total = pages?.[0]?.total;

  const views = [
    { value: "my", label: t("view.my", { defaultValue: "My todos" }) },
    { value: "assigned_by_me", label: t("view.assigned_by_me", { defaultValue: "Assigned by me" }) },
    { value: "from_agents", label: t("view.from_agents", { defaultValue: "From agents" }) },
    { value: "all", label: t("view.all", { defaultValue: "Team todos" }) },
  ] as const;
  const statuses = [
    { value: "open", label: t("status.open", { defaultValue: "Open" }) },
    { value: "done", label: t("status.done", { defaultValue: "Done" }) },
    { value: "all", label: t("status.all", { defaultValue: "All statuses" }) },
  ] as const;
  const priorities = [
    { value: null, label: t("issues:tabs.all") },
    ...TODO_PRIORITIES.map<{ value: TodoPriority; label: string }>((value) => ({
      value,
      label: t(PRIORITY_LABEL[value]),
    })),
  ];
  const priorityLabel = t("common:fields.priority");
  const searchLabel = t("list.search", { defaultValue: "Search todos" });

  return (
    <View className="flex-1 bg-background">
      <View className="gap-2 border-b border-border pb-2 pt-2">
        <ScrollView
          horizontal
          keyboardShouldPersistTaps="handled"
          showsHorizontalScrollIndicator={false}
          contentContainerClassName="items-center gap-1 px-3"
        >
          {views.map((option) => (
            <Pressable
              key={option.value}
              accessibilityRole="button"
              accessibilityState={{ selected: option.value === view }}
              className={cn(
                "min-h-11 justify-center rounded-full border border-border px-2",
                option.value === view ? "border-primary bg-primary active:bg-primary/90" : "active:bg-accent",
              )}
              onPress={() => setView(option.value)}
            >
              <Text className={cn("text-xs font-medium", option.value === view && "text-primary-foreground")}>
                {option.label}
              </Text>
            </Pressable>
          ))}
        </ScrollView>
        <View className="flex-row items-center gap-2 px-4">
          <TextField
            accessibilityLabel={searchLabel}
            placeholder={searchLabel}
            className="min-w-0 flex-1"
            value={searchQuery}
            onChangeText={setSearchQuery}
            clearButtonMode="while-editing"
            returnKeyType="search"
            autoCapitalize="none"
            autoCorrect={false}
          />
          <TodoFilterMenu
            label={t("list.status_filter", { defaultValue: "Filter by status" })}
            options={statuses}
            value={status}
            onChange={setStatus}
            colors={colors}
            className="max-w-[45%]"
          />
        </View>
        <View className="flex-row items-center justify-between gap-2 px-4">
          <TodoFilterMenu
            label={priorityLabel}
            options={priorities}
            value={priority}
            onChange={setPriority}
            colors={colors}
            className="h-11 max-w-[60%]"
            active={priority !== null}
            triggerLabel={priority === null ? priorityLabel : undefined}
            align="start"
          />
          {total !== undefined ? (
            <Text className="shrink text-right text-xs text-muted-foreground tabular-nums">
              {t("list.total", { defaultValue: "{{total}} total", total })}
            </Text>
          ) : null}
        </View>
      </View>
      <Animated.FlatList
        data={todos}
        style={{ flex: 1 }}
        contentContainerStyle={{ flexGrow: 1, paddingBottom: 24 }}
        keyExtractor={(todo) => todo.id}
        itemLayoutAnimation={ROW_LAYOUT}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        refreshControl={(
          <RefreshControl
            refreshing={query.isRefetching}
            onRefresh={() => void query.refetch()}
            tintColor={colors.mutedForeground}
          />
        )}
        ItemSeparatorComponent={TodoSeparator}
        renderItem={({ item }) => (
          <TodoRow todo={item} wsSlug={wsSlug} colorScheme={colorScheme} {...rowContext} />
        )}
        ListEmptyComponent={(
          <View className="flex-1 items-center justify-center gap-3 px-6 py-10">
            {query.isPending ? (
              <ActivityIndicator color={colors.mutedForeground} accessibilityLabel={t("list.loading", { defaultValue: "Loading todos" })} />
            ) : query.isError ? (
              <>
                <Text className="text-center text-sm text-destructive">{t("list.load_failed", { defaultValue: "Couldn’t load todos" })}</Text>
                <Button variant="outline" size="sm" onPress={() => void query.refetch()}>
                  <Text>{t("common:actions.retry")}</Text>
                </Button>
              </>
            ) : (
              <Text className="text-center text-sm text-muted-foreground">{t("list.empty", { defaultValue: "No matching todos" })}</Text>
            )}
          </View>
        )}
        ListFooterComponent={query.hasNextPage || query.isRefetchError ? (
          <View className="items-center gap-2 px-4 py-4">
            {query.isFetchNextPageError || query.isRefetchError ? (
              <Text className="text-sm text-destructive">{t("list.load_failed", { defaultValue: "Couldn’t load todos" })}</Text>
            ) : null}
            <Button
              variant="outline"
              size="sm"
              disabled={query.isFetching}
              onPress={() => {
                if (query.isRefetchError) void query.refetch();
                else void query.fetchNextPage();
              }}
            >
              {query.isFetchingNextPage ? <ActivityIndicator size="small" color={colors.mutedForeground} /> : null}
              <Text>{query.isFetchNextPageError || query.isRefetchError
                ? t("common:actions.retry")
                : t("list.load_more", { defaultValue: "Load more" })}</Text>
            </Button>
          </View>
        ) : null}
      />
    </View>
  );
}

function TodoFilterMenu<Value extends string | null>({
  label,
  options,
  value,
  onChange,
  colors,
  className,
  active = false,
  triggerLabel,
  align = "end",
}: {
  label: string;
  options: readonly { value: Value; label: string }[];
  value: Value;
  onChange: (value: Value) => void;
  colors: (typeof THEME)[keyof typeof THEME];
  className?: string;
  active?: boolean;
  triggerLabel?: string;
  align?: "start" | "end";
}) {
  const selectedLabel = options.find((option) => option.value === value)?.label;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant={active ? "secondary" : "outline"}
          className={cn("rounded-full px-3", className)}
          accessibilityLabel={label}
          accessibilityValue={{ text: selectedLabel }}
        >
          <Text className="shrink text-xs" numberOfLines={1}>{triggerLabel ?? selectedLabel}</Text>
          <Image source="sf:chevron.down" tintColor={colors.mutedForeground} style={{ width: 10, height: 10 }} />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align={align}>
        {options.map((option) => (
          <DropdownMenuItem
            key={option.value ?? "all"}
            onPress={() => onChange(option.value)}
            accessibilityState={{ selected: option.value === value }}
          >
            <Text className="flex-1">{option.label}</Text>
            {option.value === value ? (
              <Image source="sf:checkmark" tintColor={colors.foreground} style={{ width: 13, height: 13 }} />
            ) : null}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function TodoSeparator() {
  return <View className="ml-11 h-px bg-border" />;
}
