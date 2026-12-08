import type { ListTodosResponse, TodoItem, TodoPriority } from "@multica/core/types";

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
