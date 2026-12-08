import { Image } from "expo-image";
import { router } from "expo-router";
import { Pressable } from "react-native";
import { useWorkspaceStore } from "@/data/workspace-store";
import { useT } from "@/lib/i18n";
import { THEME } from "@/lib/theme";
import { useColorScheme } from "@/lib/use-color-scheme";

export function TodoCreateButton() {
  const slug = useWorkspaceStore((s) => s.currentWorkspaceSlug);
  const { colorScheme } = useColorScheme();
  const { t } = useT("navigation");

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t("routes.new_todo")}
      disabled={!slug}
      className="size-11 items-center justify-center rounded-lg active:bg-accent"
      onPress={() => slug && router.push(`/${slug}/new-todo`)}
    >
      <Image source="sf:plus" tintColor={THEME[colorScheme].foreground} style={{ width: 20, height: 20 }} />
    </Pressable>
  );
}
