"use client";

import { useId, useRef, useState } from "react";
import { AnimatePresence, motion, useIsPresent } from "motion/react";
import { useReducedMotion } from "@multica/core/appearance";
import type { TodoItem, TodoSubtask, UpdateTodoRequest } from "@multica/core/types";
import { isImeComposing } from "@multica/core/utils";
import { X } from "@multica/ui/icons";
import { Button } from "@multica/ui/components/ui/button";
import { Checkbox } from "@multica/ui/components/ui/checkbox";
import { Input } from "@multica/ui/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@multica/ui/components/ui/select";
import { UI_EASE_IN, UI_EASE_OUT, UI_MOTION_DURATION } from "@multica/ui/lib/motion";
import { cn } from "@multica/ui/lib/utils";
import { useT } from "../i18n";
import { TodoDatePicker } from "./todo-pickers";
import { useTodoRecurrenceItems } from "./todo-shared";

function toLocalDateTime(value: string | null) {
  if (!value) return "";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

function TodoTimeField({ value, label, clearLabel, type, disabled, onChange }: {
  value: string;
  label: string;
  clearLabel: string;
  type: "time" | "datetime-local";
  disabled: boolean;
  onChange: (value: string) => Promise<boolean>;
}) {
  const id = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState(value);

  const save = async (next: string) => {
    if (next === value || disabled) return;
    if (!await onChange(next)) setDraft(value);
  };

  return (
    <div className="space-y-1">
      <label htmlFor={id} className="text-micro font-medium text-muted-foreground">{label}</label>
      <div
        className="flex items-center gap-1"
        onBlur={(event) => {
          const input = inputRef.current;
          if (!input || event.currentTarget.contains(event.relatedTarget) || !input.validity.valid) return;
          void save(input.value);
        }}
      >
        <Input
          ref={inputRef}
          id={id}
          type={type}
          value={draft}
          disabled={disabled}
          className="h-7 w-auto text-caption"
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || isImeComposing(event)) return;
            event.preventDefault();
            event.currentTarget.blur();
          }}
        />
        {value ? (
          <Button type="button" variant="ghost" size="icon-xs" aria-label={clearLabel} disabled={disabled}
            onClick={() => { setDraft(""); void save(""); }}
          >
            <X aria-hidden className="size-3.5" />
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function SubtaskRow({ subtask, disabled, onToggle, onRemove }: {
  subtask: TodoSubtask;
  disabled: boolean;
  onToggle: (done: boolean) => void;
  onRemove: () => void;
}) {
  const { t } = useT("todos");
  const titleId = useId();
  const reduceMotion = useReducedMotion();
  const present = useIsPresent();
  return (
    <motion.li
      inert={!present}
      initial={{ opacity: 0, y: reduceMotion ? 0 : 4 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ height: 0, opacity: 0, overflow: "hidden", transition: { duration: reduceMotion ? 0 : UI_MOTION_DURATION.micro, ease: UI_EASE_IN } }}
      transition={{ duration: reduceMotion ? 0 : UI_MOTION_DURATION.fast, ease: UI_EASE_OUT }}
      className="flex items-center gap-2"
    >
      <label className="flex min-w-0 flex-1 items-center gap-2 text-caption">
        <Checkbox aria-labelledby={titleId} checked={subtask.done} disabled={disabled} onCheckedChange={onToggle} />
        <span id={titleId} className={cn("min-w-0 break-words", subtask.done && "text-muted-foreground line-through")}>
          {subtask.title}
        </span>
      </label>
      <Button type="button" variant="ghost" size="icon-xs" disabled={disabled} onClick={onRemove}
        aria-label={t(($) => $.unified.removeSubtask, { title: subtask.title })}
      >
        <X aria-hidden className="size-3.5" />
      </Button>
    </motion.li>
  );
}

export function TodoDetailsEditor({ todo, pending, onPatch }: {
  todo: TodoItem;
  pending: boolean;
  onPatch: (patch: UpdateTodoRequest) => Promise<boolean>;
}) {
  const { t } = useT("todos");
  const recurrenceItems = useTodoRecurrenceItems();
  const [subtaskDraft, setSubtaskDraft] = useState("");
  const [tagDraft, setTagDraft] = useState("");
  const reminder = toLocalDateTime(todo.remind_at);

  const addSubtask = async () => {
    const title = subtaskDraft.trim();
    if (!title || pending) return;
    if (await onPatch({ subtasks: [...todo.subtasks, { title, done: false }] })) setSubtaskDraft("");
  };

  const addTag = async () => {
    const tag = tagDraft.trim().replace(/^#+/, "").trim();
    if (!tag || pending) return;
    if (todo.tags.includes(tag) || await onPatch({ tags: [...todo.tags, tag] })) setTagDraft("");
  };

  return (
    <>
      <div className="flex flex-wrap items-end gap-x-3 gap-y-2">
        <div className="space-y-1">
          <div className="text-micro font-medium text-muted-foreground">{t(($) => $.edit.due)}</div>
          <TodoDatePicker
            value={todo.due_date}
            isDone={todo.status === "done"}
            disabled={pending}
            ariaLabel={t(($) => $.edit.due)}
            onChange={(next) => void onPatch(next ? { due_date: next } : { clear_due_date: true })}
          />
        </div>
        <TodoTimeField
          key={`time:${todo.due_time ?? ""}`}
          type="time"
          value={todo.due_time ?? ""}
          label={t(($) => $.unified.dueTime)}
          clearLabel={t(($) => $.unified.clearDueTime)}
          disabled={pending}
          onChange={(next) => onPatch(next ? { due_time: next } : { clear_due_time: true })}
        />
        <TodoTimeField
          key={`reminder:${reminder}`}
          type="datetime-local"
          value={reminder}
          label={t(($) => $.unified.reminder)}
          clearLabel={t(($) => $.unified.clearReminder)}
          disabled={pending}
          onChange={(next) => onPatch(next ? { remind_at: new Date(next).toISOString() } : { clear_remind_at: true })}
        />
        <div className="space-y-1">
          <div className="text-micro font-medium text-muted-foreground">{t(($) => $.unified.recurrence)}</div>
          <Select items={recurrenceItems} value={todo.recurrence} disabled={pending}
            onValueChange={(recurrence) => {
              if (recurrence && recurrence !== todo.recurrence) void onPatch({ recurrence });
            }}
          >
            <SelectTrigger size="sm" aria-label={t(($) => $.unified.recurrence)} className="text-caption">
              <SelectValue />
            </SelectTrigger>
            <SelectContent alignItemWithTrigger={false}>
              {recurrenceItems.map(({ value, label }) => <SelectItem key={value} value={value}>{label}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
      </div>
      <div className="grid gap-2 sm:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-1">
          <div className="text-micro font-medium text-muted-foreground">{t(($) => $.unified.subtasks)}</div>
          <ul>
            <AnimatePresence initial={false}>
              {todo.subtasks.map((subtask, index) => (
                <SubtaskRow
                  key={subtask.id || index}
                  subtask={subtask}
                  disabled={pending}
                  onToggle={(done) => void onPatch({ subtasks: todo.subtasks.map((item, i) => i === index ? { ...item, done } : item) })}
                  onRemove={() => void onPatch({ subtasks: todo.subtasks.filter((_, i) => i !== index) })}
                />
              ))}
            </AnimatePresence>
          </ul>
          <Input
            value={subtaskDraft}
            maxLength={300}
            readOnly={pending}
            aria-label={t(($) => $.unified.addSubtask)}
            placeholder={t(($) => $.unified.addSubtask)}
            className="h-7 text-caption"
            onChange={(event) => setSubtaskDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || isImeComposing(event)) return;
              event.preventDefault();
              void addSubtask();
            }}
          />
        </div>
        <div className="flex min-w-0 flex-col gap-1">
          <div className="text-micro font-medium text-muted-foreground">{t(($) => $.unified.tags)}</div>
          {todo.tags.length > 0 ? (
            <div className="flex flex-wrap gap-1">
              {todo.tags.map((tag) => (
                <span key={tag} className="inline-flex max-w-full items-center gap-1 rounded-md bg-muted/60 px-1.5 py-0.5 text-micro text-muted-foreground">
                  <span className="truncate" title={`#${tag}`}>#{tag}</span>
                  <Button type="button" variant="ghost" size="icon-xs" className="size-5 shrink-0" disabled={pending}
                    aria-label={t(($) => $.unified.removeTag, { tag })}
                    onClick={() => void onPatch({ tags: todo.tags.filter((item) => item !== tag) })}
                  >
                    <X aria-hidden className="size-3" />
                  </Button>
                </span>
              ))}
            </div>
          ) : null}
          <Input
            value={tagDraft}
            maxLength={81}
            readOnly={pending}
            aria-label={t(($) => $.unified.addTag)}
            placeholder={t(($) => $.unified.addTag)}
            className="h-7 text-caption"
            onChange={(event) => setTagDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || isImeComposing(event)) return;
              event.preventDefault();
              void addTag();
            }}
          />
        </div>
      </div>
    </>
  );
}
