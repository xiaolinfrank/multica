import { Image } from "expo-image";
import { Keyboard, Pressable, TextInput, View } from "react-native";
import { useColorScheme } from "nativewind";
import type { TodoPriority, TodoVisibility } from "@multica/core/types";
import { dateOnlyToLocalDate } from "@multica/core/issues/date";
import { Text } from "@/components/ui/text";
import { PriorityIcon } from "@/components/ui/priority-icon";
import { MOBILE_PLACEHOLDER_COLOR } from "@/components/ui/input-tokens";
import { useT } from "@/lib/i18n";
import { PRIORITY_LABEL } from "@/lib/issue-status";
import { THEME } from "@/lib/theme";
import { todoDisplayPriority } from "@/lib/todo-list-display";

export type TodoPickerField = "priority" | "due-date" | "visibility" | "assignee" | "project";
export type TodoScheduleField = "due-time" | "reminder" | "recurrence";

export type TodoAttributes = {
  priority: TodoPriority;
  dueDate: string | null;
  visibility: TodoVisibility;
  assigneeUserIds: string[];
  projectId: string | null;
};

export function TodoTextFields({ title, notes, onTitle, onNotes, editable, autoFocus }: {
  title: string;
  notes: string;
  onTitle: (value: string) => void;
  onNotes: (value: string) => void;
  editable: boolean;
  autoFocus?: boolean;
}) {
  const { t } = useT("todos");
  const notesLabel = t("form.notes", { defaultValue: "Notes" });
  return (
    <>
      <TextInput
        value={title}
        onChangeText={onTitle}
        accessibilityLabel={t("common:fields.title")}
        placeholder={t("form.title_placeholder", { defaultValue: "Todo title" })}
        placeholderTextColor={MOBILE_PLACEHOLDER_COLOR}
        className="py-2 text-2xl font-semibold text-foreground"
        maxLength={300}
        autoFocus={autoFocus}
        editable={editable}
      />
      <TextInput
        value={notes}
        onChangeText={onNotes}
        accessibilityLabel={notesLabel}
        placeholder={notesLabel}
        placeholderTextColor={MOBILE_PLACEHOLDER_COLOR}
        className="min-h-24 py-2 text-base text-foreground"
        multiline
        textAlignVertical="top"
        editable={editable}
      />
    </>
  );
}

export function TodoAttributeChips({ values, assigneeName, projectName, onOpen }: {
  values: TodoAttributes;
  assigneeName?: string;
  projectName?: string;
  onOpen?: (field: TodoPickerField) => void;
}) {
  const { t, i18n } = useT("todos");
  const { colorScheme } = useColorScheme();
  const theme = colorScheme === "dark" ? THEME.dark : THEME.light;
  const dueDate = dateOnlyToLocalDate(values.dueDate)?.toLocaleDateString(
    i18n.resolvedLanguage ?? i18n.language,
    { month: "short", day: "numeric", year: "numeric" },
  );
  const priority = todoDisplayPriority(values.priority);
  const assigneeCount = values.assigneeUserIds.length;
  const assigneeLabel = t("form.assignees", { defaultValue: "Assignees" });
  const visibilityLabel = t("form.visibility", { defaultValue: "Visibility" });
  const projectLabel = t("common:fields.project");
  const dueDateLabel = t("common:fields.due_date");
  const chips: { field: TodoPickerField; label: string; value?: string; icon?: string }[] = [
    { field: "priority", label: t("common:fields.priority"), value: t(PRIORITY_LABEL[priority]) },
    { field: "due-date", label: dueDateLabel, value: dueDate, icon: "calendar" },
    { field: "visibility", label: visibilityLabel, value: values.visibility === "private"
      ? t("visibility.private", { defaultValue: "Private" })
      : t("visibility.workspace", { defaultValue: "Workspace" }), icon: values.visibility === "private" ? "lock" : "person.2" },
    { field: "assignee", label: assigneeLabel, value: assigneeCount > 1
      ? t("form.assignee_count", { defaultValue: "Assignees ({{count}})", count: assigneeCount })
      : assigneeName, icon: "person" },
    { field: "project", label: projectLabel, value: projectName, icon: "folder" },
  ];

  return (
    <View className="flex-row flex-wrap gap-2">
      {chips.map(({ field, label, value, icon }) => (
        <Pressable
          key={field}
          accessibilityRole={onOpen ? "button" : undefined}
          accessibilityLabel={value ? `${label}, ${value}` : label}
          disabled={!onOpen}
          onPress={() => {
            Keyboard.dismiss();
            onOpen?.(field);
          }}
          className="min-h-10 max-w-full flex-row items-center gap-1.5 rounded-full border border-border px-3 active:bg-secondary"
        >
          {icon ? (
            <Image source={`sf:${icon}`} tintColor={theme.mutedForeground} style={{ width: 14, height: 14 }} />
          ) : (
            <PriorityIcon priority={priority} size={14} />
          )}
          <Text className="shrink text-sm text-foreground" numberOfLines={1}>{value ?? label}</Text>
        </Pressable>
      ))}
    </View>
  );
}
