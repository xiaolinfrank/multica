import { useRef, useState } from "react";
import { ActivityIndicator, Alert, FlatList, Platform, Pressable, ScrollView, TextInput, View } from "react-native";
import DateTimePicker, { DateTimePickerAndroid } from "@react-native-community/datetimepicker";
import { Image } from "expo-image";
import { useColorScheme } from "nativewind";
import { useQuery } from "@tanstack/react-query";
import type { MemberWithUser, TodoItem, UpdateTodoRequest } from "@multica/core/types";
import { DueDatePickerBody, type DueDatePickerBodyHandle } from "@/components/issue/pickers/due-date-picker-body";
import { PriorityPickerBody } from "@/components/issue/pickers/priority-picker-body";
import { ProjectPickerBody } from "@/components/issue/pickers/project-picker-body";
import { ActorAvatar } from "@/components/ui/actor-avatar";
import { Button } from "@/components/ui/button";
import { MOBILE_PLACEHOLDER_COLOR } from "@/components/ui/input-tokens";
import { Text } from "@/components/ui/text";
import { projectListOptions } from "@/data/queries/projects";
import { useT } from "@/lib/i18n";
import { TODO_RECURRENCES, todoDisplayPriority, todoDisplayRecurrence } from "@/lib/todo-list-display";
import { THEME } from "@/lib/theme";
import type { TodoAttributes, TodoPickerField, TodoScheduleField } from "./todo-form-fields";
import { TodoRecordState } from "./todo-record-state";

export type TodoPickerContentProps = {
  field: TodoPickerField | TodoScheduleField;
  values: TodoAttributes;
  schedule?: Pick<TodoItem, "due_time" | "remind_at" | "recurrence">;
  wsId: string | null;
  members: MemberWithUser[] | undefined;
  membersLoading: boolean;
  retryMembers?: () => void;
  canMakePrivate: boolean;
  busy?: boolean;
  onCommit: (patch: UpdateTodoRequest) => void;
};

function PickerHeader({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <View className="min-h-14 flex-row items-center justify-between gap-2 px-4 pt-2">
      <Text className="flex-1 text-lg font-semibold text-foreground" accessibilityRole="header">{title}</Text>
      {children}
    </View>
  );
}

function PickerSearch({ placeholder, query, onChange }: {
  placeholder: string;
  query: string;
  onChange: (value: string) => void;
}) {
  return (
    <TextInput
      accessibilityLabel={placeholder}
      placeholder={placeholder}
      placeholderTextColor={MOBILE_PLACEHOLDER_COLOR}
      value={query}
      onChangeText={onChange}
      autoCorrect={false}
      autoCapitalize="none"
      className="mx-4 my-2 rounded-lg bg-secondary px-3 py-2 text-base text-foreground"
    />
  );
}

function AssigneePicker({ values, members, membersLoading, retryMembers, busy, onCommit }: TodoPickerContentProps) {
  const { t } = useT("todos");
  const { colorScheme } = useColorScheme();
  const theme = colorScheme === "dark" ? THEME.dark : THEME.light;
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(values.assigneeUserIds);
  const search = query.trim().toLocaleLowerCase();
  const people = (members ?? [])
    .filter((member) => member.role !== "guest")
    .filter((member) => member.name.toLocaleLowerCase().includes(search) || member.email.toLocaleLowerCase().includes(search))
    .sort((a, b) => a.name.localeCompare(b.name));
  const unchanged = selected.length === values.assigneeUserIds.length && selected.every((id, i) => id === values.assigneeUserIds[i]);

  function saveAssignees() {
    if (unchanged) {
      onCommit({});
      return;
    }
    if (values.visibility === "private") {
      Alert.alert(
        t("picker.change_private_assignees", { defaultValue: "Change visibility?" }),
        t("picker.change_private_assignees_message", { defaultValue: "Changing assignees will make this todo visible in the workspace." }),
        [
          { text: t("common:actions.cancel"), style: "cancel" },
          { text: t("common:actions.continue"), onPress: () => onCommit({ assignee_user_ids: selected, visibility: "workspace" }) },
        ],
      );
      return;
    }
    onCommit({ assignee_user_ids: selected });
  }

  return (
    <>
      <PickerHeader title={t("form.assignees", { defaultValue: "Assignees" })}>
        <Button variant="ghost" disabled={busy || selected.length === 0 || !members} onPress={saveAssignees}>
          <Text>{t("common:actions.done")}</Text>
        </Button>
      </PickerHeader>
      {members ? (
        <>
          <PickerSearch placeholder={t("issues:picker.search_people")} query={query} onChange={setQuery} />
          {selected.length >= 50 ? (
            <Text className="px-4 pb-2 text-sm text-muted-foreground">
              {t("picker.assignee_limit", { defaultValue: "You can select up to 50 assignees." })}
            </Text>
          ) : null}
          <FlatList
            data={people}
            keyExtractor={(member) => member.user_id}
            keyboardShouldPersistTaps="handled"
            automaticallyAdjustKeyboardInsets
            contentContainerClassName="pb-4"
            ListEmptyComponent={<Text className="px-4 py-6 text-center text-muted-foreground">{t("issues:picker.no_matches")}</Text>}
            renderItem={({ item }) => {
              const checked = selected.includes(item.user_id);
              const disabled = busy || (!checked && selected.length >= 50);
              return (
                <Pressable
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked, disabled }}
                  disabled={disabled}
                  onPress={() => setSelected((ids) => checked ? ids.filter((id) => id !== item.user_id) : [...ids, item.user_id])}
                  className="min-h-12 flex-row items-center gap-3 px-4 py-2 active:bg-secondary"
                >
                  <ActorAvatar type="member" id={item.user_id} name={item.name} avatarUrl={item.avatar_url} size={28} />
                  <Text className="flex-1 text-foreground" numberOfLines={1}>{item.name || item.email}</Text>
                  {checked ? <Image source="sf:checkmark" tintColor={theme.primary} style={{ width: 16, height: 16 }} /> : null}
                </Pressable>
              );
            }}
          />
        </>
      ) : <TodoRecordState loading={membersLoading} retry={retryMembers} />}
    </>
  );
}

