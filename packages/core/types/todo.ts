/**
 * Workspace-shared team todos: a lightweight "until it is ticked off"
 * responsibility ledger for human-to-human and agent-to-human asks.
 *
 * The domain boundary is deliberate: a todo's assignee is always a human
 * member. Work handed to an agent still goes through an issue (promote) or an
 * `@agent` comment, so there is exactly one agent dispatch mechanism.
 */
import type { Issue } from "./issue";

export type TodoStatus = "open" | "done" | "cancelled";

export type TodoPriority = "none" | "low" | "medium" | "high" | "urgent";

export type TodoVisibility = "workspace" | "private";

export type TodoRecurrence = "none" | "daily" | "weekdays" | "weekly" | "monthly";

export interface TodoSubtask {
  id: string;
  title: string;
  done: boolean;
}

export type TodoSourceType =
  | "manual"
  | "comment_mention"
  | "issue_action"
  | "meeting"
  | "chat"
  | "agent_cli";

/** The four quick-view tabs of the Todos page. */
export type TodoViewPreset = "my" | "assigned_by_me" | "from_agents" | "all";

/** Who created the todo. Agents and members are the only sources. */
export type TodoCreatorType = "member" | "agent";

/** How the list is grouped in the Todos page. */
export type TodoGrouping = "none" | "assignee" | "due_date";

export interface TodoAssignee {
  user_id: string;
  completed_at: string | null;
  completed_by_type: TodoCreatorType | null;
  completed_by_id: string | null;
}

export interface TodoCompletionOptions {
  assignee_user_id?: string;
  all?: boolean;
}

export interface TodoItem {
  id: string;
  workspace_id: string;
  number: number;
  code: string;
  title: string;
  notes: string;
  status: TodoStatus;
  priority: TodoPriority;
  /** `YYYY-MM-DD`, or null when the todo has no deadline. */
  due_date: string | null;
  /** `HH:mm`, or null when no time is set. */
  due_time: string | null;
  /** An ISO-8601 timestamp, or null when no reminder is set. */
  remind_at: string | null;
  recurrence: TodoRecurrence;
  subtasks: TodoSubtask[];
  tags: string[];
  position: number;
  visibility: TodoVisibility;
  /** Always a human member; primary/first assignee kept in sync with `assignees[0]`. */
  assignee_user_id: string;
  /** Ordered list of assigned human member ids. */
  assignee_user_ids: string[];
  /** Per-assignee completion rows for multi-assignee sign-off. */
  assignees: TodoAssignee[];
  creator_type: TodoCreatorType;
  creator_id: string;
  source_task_id: string | null;
  completed_by_type: TodoCreatorType | null;
  completed_by_id: string | null;
  completed_at: string | null;
  source_type: TodoSourceType;
  project_id: string | null;
  module_id: string | null;
  module_title: string | null;
  /**
   * The project whose access rules gate the todo: derived from the linked
   * issue, module, work item, cockpit node, or the todo's own project.
   */
  effective_project_id: string | null;
  linked_issue_id: string | null;
  linked_issue_identifier: string | null;
  linked_issue_title: string | null;
  source_comment_id: string | null;
  linked_meeting_id: string | null;
  linked_work_item_id: string | null;
  linked_work_item_code: string | null;
  linked_work_item_name: string | null;
  linked_cockpit_node_id: string | null;
  linked_cockpit_node_code: string | null;
  linked_cockpit_node_name: string | null;
  /** 1-based depth in the project cockpit tree (1=L1, 2=L2, 3=L3, 4=L4...). */
  linked_cockpit_node_level: number | null;
  promoted_issue_id: string | null;
  promoted_issue_identifier: string | null;
  promoted_issue_title: string | null;
  revision: number;
  created_at: string;
  updated_at: string;
}

/** Counts that drive the page's tab badges and the Work panel badge. */
export interface TodoSummary {
  my_open: number;
  my_overdue: number;
  from_agents_open: number;
  assigned_by_me_open: number;
  workspace_open: number;
}

export interface ListTodosResponse {
  todos: TodoItem[];
  /** Everything matching the filters, not just this page. */
  total: number;
  has_more: boolean;
  counts: TodoSummary;
}

export interface ListTodosParams {
  view?: TodoViewPreset;
  /** Defaults to `open` on the server. */
  status?: TodoStatus | "all";
  /** A user id, or `me`. */
  assignee_user_id?: string;
  creator_type?: TodoCreatorType;
  /** A user or agent id, or `me`. */
  creator_id?: string;
  project_id?: string;
  module_id?: string;
  /** A UUID, or an issue identifier such as `BIO-1157`. */
  linked_issue_id?: string;
  /** A UUID, or a cockpit node code such as `01.02.01`. */
  linked_work_item_id?: string;
  /** A UUID, or a cockpit node code at any level (`01`, `01.02`, `01.02.01`, ...). */
  linked_cockpit_node_id?: string;
  source_comment_id?: string;
  source_type?: TodoSourceType;
  priority?: TodoPriority;
  visibility?: TodoVisibility | "all";
  tag?: string;
  q?: string;
  /** Server default 50, ceiling 200. */
  limit?: number;
  offset?: number;
}

