// @vitest-environment node
import { EMPTY_TODO, EMPTY_TODO_LIST } from "@multica/core/api/todo-schemas";
import { expect, it } from "vitest";
import { todoDisplayPriority, uniqueTodosFromPages } from "./todo-list-display";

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