function ProjectPicker({ wsId, values, onCommit }: TodoPickerContentProps) {
  const { t } = useT("todos");
  const [query, setQuery] = useState("");
  const projects = useQuery(projectListOptions(wsId));
  const project = projects.data?.find((item) => item.id === values.projectId) ?? null;
  return (
    <>
      <PickerHeader title={t("common:fields.project")} />
      {projects.data ? (
        <>
          <PickerSearch placeholder={t("issues:picker.search_projects")} query={query} onChange={setQuery} />
          <ProjectPickerBody value={project} query={query} onChange={(next) => {
            if ((next?.id ?? null) === values.projectId) onCommit({});
            else onCommit(next ? { project_id: next.id } : { clear_project_id: true });
          }} />
        </>
      ) : <TodoRecordState loading={projects.isPending} retry={() => void projects.refetch()} />}
    </>
  );
}

function DueDatePicker({ values, busy, onCommit }: TodoPickerContentProps) {
  const { t } = useT("todos");
  const ref = useRef<DueDatePickerBodyHandle>(null);
  return (
    <>
      <PickerHeader title={t("common:fields.due_date")}>
        {values.dueDate ? (
          <Button variant="ghost" disabled={busy} onPress={() => onCommit({ clear_due_date: true })}>
            <Text className="text-destructive">{t("issues:picker.clear")}</Text>
          </Button>
        ) : null}
        <Button variant="ghost" disabled={busy} onPress={() => {
          const day = ref.current?.getIso();
          if (day) onCommit(day === values.dueDate ? {} : { due_date: day });
        }}>
          <Text>{t("common:actions.done")}</Text>
        </Button>
      </PickerHeader>
      <ScrollView contentContainerClassName="grow pb-4">
        <DueDatePickerBody ref={ref} value={values.dueDate} />
      </ScrollView>
    </>
  );
}

function VisibilityPicker({ values, canMakePrivate, busy, onCommit }: TodoPickerContentProps) {
  const { t } = useT("todos");
  const { colorScheme } = useColorScheme();
  const theme = colorScheme === "dark" ? THEME.dark : THEME.light;
  return (
    <ScrollView contentContainerClassName="pb-4">
      <PickerHeader title={t("form.visibility", { defaultValue: "Visibility" })} />
      {["workspace", "private"].map((option) => {
        const visibility = option === "private" ? "private" : "workspace";
        const selected = values.visibility === visibility;
        const disabled = busy || (visibility === "private" && !selected && !canMakePrivate);
        return (
          <Pressable
            key={visibility}
            accessibilityRole="radio"
            accessibilityState={{ selected, disabled }}
            disabled={disabled}
            onPress={() => onCommit(selected ? {} : { visibility })}
            className="min-h-12 flex-row items-center gap-2 px-4 py-2 active:bg-secondary"
          >
            <Text className={disabled ? "flex-1 text-muted-foreground" : "flex-1 text-foreground"}>
              {visibility === "private"
                ? t("visibility.private", { defaultValue: "Private" })
                : t("visibility.workspace", { defaultValue: "Workspace" })}
            </Text>
            {selected ? <Image source="sf:checkmark" tintColor={theme.primary} style={{ width: 16, height: 16 }} /> : null}
          </Pressable>
        );
      })}
      {!canMakePrivate && values.visibility !== "private" ? (
        <Text className="px-4 py-2 text-sm text-muted-foreground">
          {t("picker.private_requires_self", { defaultValue: "You can make a todo private when you created it and are its sole assignee." })}
        </Text>
      ) : null}
    </ScrollView>
  );
}

