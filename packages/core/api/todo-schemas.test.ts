// @vitest-environment node
import { describe, expect, it } from "vitest";
import { parseWithFallback } from "./schema";
import {
  EMPTY_TODO,
  EMPTY_TODO_LIST,
  EMPTY_TODO_SUMMARY,
  ListTodosResponseSchema,
  PromoteTodoResponseSchema,
  TodoItemSchema,
  TodoSummarySchema,
} from "./todo-schemas";

const TODO = {
  id: "todo-1",
  workspace_id: "ws-1",
  title: "Confirm CRO quote ceiling",
  notes: "Comparison sheet in the comment attachment",
  status: "open",
  priority: "high",
  due_date: "2026-12-01",
  position: 1000,
  visibility: "workspace",
  assignee_user_id: "user-2",
  creator_type: "agent",
  creator_id: "agent-1",
  source_task_id: "task-1",
  completed_by_type: null,
  completed_by_id: null,
  completed_at: null,
  source_type: "agent_cli",
  project_id: "project-1",
  module_id: "module-1",
  module_title: "Phase 1 Protocol",
  effective_project_id: "project-1",
  linked_issue_id: "issue-1",
  linked_issue_identifier: "BIO-1157",
  linked_issue_title: "CRO selection review",
  source_comment_id: "comment-1",
  linked_meeting_id: null,
  linked_work_item_id: "node-l3-1",
  linked_work_item_code: "01.02.01",
  linked_work_item_name: "Draft protocol",
  linked_cockpit_node_id: "node-l2-1",
  linked_cockpit_node_code: "01.02",
  linked_cockpit_node_name: "Clinical Operations",
  linked_cockpit_node_level: 2,
  promoted_issue_id: null,
  promoted_issue_identifier: null,
  promoted_issue_title: null,
  revision: 1,
  created_at: "2026-11-29T09:00:00Z",
  updated_at: "2026-11-29T09:00:00Z",
};

