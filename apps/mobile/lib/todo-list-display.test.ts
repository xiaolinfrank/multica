// @vitest-environment node
import { EMPTY_TODO, EMPTY_TODO_LIST } from "@multica/core/api/todo-schemas";
import { expect, it } from "vitest";
import { todoDisplayPriority, todoDisplayRecurrence, todoDueLabel, todoSubtaskProgress, uniqueTodosFromPages } from "./todo-list-display";

it("displays known recurrence and falls back for values introduced by a newer server", () => {
  expect(todoDisplayRecurrence("weekdays")).toBe("weekdays");
  expect(todoDisplayRecurrence("yearly")).toBe("none");
});

it("adds due time without changing the calendar date or requiring a date", () => {
  expect(todoDueLabel({ due_date: "2026-12-12", due_time: "15:00" }, "en-US")).toBe("Dec 12 15:00");
  expect(todoDueLabel({ due_date: "2026-12-12", due_time: null }, "en-US")).toBe("Dec 12");
  expect(todoDueLabel({ due_date: null, due_time: "15:00" }, "en-US")).toBe("15:00");
  expect(todoDueLabel(EMPTY_TODO, "en-US")).toBe("");
});

it("counts completed subtasks independently of assignee sign-off", () => {
  expect(todoSubtaskProgress([])).toEqual({ completed: 0, total: 0 });
  expect(todoSubtaskProgress([
    { id: "s1", title: "Read", done: true },
    { id: "s2", title: "Reply", done: false },
  ])).toEqual({ completed: 1, total: 2 });
});

it("uses neutral priority for values introduced by a newer server", () => {
  expect(todoDisplayPriority("critical")).toBe("none");
  expect(todoDisplayPriority("high")).toBe("high");
});

it("keeps one row per todo when offset pages overlap", () => {
  const first = { ...EMPTY_TODO, id: "first" };
  const repeated = { ...EMPTY_TODO, id: "repeated", title: "Previous title" };
  const updated = { ...repeated, title: "Updated title" };
  const last = { ...EMPTY_TODO, id: "last" };
  const pages = [
    { ...EMPTY_TODO_LIST, todos: [first, repeated], has_more: true, total: 8 },
    { ...EMPTY_TODO_LIST, todos: [updated, last], has_more: true, total: 8 },
  ];

  expect(uniqueTodosFromPages(pages)).toEqual([first, updated, last]);
  expect(pages[0]).toMatchObject({ todos: [first, repeated], has_more: true, total: 8 });
});

it("omits rows without an identifier", () => {
  expect(uniqueTodosFromPages([{ ...EMPTY_TODO_LIST, todos: [EMPTY_TODO], total: 1 }])).toEqual([]);
});