function ScheduleTimePicker({ field, schedule, busy, onCommit }: TodoPickerContentProps) {
  const { t, i18n } = useT("todos");
  const { colorScheme } = useColorScheme();
  const isReminder = field === "reminder";
  const current = (isReminder ? schedule?.remind_at : schedule?.due_time) ?? null;
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const [value, setValue] = useState(() => {
    const now = new Date();
    if (isReminder && current) {
      const reminder = new Date(current);
      if (Number.isFinite(reminder.getTime())) return reminder;
    }
    if (!isReminder && current && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(current)) {
      const [hours, minutes] = current.split(":").map(Number);
      return new Date(2000, 0, 1, hours, minutes);
    }
    now.setSeconds(0, 0);
    return now;
  });

  function save() {
    if (isReminder) {
      const iso = value.toISOString();
      onCommit(current && new Date(current).getTime() === value.getTime() ? {} : { remind_at: iso });
      return;
    }
    const time = `${String(value.getHours()).padStart(2, "0")}:${String(value.getMinutes()).padStart(2, "0")}`;
    onCommit(time === current ? {} : { due_time: time });
  }

  function openAndroidPicker(mode: "date" | "time") {
    DateTimePickerAndroid.open({ value, mode, onValueChange: (_event, date) => setValue(date) });
  }

  return (
    <>
      <PickerHeader title={isReminder ? t("schedule.reminder") : t("schedule.due_time")}>
        {current ? (
          <Button variant="ghost" disabled={busy} onPress={() => onCommit(isReminder ? { clear_remind_at: true } : { clear_due_time: true })}>
            <Text className="text-destructive">{t("issues:picker.clear")}</Text>
          </Button>
        ) : null}
        <Button variant="ghost" disabled={busy} onPress={save}><Text>{t("common:actions.done")}</Text></Button>
      </PickerHeader>
      <View className="items-center gap-2 px-4 py-2">
        {Platform.OS === "android" ? (
          <>
            {isReminder ? (
              <Button variant="outline" onPress={() => openAndroidPicker("date")}>
                <Text>{value.toLocaleDateString(locale, { dateStyle: "medium" })}</Text>
              </Button>
            ) : null}
            <Button variant="outline" onPress={() => openAndroidPicker("time")}>
              <Text>{value.toLocaleTimeString(locale, { timeStyle: "short" })}</Text>
            </Button>
          </>
        ) : (
          <DateTimePicker
            mode={isReminder ? "datetime" : "time"}
            value={value}
            display="spinner"
            locale={locale}
            themeVariant={colorScheme === "dark" ? "dark" : "light"}
            onValueChange={(_event, date) => setValue(date)}
          />
        )}
      </View>
    </>
  );
}

function RecurrencePicker({ schedule, busy, onCommit }: TodoPickerContentProps) {
  const { t } = useT("todos");
  const current = todoDisplayRecurrence(schedule?.recurrence ?? "none");
  return (
    <ScrollView contentContainerClassName="pb-4">
      <PickerHeader title={t("schedule.recurrence")} />
      {TODO_RECURRENCES.map((recurrence) => (
        <Pressable
          key={recurrence}
          accessibilityRole="radio"
          accessibilityState={{ selected: recurrence === current, disabled: busy }}
          disabled={busy}
          onPress={() => onCommit(recurrence === current ? {} : { recurrence })}
          className="min-h-12 flex-row items-center justify-between gap-2 px-4 py-2 active:bg-secondary"
        >
          <Text className="text-foreground">{t(`recurrence.${recurrence}`)}</Text>
          {recurrence === current ? <Text accessible={false} className="text-primary">✓</Text> : null}
        </Pressable>
      ))}
    </ScrollView>
  );
}

export function TodoPickerContent(props: TodoPickerContentProps) {
  const { t } = useT("todos");
  let body;
  switch (props.field) {
    case "assignee":
      body = <AssigneePicker {...props} />;
      break;
    case "project":
      body = <ProjectPicker {...props} />;
      break;
    case "due-date":
      body = <DueDatePicker {...props} />;
      break;
    case "due-time":
    case "reminder":
      body = <ScheduleTimePicker {...props} />;
      break;
    case "recurrence":
      body = <RecurrencePicker {...props} />;
      break;
    case "visibility":
      body = <VisibilityPicker {...props} />;
      break;
    case "priority":
      body = (
        <PriorityPickerBody
          value={todoDisplayPriority(props.values.priority)}
          onChange={(priority) => props.onCommit(priority === props.values.priority ? {} : { priority })}
        />
      );
      break;
  }
  return (
    <View className="flex-1 bg-background">
      <View className="flex-1" pointerEvents={props.busy ? "none" : "auto"} accessibilityElementsHidden={props.busy} importantForAccessibility={props.busy ? "no-hide-descendants" : "auto"}>
        {body}
      </View>
      {props.busy ? (
        <View className="absolute inset-0 items-center justify-center bg-background/75">
          <ActivityIndicator accessibilityLabel={t("common:states.saving")} />
        </View>
      ) : null}
    </View>
  );
}
