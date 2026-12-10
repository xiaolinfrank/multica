import { useState } from "react";
import { ActionSheetIOS, Keyboard, Platform, Pressable, TextInput, View } from "react-native";
import Animated, { Easing, LinearTransition, ReduceMotion } from "react-native-reanimated";
import type { TodoItem, UpdateTodoRequest } from "@multica/core/types";
import { Button } from "@/components/ui/button";
import { MOBILE_PLACEHOLDER_COLOR } from "@/components/ui/input-tokens";
import { Text } from "@/components/ui/text";
import { useT } from "@/lib/i18n";
import { TODO_RECURRENCES, todoDisplayRecurrence } from "@/lib/todo-list-display";
import { useColorScheme } from "@/lib/use-color-scheme";
import type { TodoScheduleField } from "./todo-form-fields";

const ITEM_LAYOUT = LinearTransition.duration(150)
  .easing(Easing.bezier(0.23, 1, 0.32, 1))
  .reduceMotion(ReduceMotion.System);

export function TodoScheduleFields({ todo, onOpen, onUpdate }: {
  todo: TodoItem;
  onOpen?: (field: TodoScheduleField) => void;
  onUpdate: (patch: UpdateTodoRequest) => Promise<boolean>;
}) {
  const { t, i18n } = useT("todos");
  const { colorScheme } = useColorScheme();
  const recurrence = todoDisplayRecurrence(todo.recurrence);
  const reminder = todo.remind_at ? new Date(todo.remind_at) : null;
  const reminderLabel = reminder && Number.isFinite(reminder.getTime())
    ? reminder.toLocaleString(i18n.resolvedLanguage ?? i18n.language, { dateStyle: "medium", timeStyle: "short" })
    : null;
  const fields = [
    { field: "due-time", label: t("schedule.due_time"), value: todo.due_time },
    { field: "reminder", label: t("schedule.reminder"), value: reminderLabel },
    { field: "recurrence", label: t("schedule.recurrence"), value: t(`recurrence.${recurrence}`) },
  ] satisfies { field: TodoScheduleField; label: string; value: string | null }[];

  function openField(field: TodoScheduleField) {
    Keyboard.dismiss();
    if (field !== "recurrence" || Platform.OS !== "ios") {
      onOpen?.(field);
      return;
    }
    ActionSheetIOS.showActionSheetWithOptions({
      title: t("schedule.recurrence"),
      options: [...TODO_RECURRENCES.map((option) => t(`recurrence.${option}`)), t("common:actions.cancel")],
      cancelButtonIndex: TODO_RECURRENCES.length,
      userInterfaceStyle: colorScheme,
    }, (index) => {
      const selected = TODO_RECURRENCES[index];
      if (selected && selected !== recurrence) void onUpdate({ recurrence: selected });
    });
  }

  return (
    <View className="flex-row flex-wrap gap-2">
      {fields.map(({ field, label, value }) => (
        <Pressable
          key={field}
          accessibilityRole={onOpen ? "button" : undefined}
          accessibilityLabel={value ? `${label}, ${value}` : label}
          disabled={!onOpen}
          onPress={() => openField(field)}
          className="min-h-11 max-w-full justify-center gap-0.5 rounded-md border border-border px-3 py-1 active:bg-secondary"
        >
          <Text className="text-xs text-muted-foreground">{label}</Text>
          <Text className="text-sm text-foreground">{value || t("schedule.unset")}</Text>
        </Pressable>
      ))}
    </View>
  );
}