describe("TodoItemSchema", () => {
  it("parses a full todo", () => {
    const parsed = parseWithFallback(TODO, TodoItemSchema, EMPTY_TODO, { endpoint: "test" });
    expect(parsed.id).toBe("todo-1");
    expect(parsed.linked_issue_identifier).toBe("BIO-1157");
    expect(parsed.creator_type).toBe("agent");
    expect(parsed.due_date).toBe("2026-12-01");
  });

  it("parses unified todo fields and preserves the recurring completion payload", () => {
    const nextTodo = { id: "todo-2", number: 13, code: "TD-13" };
    const fields = {
      number: 12,
      code: "TD-12",
      due_time: "14:30",
      remind_at: "2026-12-01T06:15:00Z",
      recurrence: "weekly",
      subtasks: [{ id: "subtask-1", title: "Check the quote", done: true, future_field: "keep" }],
      tags: ["procurement", "review"],
      next_todo: nextTodo,
    };
    const parsed = parseWithFallback({ ...TODO, ...fields }, TodoItemSchema, EMPTY_TODO, { endpoint: "test" });
    expect(parsed).toMatchObject(fields);
    expect(TodoItemSchema.parse({ ...TODO, next_todo: "future-shape" })).toMatchObject({
      id: TODO.id,
      next_todo: "future-shape",
    });
  });

  it("derives a missing or blank code and defaults partial subtasks", () => {
    expect(TodoItemSchema.parse({ ...TODO, number: 12 }).code).toBe("TD-12");
    expect(TodoItemSchema.parse({ ...TODO, number: 12, code: "  " }).code).toBe("TD-12");
    expect(TodoItemSchema.parse({ ...TODO, number: 12, code: "custom" }).code).toBe("custom");
    expect(TodoItemSchema.parse({ ...TODO, subtasks: [{}] }).subtasks).toEqual([
      { id: "", title: "", done: false },
    ]);
  });

  it("normalizes an unsupported recurrence without discarding the todo", () => {
    expect(TodoItemSchema.parse({ ...TODO, recurrence: "yearly" })).toMatchObject({
      id: TODO.id,
      recurrence: "none",
    });
  });

  it("keeps an unknown enum value parseable instead of failing the row", () => {
    const parsed = parseWithFallback(
      { ...TODO, status: "archived", priority: "someday" },
      TodoItemSchema,
      EMPTY_TODO,
      { endpoint: "test" },
    );
    // Lenient on purpose: a backend value this client has not learned yet must
    // not blank the row. The UI renders it as its neutral default.
    expect(parsed.status).toBe("archived");
    expect(parsed.priority).toBe("someday");
    expect(parsed.id).toBe("todo-1");
  });

  it("defaults the optional fields an older backend omits", () => {
    const { notes, due_date, project_id, effective_project_id, revision, linked_issue_id, ...minimal } = TODO;
    const parsed = parseWithFallback(minimal, TodoItemSchema, EMPTY_TODO, { endpoint: "test" });
    expect(notes).toBeDefined();
    expect(due_date).toBeDefined();
    expect(project_id).toBeDefined();
    expect(effective_project_id).toBeDefined();
    expect(revision).toBeDefined();
    expect(linked_issue_id).toBeDefined();
    expect(parsed.notes).toBe("");
    expect(parsed.due_date).toBeNull();
    expect(parsed.effective_project_id).toBeNull();
    expect(parsed.revision).toBe(1);
    expect(parsed).toMatchObject({
      number: 0,
      code: "",
      due_time: null,
      remind_at: null,
      recurrence: "none",
      subtasks: [],
      tags: [],
    });
    expect(parsed).not.toHaveProperty("next_todo");
  });

  it("falls back when the payload is not an object", () => {
    const parsed = parseWithFallback("nope", TodoItemSchema, EMPTY_TODO, { endpoint: "test" });
    expect(parsed).toEqual(EMPTY_TODO);
  });

  it("parses multi-assignee payloads with per-assignee completion state", () => {
    const parsed = parseWithFallback(
      {
        ...TODO,
        assignee_user_id: "",
        assignees: [
          {
            user_id: "user-2",
            completed_at: "2026-11-30T10:00:00Z",
            completed_by_type: "member",
            completed_by_id: "user-2",
          },
          {
            user_id: "user-3",
            completed_at: null,
            completed_by_type: null,
            completed_by_id: null,
          },
        ],
      },
      TodoItemSchema,
      EMPTY_TODO,
      { endpoint: "test" },
    );
    expect(parsed.assignee_user_id).toBe("user-2");
    expect(parsed.assignee_user_ids).toEqual(["user-2", "user-3"]);
    expect(parsed.assignees).toHaveLength(2);
    expect(parsed.assignees[0]?.completed_at).toBe("2026-11-30T10:00:00Z");
    expect(parsed.assignees[1]?.completed_at).toBeNull();
  });

  it("synthesizes assignee_user_ids and assignees from legacy assignee_user_id", () => {
    const openParsed = parseWithFallback(TODO, TodoItemSchema, EMPTY_TODO, { endpoint: "test" });
    expect(openParsed.assignee_user_ids).toEqual(["user-2"]);
    expect(openParsed.assignees).toEqual([
      {
        user_id: "user-2",
        completed_at: null,
        completed_by_type: null,
        completed_by_id: null,
      },
    ]);

    const doneParsed = parseWithFallback(
      {
        ...TODO,
        status: "done",
        completed_at: "2026-11-30T12:00:00Z",
        completed_by_type: "member",
        completed_by_id: "user-2",
      },
      TodoItemSchema,
      EMPTY_TODO,
      { endpoint: "test" },
    );
    expect(doneParsed.assignee_user_ids).toEqual(["user-2"]);
    expect(doneParsed.assignees).toEqual([
      {
        user_id: "user-2",
        completed_at: "2026-11-30T12:00:00Z",
        completed_by_type: "member",
        completed_by_id: "user-2",
      },
    ]);
  });

  it("synthesizes assignees when only assignee_user_ids is provided", () => {
    const parsed = parseWithFallback(
      {
        ...TODO,
        assignee_user_id: "",
        assignee_user_ids: ["user-2", "user-3"],
        status: "open",
      },
      TodoItemSchema,
      EMPTY_TODO,
      { endpoint: "test" },
    );
    expect(parsed.assignee_user_id).toBe("user-2");
    expect(parsed.assignee_user_ids).toEqual(["user-2", "user-3"]);
    expect(parsed.assignees).toEqual([
      { user_id: "user-2", completed_at: null, completed_by_type: null, completed_by_id: null },
      { user_id: "user-3", completed_at: null, completed_by_type: null, completed_by_id: null },
    ]);
  });

  it("falls back when assignees array has a malformed non-array value", () => {
    const parsed = parseWithFallback(
      { ...TODO, assignees: "not-an-array" },
      TodoItemSchema,
      EMPTY_TODO,
      { endpoint: "test" },
    );
    expect(parsed).toEqual(EMPTY_TODO);
  });
});

describe("TodoSummarySchema", () => {
  it("fills missing counters with zero", () => {
    const parsed = parseWithFallback({ my_open: 3 }, TodoSummarySchema, EMPTY_TODO_SUMMARY, { endpoint: "test" });
    expect(parsed).toMatchObject({ my_open: 3, my_overdue: 0, from_agents_open: 0, assigned_by_me_open: 0, workspace_open: 0 });
  });
});

describe("ListTodosResponseSchema", () => {
  it("parses the list envelope", () => {
    const parsed = parseWithFallback(
      { todos: [TODO], total: 12, has_more: true, counts: { my_open: 4 } },
      ListTodosResponseSchema,
      EMPTY_TODO_LIST,
      { endpoint: "test" },
    );
    expect(parsed.todos).toHaveLength(1);
    expect(parsed.total).toBe(12);
    expect(parsed.has_more).toBe(true);
    expect(parsed.counts.my_open).toBe(4);
    expect(parsed.counts.workspace_open).toBe(0);
  });

  it("falls back to an empty page for a malformed envelope", () => {
    const parsed = parseWithFallback({ todos: "nope" }, ListTodosResponseSchema, EMPTY_TODO_LIST, { endpoint: "test" });
    expect(parsed).toEqual(EMPTY_TODO_LIST);
  });
});

describe("PromoteTodoResponseSchema", () => {
  it("parses the todo and the promoted issue identity", () => {
    const parsed = parseWithFallback(
      { todo: { ...TODO, status: "done" }, issue: { id: "issue-9", identifier: "BIO-1200", title: "New issue" } },
      PromoteTodoResponseSchema,
      { todo: EMPTY_TODO, issue: { id: "", identifier: "", title: "" } },
      { endpoint: "test" },
    );
    expect(parsed.todo.status).toBe("done");
    expect(parsed.issue.identifier).toBe("BIO-1200");
  });
});
