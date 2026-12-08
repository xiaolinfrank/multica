import { Image } from "expo-image";
import { Redirect, router, useLocalSearchParams } from "expo-router";
import { Pressable } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { Header } from "@/components/ui/header";
import { TodoCreateButton } from "@/components/todos/todo-create-button";
import { TodosListView } from "@/components/todos/todos-list-view";
import { TodoRecordState, useTodoViewer, useTodoWorkspaceId } from "@/components/todos/todo-record-state";
import { useT } from "@/lib/i18n";
import { useColorScheme } from "@/lib/use-color-scheme";
import { THEME } from "@/lib/theme";

export default function TodosPage() {
  const { workspace } = useLocalSearchParams<{ workspace: string }>();
  const { t } = useT("todos");
  const { colorScheme } = useColorScheme();
  const wsId = useTodoWorkspaceId(workspace);
  const { directory, role, isGuest } = useTodoViewer(wsId);

  if (isGuest) return <Redirect href={`/${workspace}/my-issues`} />;

  return (
    <SafeAreaView className="flex-1 bg-background" edges={["bottom"]}>
      <Header
        title={t("page.title")}
        left={(
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("navigation:back")}
            className="size-11 items-center justify-center rounded-lg active:bg-accent"
            onPress={() => {
              if (router.canGoBack()) router.back();
              else router.replace(`/${workspace}/my-issues`);
            }}
          >
            <Image source="sf:chevron.left" tintColor={THEME[colorScheme].foreground} style={{ width: 16, height: 16 }} />
          </Pressable>
        )}
        right={role ? <TodoCreateButton /> : undefined}
      />
      {role ? (
        <TodosListView />
      ) : (
        <TodoRecordState loading={!wsId || directory.isPending} retry={directory.isError ? () => void directory.refetch() : undefined} />
      )}
    </SafeAreaView>
  );
}
