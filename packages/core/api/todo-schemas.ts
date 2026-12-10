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
 * accept strings so a backend that grows a value still parses. Recurrence
 * normalizes unsupported values to the neutral default. Optional fields carry
 * defaults so payloads from older backends still parse.
 */
const nullableString = z.union([z.string(), z.null()]).default(null);
const nullableNumber = z.union([z.number(), z.null()]).default(null);

export const TodoAssigneeSchema = z
  .object({
    user_id: z.string().default(""),
    completed_at: nullableString,
    completed_by_type: nullableString,
    completed_by_id: nullableString,
  })
  .loose();

const TodoSubtaskSchema = z
  .object({
    id: z.string().default(""),
    title: z.string().default(""),
    done: z.boolean().default(false),
  })
  .loose();

const RawTodoItemSchema = z
  .object({
    id: z.string().default(""),
    workspace_id: z.string().default(""),
    number: z.number().default(0),
    code: z.string().optional(),
    title: z.string().default(""),
    notes: z.string().default(""),
    status: z.string().default("open"),
    priority: z.string().default("none"),
    due_date: nullableString,
    due_time: nullableString,
    remind_at: nullableString,
    recurrence: z.string().default("none"),
    subtasks: z.array(TodoSubtaskSchema).default([]),
    tags: z.array(z.string()).default([]),
    next_todo: z.unknown().optional(),
    position: z.number().default(0),
    visibility: z.string().default("workspace"),
    assignee_user_id: z.string().default(""),
    assignee_user_ids: z.array(z.string()).optional(),
    assignees: z.array(TodoAssigneeSchema).optional(),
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

export const TodoItemSchema = RawTodoItemSchema.transform(({ code, recurrence, ...fields }) => {
  const raw = {
    ...fields,
    code: code?.trim() ? code : (fields.number > 0 ? `TD-${fields.number}` : ""),
    recurrence:
      recurrence === "daily" || recurrence === "weekdays" || recurrence === "weekly" || recurrence === "monthly"
        ? recurrence
        : "none" as const,
  };
  const isDone = raw.status === "done";
  const synthesizedCompletedAt = isDone ? (raw.completed_at ?? raw.updated_at ?? "") : null;
  const synthesizedCompletedByType = isDone ? raw.completed_by_type : null;
  const synthesizedCompletedById = isDone ? raw.completed_by_id : null;

  if (raw.assignees && raw.assignees.length > 0) {
    const assigneeUserIds =
      raw.assignee_user_ids && raw.assignee_user_ids.length > 0
        ? raw.assignee_user_ids
        : raw.assignees.map((assignee) => assignee.user_id);
    const primaryUserId = raw.assignee_user_id || raw.assignees[0]?.user_id || "";
    return {
      ...raw,
      assignee_user_id: primaryUserId,
      assignee_user_ids: assigneeUserIds,
      assignees: raw.assignees,
    };
  }

  if (raw.assignee_user_ids && raw.assignee_user_ids.length > 0) {
    const primaryUserId = raw.assignee_user_id || raw.assignee_user_ids[0] || "";
    return {
      ...raw,
      assignee_user_id: primaryUserId,
      assignee_user_ids: raw.assignee_user_ids,
      assignees: raw.assignee_user_ids.map((userId) => ({
        user_id: userId,
        completed_at: synthesizedCompletedAt,
        completed_by_type: synthesizedCompletedByType,
        completed_by_id: synthesizedCompletedById,
      })),
    };
  }

  if (raw.assignee_user_id) {
    return {
      ...raw,
      assignee_user_id: raw.assignee_user_id,
      assignee_user_ids: [raw.assignee_user_id],
      assignees: [
        {
          user_id: raw.assignee_user_id,
          completed_at: synthesizedCompletedAt,
          completed_by_type: synthesizedCompletedByType,
          completed_by_id: synthesizedCompletedById,
        },
      ],
    };
  }

  return {
    ...raw,
    assignee_user_id: "",
    assignee_user_ids: [],
    assignees: [],
  };
});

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