export function TodoCollectionFields({ todo, canEdit, editable, onUpdate }: {
  todo: TodoItem;
  canEdit: boolean;
  editable: boolean;
  onUpdate: (patch: UpdateTodoRequest) => Promise<boolean>;
}) {
  const { t } = useT("todos");
  const [subtaskText, setSubtaskText] = useState("");
  const [tagText, setTagText] = useState("");
  const subtaskTitle = subtaskText.trim();
  const tag = tagText.trim().replace(/^#+/, "").trim();
  const canAddSubtask = editable && subtaskTitle.length > 0 && todo.subtasks.length < 100;
  const canAddTag = editable && tag.length > 0 && [...tag].length <= 80 && !todo.tags.includes(tag) && todo.tags.length < 100;

  async function addSubtask() {
    if (!canAddSubtask) return;
    if (await onUpdate({ subtasks: [...todo.subtasks, { title: subtaskTitle, done: false }] })) setSubtaskText("");
  }

  async function addTag() {
    if (!canAddTag) return;
    if (await onUpdate({ tags: [...todo.tags, tag] })) setTagText("");
  }

  return (
    <>
      {canEdit || todo.subtasks.length > 0 ? (
        <Animated.View layout={ITEM_LAYOUT} className="gap-1">
          <Text accessibilityRole="header" className="text-base font-semibold text-foreground">{t("checklist.title")}</Text>
          {todo.subtasks.map((subtask, index) => (
            <Animated.View key={subtask.id || index} layout={ITEM_LAYOUT} className="flex-row items-center gap-2">
              <Pressable
                accessibilityRole="checkbox"
                accessibilityLabel={subtask.title}
                accessibilityState={{ checked: subtask.done, disabled: !editable }}
                disabled={!editable}
                onPress={() => void onUpdate({ subtasks: todo.subtasks.map((item, i) => i === index ? { ...item, done: !item.done } : item) })}
                className="min-h-11 min-w-0 flex-1 flex-row items-center gap-3 rounded-md py-2 active:bg-secondary"
              >
                <Text className={subtask.done ? "text-primary" : "text-muted-foreground"} accessible={false}>{subtask.done ? "☑" : "☐"}</Text>
                <Text className={subtask.done ? "flex-1 text-muted-foreground line-through" : "flex-1 text-foreground"}>{subtask.title}</Text>
              </Pressable>
              {canEdit ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("checklist.remove", { title: subtask.title })}
                  disabled={!editable}
                  onPress={() => void onUpdate({ subtasks: todo.subtasks.filter((_item, i) => i !== index) })}
                  className="min-h-11 min-w-11 items-center justify-center rounded-md active:bg-secondary"
                >
                  <Text className="text-lg text-muted-foreground">×</Text>
                </Pressable>
              ) : null}
            </Animated.View>
          ))}
          {canEdit && todo.subtasks.length < 100 ? (
            <TodoAddField
              label={t("checklist.add")}
              value={subtaskText}
              onChangeText={setSubtaskText}
              onAdd={() => void addSubtask()}
              maxLength={300}
              editable={editable}
              canAdd={canAddSubtask}
            />
          ) : null}
        </Animated.View>
      ) : null}
      {canEdit || todo.tags.length > 0 ? (
        <Animated.View layout={ITEM_LAYOUT} className="gap-2">
          <Text accessibilityRole="header" className="text-base font-semibold text-foreground">{t("tags.title")}</Text>
          {todo.tags.length > 0 ? (
            <View className="flex-row flex-wrap gap-2">
              {todo.tags.map((item) => (
                <Pressable
                  key={item}
                  accessibilityRole={canEdit ? "button" : undefined}
                  accessibilityLabel={canEdit ? t("tags.remove", { tag: item }) : undefined}
                  disabled={!editable}
                  onPress={() => void onUpdate({ tags: todo.tags.filter((value) => value !== item) })}
                  className="min-h-11 max-w-full flex-row items-center gap-2 rounded-md bg-secondary px-2 active:opacity-75"
                >
                  <Text className="shrink text-sm text-foreground" numberOfLines={1}>#{item}</Text>
                  {canEdit ? <Text className="text-lg text-muted-foreground">×</Text> : null}
                </Pressable>
              ))}
            </View>
          ) : null}
          {canEdit && todo.tags.length < 100 ? (
            <TodoAddField
              label={t("tags.add")}
              value={tagText}
              onChangeText={setTagText}
              onAdd={() => void addTag()}
              maxLength={81}
              editable={editable}
              canAdd={canAddTag}
            />
          ) : null}
        </Animated.View>
      ) : null}
    </>
  );
}

function TodoAddField({ label, value, onChangeText, onAdd, maxLength, editable, canAdd }: {
  label: string;
  value: string;
  onChangeText: (value: string) => void;
  onAdd: () => void;
  maxLength: number;
  editable: boolean;
  canAdd: boolean;
}) {
  const { t } = useT("todos");
  return (
    <View className="flex-row items-center gap-2">
      <TextInput
        value={value}
        onChangeText={onChangeText}
        onSubmitEditing={onAdd}
        accessibilityLabel={label}
        placeholder={label}
        placeholderTextColor={MOBILE_PLACEHOLDER_COLOR}
        className="min-h-11 min-w-0 flex-1 rounded-md border border-border px-3 text-base text-foreground"
        maxLength={maxLength}
        editable={editable}
        returnKeyType="done"
      />
      <Button variant="outline" disabled={!canAdd} accessibilityLabel={label} onPress={onAdd}>
        <Text>{t("common:actions.add")}</Text>
      </Button>
    </View>
  );
}
