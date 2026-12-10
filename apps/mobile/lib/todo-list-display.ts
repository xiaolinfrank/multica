import type { ListTodosResponse, TodoItem, TodoPriority, TodoRecurrence } from "@multica/core/types";
import { formatDateOnly } from "@multica/core/issues/date";

export const TODO_RECURRENCES: readonly TodoRecurrence[] = ["none", "daily", "weekdays", "weekly", "monthly"];

export function todoDisplayRecurrence(recurrence: string): TodoRecurrence {
  return TODO_RECURRENCES.find((option) => option === recurrence) ?? "none";
}

export function todoDueLabel(todo: Pick<TodoItem, "due_date" | "due_time">, locale: string): string {
  const date = formatDateOnly(todo.due_date, { month: "short", day: "numeric" }, locale);
  return [date, todo.due_time].filter(Boolean).join(" ");
}

export function todoSubtaskProgress(subtasks: TodoItem["subtasks"]) {
  return {
    completed: subtasks.filter((subtask) => subtask.done).length,
    total: subtasks.length,
  };
}

export const TODO_PRIORITIES: readonly TodoPriority[] = ["urgent", "high", "medium", "low", "none"];

export function todoDisplayPriority(priority: string): TodoPriority {
  return TODO_PRIORITIES.find((knownPriority) => knownPriority === priority) ?? "none";
}

export function uniqueTodosFromPages(pages: readonly ListTodosResponse[] | undefined): TodoItem[] {
  const todos = new Map<string, TodoItem>();
  for (const page of pages ?? []) {
    for (const todo of page.todos) {
      if (!todo.id) continue;
      // Offset shifts can repeat a row. Keep its first position and latest loaded values.
      todos.set(todo.id, todo);
    }
  }
  return [...todos.values()];
}