export interface CreateTodoRequest {
  title: string;
  notes?: string;
  /** Humans default to themselves; agents must name the assignee. */
  assignee_user_id?: string;
  /** Ordered list of human assignees (1 to 50). */
  assignee_user_ids?: string[];
  priority?: TodoPriority;
  due_date?: string;
  due_time?: string;
  remind_at?: string;
  recurrence?: TodoRecurrence;
  subtasks?: Array<{ id?: string; title: string; done?: boolean }>;
  tags?: string[];
  visibility?: TodoVisibility;
  project_id?: string;
  module_id?: string;
  linked_issue_id?: string;
  source_comment_id?: string;
  linked_meeting_id?: string;
  linked_work_item_id?: string;
  linked_cockpit_node_id?: string;
  source_type?: TodoSourceType;
  idempotency_key?: string;
}

export interface UpdateTodoRequest {
  title?: string;
  notes?: string;
  priority?: TodoPriority;
  due_date?: string;
  clear_due_date?: boolean;
  due_time?: string;
  clear_due_time?: boolean;
  remind_at?: string;
  clear_remind_at?: boolean;
  recurrence?: TodoRecurrence;
  subtasks?: Array<{ id?: string; title: string; done?: boolean }>;
  tags?: string[];
  assignee_user_id?: string;
  assignee_user_ids?: string[];
  visibility?: TodoVisibility;
  project_id?: string;
  clear_project_id?: boolean;
  module_id?: string;
  clear_module_id?: boolean;
  linked_issue_id?: string;
  clear_linked_issue_id?: boolean;
  linked_work_item_id?: string;
  clear_linked_work_item_id?: boolean;
  linked_cockpit_node_id?: string;
  clear_linked_cockpit_node_id?: boolean;
  position?: number;
  expected_revision?: number;
}

export interface PromoteTodoRequest {
  project_id?: string;
  module_id?: string;
  work_item_id?: string;
  assignee_type?: string;
  assignee_id?: string;
  status?: string;
  priority?: string;
  /** Mark the source todo done once the issue exists. */
  mark_done?: boolean;
}

export interface PromoteTodoResponse {
  todo: TodoItem;
  /**
   * The created issue, narrowed to the fields callers need to link to it. The
   * server sends the full issue; reading only the identity keeps a promote
   * response from failing as a whole over an unrelated field.
   */
  issue: Pick<Issue, "id" | "identifier" | "title">;
}

export interface ReorderTodosRequest {
  items: Array<{ id: string; position: number }>;
}

/** The empty todo a malformed response degrades to (see `todo-schemas`). */
export const EMPTY_TODO: TodoItem = {
  id: "",
  workspace_id: "",
  number: 0,
  code: "",
  title: "",
  notes: "",
  status: "open",
  priority: "none",
  due_date: null,
  due_time: null,
  remind_at: null,
  recurrence: "none",
  subtasks: [],
  tags: [],
  position: 0,
  visibility: "workspace",
  assignee_user_id: "",
  assignee_user_ids: [],
  assignees: [],
  creator_type: "member",
  creator_id: "",
  source_task_id: null,
  completed_by_type: null,
  completed_by_id: null,
  completed_at: null,
  source_type: "manual",
  project_id: null,
  module_id: null,
  module_title: null,
  effective_project_id: null,
  linked_issue_id: null,
  linked_issue_identifier: null,
  linked_issue_title: null,
  source_comment_id: null,
  linked_meeting_id: null,
  linked_work_item_id: null,
  linked_work_item_code: null,
  linked_work_item_name: null,
  linked_cockpit_node_id: null,
  linked_cockpit_node_code: null,
  linked_cockpit_node_name: null,
  linked_cockpit_node_level: null,
  promoted_issue_id: null,
  promoted_issue_identifier: null,
  promoted_issue_title: null,
  revision: 1,
  created_at: "",
  updated_at: "",
};

export const EMPTY_TODO_SUMMARY: TodoSummary = {
  my_open: 0,
  my_overdue: 0,
  from_agents_open: 0,
  assigned_by_me_open: 0,
  workspace_open: 0,
};

export const EMPTY_TODO_LIST: ListTodosResponse = {
  todos: [],
  total: 0,
  has_more: false,
  counts: EMPTY_TODO_SUMMARY,
};
