import { z } from "zod";

import {
  EMPTY_TODO,
  EMPTY_TODO_LIST,
  EMPTY_TODO_SUMMARY,
  type ListTodosResponse,
  type TodoItem,
  type TodoSummary,
} from "../types/todo";

/**
 * Lenient schemas for `/api/todos` (see `parseWithFallback`). Enum-like fields
 * stay `z.string()` so a backend that grows a value still parses; the UI treats
 * anything it does not recognize as the neutral default. Optional fields carry
 * defaults so an older backend's omission degrades instead of throwing.
 */
const nullableString = z.union([z.string(), z.null()]).default(null);
const nullableNumber = z.union([z.number(), z.null()]).default(null);

export const TodoItemSchema = z
  .object({
    id: z.string().default(""),
    workspace_id: z.string().default(""),
    title: z.string().default(""),
    notes: z.string().default(""),
    status: z.string().default("open"),
    priority: z.string().default("none"),
    due_date: nullableString,
    position: z.number().default(0),
    visibility: z.string().default("workspace"),
    assignee_user_id: z.string().default(""),
    creator_type: z.string().default("member"),
    creator_id: z.string().default(""),
    source_task_id: nullableString,
    completed_by_type: nullableString,
    completed_by_id: nullableString,
    completed_at: nullableString,
    source_type: z.string().default("manual"),
    project_id: nullableString,
    module_id: nullableString,
    module_title: nullableString,
    effective_project_id: nullableString,
    linked_issue_id: nullableString,
    linked_issue_identifier: nullableString,
    linked_issue_title: nullableString,
    source_comment_id: nullableString,
    linked_meeting_id: nullableString,
    linked_work_item_id: nullableString,
    linked_work_item_code: nullableString,
    linked_work_item_name: nullableString,
    linked_cockpit_node_id: nullableString,
    linked_cockpit_node_code: nullableString,
    linked_cockpit_node_name: nullableString,
    linked_cockpit_node_level: nullableNumber,
    promoted_issue_id: nullableString,
    promoted_issue_identifier: nullableString,
    promoted_issue_title: nullableString,
    revision: z.number().default(1),
    created_at: z.string().default(""),
    updated_at: z.string().default(""),
  })
  .loose();

export const TodoSummarySchema = z
  .object({
    my_open: z.number().default(0),
    my_overdue: z.number().default(0),
    from_agents_open: z.number().default(0),
    assigned_by_me_open: z.number().default(0),
    workspace_open: z.number().default(0),
  })
  .loose();

/**
 * `z.loose()` puts an index signature on the inferred type, which a plain
 * interface does not structurally satisfy. The fallbacks are the same values,
 * cast at this one boundary.
 */
const todoFallback = { ...EMPTY_TODO } as z.infer<typeof TodoItemSchema>;
const summaryFallback = { ...EMPTY_TODO_SUMMARY } as z.infer<typeof TodoSummarySchema>;

export const ListTodosResponseSchema = z
  .object({
    todos: z.array(TodoItemSchema).default([]),
    total: z.number().default(0),
    has_more: z.boolean().default(false),
    counts: TodoSummarySchema.default(() => summaryFallback),
  })
  .loose();

export const PromoteTodoResponseSchema = z
  .object({
    todo: TodoItemSchema.default(() => todoFallback),
    issue: z
      .object({
        id: z.string().default(""),
        identifier: z.string().default(""),
        title: z.string().default(""),
      })
      .loose(),
  })
  .loose();

export type ParsedTodoItem = z.infer<typeof TodoItemSchema>;
export type ParsedTodoSummary = z.infer<typeof TodoSummarySchema>;
export type ParsedListTodosResponse = z.infer<typeof ListTodosResponseSchema>;

// Re-exported for callers that need the typed fallbacks next to the schemas.
export { EMPTY_TODO, EMPTY_TODO_LIST, EMPTY_TODO_SUMMARY };
export type { ListTodosResponse, TodoItem, TodoSummary };
