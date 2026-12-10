import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { EMPTY_TODO } from "@multica/core/api/todo-schemas";
import { WorkspaceSlugProvider } from "@multica/core/paths";
import { workspaceKeys } from "@multica/core/workspace/queries";
import { useTodoViewStore } from "@multica/core/todos";
import { copyText } from "@multica/ui/lib/clipboard";
import type { TodoItem, UpdateTodoRequest } from "@multica/core/types";
import { renderWithI18n } from "../test/i18n";
import { NavigationProvider, type NavigationAdapter } from "../navigation";
import {
  canCompleteTodo,
  canToggleAssignee,
  getTodoAssigneeIds,
  getTodoProgress,
  isTodoCheckedForViewer,
  isTodoIndeterminateForViewer,
} from "./todo-shared";
import { TodosPage } from "./todos-page";

const ME = "user-1";
const COLLEAGUE = "user-2";
const THIRD = "user-3";

const todo = (overrides: Partial<TodoItem> = {}): TodoItem => {
  const status = overrides.status ?? "open";
  const primaryAssigneeId =
    overrides.assignee_user_id ??
    overrides.assignee_user_ids?.[0] ??
    overrides.assignees?.[0]?.user_id ??
    ME;
  const assignees =
    overrides.assignees ??
    (overrides.assignee_user_ids ?? [primaryAssigneeId]).map((userId) => ({
      user_id: userId,
      completed_at: status === "done" ? (overrides.completed_at ?? "2026-11-30T00:00:00Z") : null,
      completed_by_type: status === "done" ? (overrides.completed_by_type ?? "member") : null,
      completed_by_id: status === "done" ? (overrides.completed_by_id ?? userId) : null,
    }));
  const assigneeUserIds =
    overrides.assignee_user_ids ?? assignees.map((assignee) => assignee.user_id);
  return {
    ...EMPTY_TODO,
    id: "todo-1",
    workspace_id: "ws-1",
    title: "Confirm CRO quote ceiling",
    notes: "",
    status,
    priority: "high",
    due_date: null,
    position: 1000,
    visibility: "workspace",
    creator_type: "member",
    creator_id: ME,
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
    created_at: "2026-11-29T09:00:00Z",
    updated_at: "2026-11-29T09:00:00Z",
    ...overrides,
    assignee_user_id: primaryAssigneeId,
    assignee_user_ids: assigneeUserIds,
    assignees,
  };
};

const SUMMARY = {
  my_open: 3,
  my_overdue: 1,
  from_agents_open: 2,
  assigned_by_me_open: 4,
  workspace_open: 9,
};

const apiMock = vi.hoisted(() => ({
  getBaseUrl: () => "http://localhost",
  listTodos: vi.fn(),
  getTodoSummary: vi.fn(),
  getTodo: vi.fn(),
  createTodo: vi.fn(),
  updateTodo: vi.fn(),
  completeTodo: vi.fn(),
  reopenTodo: vi.fn(),
  reorderTodos: vi.fn(),
  promoteTodo: vi.fn(),
  deleteTodo: vi.fn(),
  listProjects: vi.fn(),
  listModules: vi.fn(),
  getCockpitPlan: vi.fn(),
  listMembers: vi.fn(),
  listAgents: vi.fn(),
  listIssues: vi.fn(),
  searchIssues: vi.fn(),
}));

vi.mock("@multica/ui/lib/clipboard", () => ({ copyText: vi.fn(async () => true) }));

vi.mock("@multica/core/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@multica/core/api")>()),
  api: apiMock,
}));

vi.mock("@multica/core/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@multica/core/hooks")>()),
  useWorkspaceId: () => "ws-1",
}));

vi.mock("@multica/core/auth", async (importOriginal) => {
  const state = { user: { id: "user-1" } };
  return {
    ...(await importOriginal<typeof import("@multica/core/auth")>()),
    useAuthStore: Object.assign(
      (selector: (s: typeof state) => unknown) => selector(state),
      { getState: () => state },
    ),
  };
});

const nav: NavigationAdapter = {
  push: vi.fn(),
  replace: vi.fn(),
  back: vi.fn(),
  pathname: "/acme/todos",
  searchParams: new URLSearchParams(),
  hash: "",
  getShareableUrl: (path) => path,
};

function renderPage(searchParams = new URLSearchParams()) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
  });
  qc.setQueryData(workspaceKeys.list(), [{ id: "ws-1", slug: "acme" }]);
  return renderWithI18n(
    <QueryClientProvider client={qc}>
      <WorkspaceSlugProvider slug="acme">
        <NavigationProvider value={{ ...nav, searchParams }}>
          <TodosPage />
        </NavigationProvider>
      </WorkspaceSlugProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  for (const fn of Object.values(apiMock)) {
    if (typeof fn === "function" && "mockReset" in fn) fn.mockReset();
  }
  useTodoViewStore.setState({ preferencesByWorkspace: {} });
  apiMock.getTodoSummary.mockResolvedValue(SUMMARY);
  apiMock.listTodos.mockResolvedValue({
    todos: [todo()],
    total: 1,
    has_more: false,
    counts: SUMMARY,
  });
  apiMock.createTodo.mockResolvedValue(todo({ id: "todo-2", title: "Follow up with CRO" }));
  apiMock.updateTodo.mockImplementation(async (id: string, patch: Record<string, unknown>) =>
    todo({ id, ...patch, revision: 2 } as Partial<TodoItem>),
  );
  apiMock.completeTodo.mockResolvedValue(todo({ status: "done" }));
  apiMock.reopenTodo.mockResolvedValue(todo());
  apiMock.listProjects.mockResolvedValue({
    projects: [
      {
        id: "project-1",
        workspace_id: "ws-1",
        title: "Clinical Platform",
        description: null,
        icon: null,
        status: "in_progress",
        priority: "medium",
        lead_id: null,
        created_at: "2026-11-01T00:00:00Z",
        updated_at: "2026-11-01T00:00:00Z",
      },
    ],
  });
  apiMock.listModules.mockResolvedValue({
    modules: [
      {
        id: "module-1",
        workspace_id: "ws-1",
        project_id: "project-1",
        title: "Phase 1 Protocol",
        description: null,
        position: 0,
        created_at: "2026-11-01T00:00:00Z",
        updated_at: "2026-11-01T00:00:00Z",
      },
    ],
  });
  apiMock.getCockpitPlan.mockResolvedValue({
    workspace_id: "ws-1",
    complete: true,
    cockpit: { id: "cockpit-1", workspace_id: "ws-1", title: "Bio Plan" },
    scope: { project_id: null, module_id: null, project_title: "", module_title: "" },
    actor: { user_id: ME, role: "member", is_human: true },
    has_meeting_workflows: false,
    has_stable_bindings: true,
    nodes: [
      {
        id: "node-l1",
        workspace_id: "ws-1",
        cockpit_id: "cockpit-1",
        parent_id: null,
        code: "01",
        name: "R&D Program",
        position: 0,
        project_id: "project-1",
        module_id: null,
      },
      {
        id: "node-l2",
        workspace_id: "ws-1",
        cockpit_id: "cockpit-1",
        parent_id: "node-l1",
        code: "01.02",
        name: "Clinical Operations",
        position: 0,
        project_id: "project-1",
        module_id: "module-1",
      },
      {
        id: "node-l3",
        workspace_id: "ws-1",
        cockpit_id: "cockpit-1",
        parent_id: "node-l2",
        code: "01.02.01",
        name: "Protocol Drafting",
        position: 0,
        project_id: null,
        module_id: null,
      },
      {
        id: "node-l4",
        workspace_id: "ws-1",
        cockpit_id: "cockpit-1",
        parent_id: "node-l3",
        code: "01.02.01.01",
        name: "Ethics Checklist",
        position: 0,
        project_id: null,
        module_id: null,
      },
    ],
    payments: [],
    milestones: [],
    context_node_ids: [],
    node_index: [],
    task_counts: [],
    counts: { nodes: 4, payments: 0, milestones: 0, index_nodes: 0 },
  });
  apiMock.listMembers.mockResolvedValue([
    {
      id: "member-1",
      workspace_id: "ws-1",
      user_id: ME,
      role: "member",
      created_at: "2026-11-01T00:00:00Z",
      name: "Me",
      email: "me@example.com",
      avatar_url: null,
    },
    {
      id: "member-2",
      workspace_id: "ws-1",
      user_id: COLLEAGUE,
      role: "member",
      created_at: "2026-11-01T00:00:00Z",
      name: "Colleague",
      email: "colleague@example.com",
      avatar_url: null,
    },
  ]);
  apiMock.listAgents.mockResolvedValue([]);
  apiMock.listIssues.mockResolvedValue({
    issues: [
      {
        id: "issue-1",
        workspace_id: "ws-1",
        number: 1,
        identifier: "DEV-1",
        title: "Prepare protocol review",
        status: "todo",
        priority: "medium",
        created_at: "2026-11-29T08:00:00Z",
        updated_at: "2026-11-29T08:00:00Z",
      },
    ],
    total: 1,
  });
  apiMock.searchIssues.mockResolvedValue({
    issues: [
      {
        id: "issue-1",
        workspace_id: "ws-1",
        number: 1,
        identifier: "DEV-1",
        title: "Prepare protocol review",
        status: "todo",
        priority: "medium",
        created_at: "2026-11-29T08:00:00Z",
        updated_at: "2026-11-29T08:00:00Z",
      },
    ],
    total: 1,
  });
});

describe("TodosPage", () => {
  it("renders the four quick views with their counts", async () => {
    renderPage();
    expect(screen.getByRole("tab", { name: /My todos/ })).toBeDefined();
    expect(screen.getByRole("tab", { name: /Assigned by me/ })).toBeDefined();
    expect(screen.getByRole("tab", { name: /From agents/ })).toBeDefined();
    expect(screen.getByRole("tab", { name: /All todos/ })).toBeDefined();
    await screen.findByText("Confirm CRO quote ceiling");
    const tabs = screen.getAllByRole("tab");
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      "My todos3",
      "Assigned by me4",
      "From agents2",
      "All todos9",
    ]);
  });

  it("keeps the Add todo button enabled when empty and focuses the title input on click", () => {
    renderPage();
    const bar = screen.getByTestId("todo-quick-create");
    const addButton = within(bar).getByRole("button", { name: "Add todo" });
    const titleInput = within(bar).getByLabelText("Add a todo... Type @ to mention people, issues, modules, or cockpit categories");
    expect(addButton.hasAttribute("disabled")).toBe(false);

    fireEvent.click(addButton);
    expect(document.activeElement).toBe(titleInput);
    expect(apiMock.createTodo).not.toHaveBeenCalled();
  });

  it("creates a todo from the quick-create bar on Enter", async () => {
    renderPage();
    const bar = screen.getByTestId("todo-quick-create");
    const title = within(bar).getByLabelText("Add a todo... Type @ to mention people, issues, modules, or cockpit categories");
    fireEvent.change(title, { target: { value: "Follow up with CRO" } });
    fireEvent.keyDown(title, { key: "Enter" });

    await waitFor(() =>
      expect(apiMock.createTodo).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Follow up with CRO", assignee_user_ids: [ME] }),
      ),
    );
  });

  it("supports @ referencing an issue and assigning multiple human members including self", async () => {
    renderPage();
    const bar = screen.getByTestId("todo-quick-create");
    const title = within(bar).getByLabelText("Add a todo... Type @ to mention people, issues, modules, or cockpit categories") as HTMLInputElement;
    await waitFor(() => expect(apiMock.listMembers).toHaveBeenCalled());

    // 1. Type `@` and pick self (Me)
    fireEvent.change(title, { target: { value: "@", selectionStart: 1 } });
    const popover1 = await screen.findByTestId("todo-mention-popover");
    const meOption = popover1.querySelector(`[data-mention-option="member:${ME}"]`);
    expect(meOption).not.toBeNull();
    fireEvent.mouseDown(meOption!);

    // 2. Type `@` and pick Colleague
    fireEvent.change(title, { target: { value: "@", selectionStart: 1 } });
    const popover2 = await screen.findByTestId("todo-mention-popover");
    const colleagueOption = popover2.querySelector(`[data-mention-option="member:${COLLEAGUE}"]`);
    expect(colleagueOption).not.toBeNull();
    fireEvent.mouseDown(colleagueOption!);

    // Multi-assignee locks the private toggle.
    expect(within(bar).getByRole("button", { name: "Only your own todos can be private" }).hasAttribute("disabled")).toBe(true);

    // 3. Type `@` and link issue DEV-1
    fireEvent.change(title, { target: { value: "@", selectionStart: 1 } });
    const popover3 = await screen.findByTestId("todo-mention-popover");
    await waitFor(() => expect(popover3.querySelector('[data-mention-option="issue:issue-1"]')).not.toBeNull());
    fireEvent.mouseDown(popover3.querySelector('[data-mention-option="issue:issue-1"]')!);

    expect(bar.querySelector('[data-linked-issue-chip="issue-1"]')).not.toBeNull();

    // 4. Enter title and submit -> creates ONE multi-assignee todo (Me and Colleague) linked to issue-1
    fireEvent.change(title, { target: { value: "Review protocol numbers", selectionStart: 23 } });
    fireEvent.click(within(bar).getByRole("button", { name: "Add todo" }));

    await waitFor(() => expect(apiMock.createTodo).toHaveBeenCalledTimes(1));
    expect(apiMock.createTodo).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Review protocol numbers",
        assignee_user_ids: [ME, COLLEAGUE],
        linked_issue_id: "issue-1",
        visibility: "workspace",
      }),
    );
  });

  it("toggles completion from a row checkbox and offers an Undo toast action", async () => {
    const toastSpy = vi.spyOn(toast, "success");
    renderPage();
    await screen.findByText("Confirm CRO quote ceiling");
    fireEvent.click(screen.getByRole("checkbox", { name: "Mark done" }));
    await waitFor(() => expect(apiMock.completeTodo).toHaveBeenCalledWith("todo-1"));
    await waitFor(() => expect(toastSpy).toHaveBeenCalled());

    const lastCall = toastSpy.mock.calls.at(-1);
    const options = lastCall?.[1] as { action?: { label: string; onClick: () => void } } | undefined;
    expect(options?.action?.label).toBe("Undo");
    options?.action?.onClick();
    await waitFor(() => expect(apiMock.reopenTodo).toHaveBeenCalledWith("todo-1"));
    toastSpy.mockRestore();
  });

  it("edits a todo inline on the row without opening a modal dialog", async () => {
    renderPage();
    const rowTitle = await screen.findByText("Confirm CRO quote ceiling");

    // Click row to expand inline editor; no modal dialog exists.
    fireEvent.click(rowTitle);
    const inlineEditor = await screen.findByTestId("todo-inline-editor");
    expect(screen.queryByRole("dialog")).toBeNull();

    const titleInput = screen.getByLabelText("Title");
    const notesInput = within(inlineEditor).getByLabelText("Notes");
    fireEvent.change(titleInput, { target: { value: "Confirm updated CRO quote" } });
    fireEvent.change(notesInput, { target: { value: "Check phase 2 unit price" } });

    fireEvent.click(within(inlineEditor).getByRole("button", { name: "Done" }));

    await waitFor(() =>
      expect(apiMock.updateTodo).toHaveBeenCalledWith(
        "todo-1",
        expect.objectContaining({
          title: "Confirm updated CRO quote",
          notes: "Check phase 2 unit price",
          expected_revision: 1,
        }),
      ),
    );
  });

  it("reverts unsaved inline edits when pressing Escape", async () => {
    renderPage();
    const rowTitle = await screen.findByText("Confirm CRO quote ceiling");

    fireEvent.click(rowTitle);
    const titleInput = await screen.findByLabelText("Title");
    fireEvent.change(titleInput, { target: { value: "Should be discarded" } });
    fireEvent.keyDown(titleInput, { key: "Escape" });

    await waitFor(() => expect(screen.queryByTestId("todo-inline-editor")).toBeNull());
    expect(apiMock.updateTodo).not.toHaveBeenCalled();
  });

  it("disables the private toggle once the todo is assigned to someone else", async () => {
    renderPage();
    const bar = screen.getByTestId("todo-quick-create");
    await waitFor(() => expect(apiMock.listMembers).toHaveBeenCalled());

    const privacy = within(bar).getByRole("button", { name: "Only me" });
    expect(privacy.hasAttribute("disabled")).toBe(false);
    expect(privacy.getAttribute("aria-pressed")).toBe("false");

    // Open the sleek assignee popover and pick Colleague.
    fireEvent.click(within(bar).getByRole("button", { name: "Assignee" }));
    const colleagueItem = await screen.findByText("Colleague");
    fireEvent.click(colleagueItem);

    const locked = within(bar).getByRole("button", { name: "Only your own todos can be private" });
    expect(locked.hasAttribute("disabled")).toBe(true);
  });

  it("shows unified metadata and copies the todo code without opening the row", async () => {
    apiMock.listTodos.mockResolvedValue({
      todos: [todo({
        number: 12,
        code: "TD-12",
        due_date: "2030-12-12",
        due_time: "15:00",
        recurrence: "weekly",
        subtasks: [
          { id: "step-1", title: "Verify quote", done: true },
          { id: "step-2", title: "Sign off", done: false },
        ],
        tags: ["research", "review", "finance", "vendors"],
        visibility: "private",
      })],
      total: 1, has_more: false, counts: SUMMARY,
    });
    const copied = vi.spyOn(toast, "success");
    renderPage();
    const code = await screen.findByRole("button", { name: "Copy todo code TD-12" });
    const row = within(code.closest("li")!);
    expect(row.getByText(/Dec 12.*15:00/)).toBeDefined();
    expect(row.getByText("Weekly")).toBeDefined();
    expect(row.getByRole("img", { name: "1 of 2 subtasks completed" })).toBeDefined();
    expect(row.getByText("#research")).toBeDefined();
    expect(row.getByTitle("#vendors")).toBeDefined();
    expect(row.queryByText("#vendors")).toBeNull();
    expect(row.getByText("Only me")).toBeDefined();
    fireEvent.click(code);
    await waitFor(() => expect(copied).toHaveBeenCalledWith("Todo code copied"));
    expect(copyText).toHaveBeenCalledWith("TD-12");
    expect(screen.queryByTestId("todo-inline-editor")).toBeNull();
    copied.mockRestore();
  });

  it("searches by code and applies a server-side tag filter", async () => {
    const user = userEvent.setup();
    apiMock.listTodos.mockResolvedValue({
      todos: [todo({ code: "TD-12", tags: ["finance", "research"] })],
      total: 1, has_more: false, counts: SUMMARY,
    });
    renderPage();
    await screen.findByText("TD-12");
    fireEvent.click(screen.getByRole("button", { name: "Search todos" }));
    const search = screen.getByPlaceholderText("Search title, notes, or code (e.g. TD-12)");
    fireEvent.change(search, { target: { value: "TD-12" } });
    await waitFor(() => expect(apiMock.listTodos).toHaveBeenCalledWith(expect.objectContaining({ q: "TD-12" })));

    fireEvent.click(screen.getByRole("button", { name: "Filter" }));
    fireEvent.click(await screen.findByRole("combobox", { name: "Filter by tag" }));
    await user.click(await screen.findByRole("option", { name: "#finance" }));
    await waitFor(() => expect(apiMock.listTodos).toHaveBeenCalledWith(expect.objectContaining({ q: "TD-12", tag: "finance" })));
  });

  it("updates and clears due time and reminder from the inline editor", async () => {
    let item = todo({ due_date: "2030-12-12" });
    apiMock.listTodos.mockImplementation(async () => ({ todos: [item], total: 1, has_more: false, counts: SUMMARY }));
    apiMock.updateTodo.mockImplementation(async (_id: string, patch: UpdateTodoRequest) => {
      item = {
        ...item,
        due_time: patch.clear_due_time ? null : patch.due_time ?? item.due_time,
        remind_at: patch.clear_remind_at ? null : patch.remind_at ?? item.remind_at,
        revision: item.revision + 1,
      };
      return item;
    });
    renderPage();
    fireEvent.click(await screen.findByText(item.title));
    expect(screen.getByLabelText("Title").getAttribute("maxlength")).toBe("300");
    const time = screen.getByLabelText("Due time");
    await act(async () => {
      fireEvent.change(time, { target: { value: "15:00" } });
    });
    await act(async () => { fireEvent.blur(time); });
    expect(apiMock.updateTodo).toHaveBeenCalled();
    const clearTime = await screen.findByRole("button", { name: "Clear due time" });
    expect(apiMock.updateTodo).toHaveBeenLastCalledWith(item.id, { due_time: "15:00", expected_revision: 1 });
    fireEvent.click(clearTime);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Clear due time" })).toBeNull());
    expect(apiMock.updateTodo).toHaveBeenLastCalledWith(item.id, { clear_due_time: true, expected_revision: 2 });

    const reminder = screen.getByLabelText("Reminder");
    const localTime = "2030-12-12T14:30";
    fireEvent.change(reminder, { target: { value: localTime } });
    fireEvent.blur(reminder);
    const clearReminder = await screen.findByRole("button", { name: "Clear reminder" });
    expect(apiMock.updateTodo).toHaveBeenLastCalledWith(item.id, {
      remind_at: new Date(localTime).toISOString(), expected_revision: 3,
    });
    fireEvent.click(clearReminder);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Clear reminder" })).toBeNull());
    expect(apiMock.updateTodo).toHaveBeenLastCalledWith(item.id, { clear_remind_at: true, expected_revision: 4 });
  });

  it("sets recurrence from the inline editor", async () => {
    renderPage();
    fireEvent.click(await screen.findByText("Confirm CRO quote ceiling"));
    fireEvent.click(screen.getByRole("combobox", { name: "Repeat" }));
    await userEvent.click(await screen.findByRole("option", { name: "Weekdays" }));
    await waitFor(() => {
      expect(apiMock.updateTodo).toHaveBeenLastCalledWith("todo-1", { recurrence: "weekdays", expected_revision: 1 });
    });
  });

  it("adds, toggles, and removes subtasks and deduplicates tags", async () => {
    let item = todo({ tags: ["review"] });
    apiMock.listTodos.mockImplementation(async () => ({ todos: [item], total: 1, has_more: false, counts: SUMMARY }));
    apiMock.updateTodo.mockImplementation(async (_id: string, patch: UpdateTodoRequest) => {
      const subtasks = patch.subtasks?.map(({ id, title, done }) => ({ id: id ?? "step-1", title, done: done ?? false }));
      item = { ...item, subtasks: subtasks ?? item.subtasks, tags: patch.tags ?? item.tags, revision: item.revision + 1 };
      return item;
    });
    renderPage();
    fireEvent.click(await screen.findByText(item.title));
    const subtask = screen.getByLabelText("Add subtask");
    fireEvent.change(subtask, { target: { value: "  Draft reply  " } });
    fireEvent.keyDown(subtask, { key: "Enter" });
    await waitFor(() => expect(apiMock.updateTodo).toHaveBeenLastCalledWith(item.id, {
      subtasks: [{ title: "Draft reply", done: false }], expected_revision: 1,
    }));
    const subtaskRow = (await screen.findByText("Draft reply")).closest("li")!;
    const checkbox = within(subtaskRow).getByRole("checkbox", { name: "Draft reply" });
    await waitFor(() => expect(checkbox.getAttribute("aria-disabled")).not.toBe("true"));
    await userEvent.click(checkbox);
    await waitFor(() => expect(checkbox.getAttribute("aria-checked")).toBe("true"));
    expect(apiMock.updateTodo).toHaveBeenLastCalledWith(item.id, {
      subtasks: [{ id: "step-1", title: "Draft reply", done: true }], expected_revision: 2,
    });
    fireEvent.click(screen.getByRole("button", { name: "Remove subtask Draft reply" }));
    await waitFor(() => expect(apiMock.updateTodo).toHaveBeenLastCalledWith(item.id, { subtasks: [], expected_revision: 3 }));

    const tagInput = screen.getByLabelText("Add tag");
    await waitFor(() => expect(tagInput.hasAttribute("readonly")).toBe(false));
    fireEvent.change(tagInput, { target: { value: "#review" } });
    fireEvent.keyDown(tagInput, { key: "Enter" });
    expect(apiMock.updateTodo).toHaveBeenCalledTimes(3);
    fireEvent.change(tagInput, { target: { value: "#urgent" } });
    fireEvent.keyDown(tagInput, { key: "Enter" });
    const removeUrgent = await screen.findByRole("button", { name: "Remove tag urgent" });
    expect(apiMock.updateTodo).toHaveBeenLastCalledWith(item.id, { tags: ["review", "urgent"], expected_revision: 4 });
    fireEvent.click(removeUrgent);
    await waitFor(() => expect(apiMock.updateTodo).toHaveBeenLastCalledWith(item.id, { tags: ["review"], expected_revision: 5 }));
  });

  it("filters the list by creator type via the header Filter popover", async () => {
    renderPage();
    await screen.findByText("Confirm CRO quote ceiling");

    fireEvent.click(screen.getByRole("button", { name: "Filter" }));
    const agentsFilter = await screen.findByRole("button", { name: "Agents" });
    fireEvent.click(agentsFilter);

    await waitFor(() =>
      expect(apiMock.listTodos).toHaveBeenCalledWith(expect.objectContaining({ creator_type: "agent" })),
    );
  });

  it("provides 1-click teammate avatar filter pills on the All todos tab", async () => {
    renderPage();
    await waitFor(() => expect(apiMock.listMembers).toHaveBeenCalled());

    fireEvent.click(screen.getByRole("tab", { name: /All todos/ }));
    const strip = await screen.findByTestId("todo-member-pills");
    fireEvent.click(within(strip).getByRole("button", { name: "Colleague" }));

    await waitFor(() =>
      expect(apiMock.listTodos).toHaveBeenCalledWith(
        expect.objectContaining({ view: "all", assignee_user_id: COLLEAGUE }),
      ),
    );
  });

  it("fetches and expands a deep-linked ?todo= inline in a spotlight card without a modal dialog", async () => {
    const deep = todo({
      id: "todo-completed-99",
      title: "Completed colleague ask",
      status: "done",
      creator_id: COLLEAGUE,
      assignee_user_id: ME,
    });
    apiMock.getTodo.mockResolvedValue(deep);
    (nav.replace as ReturnType<typeof vi.fn>).mockClear();

    renderPage(new URLSearchParams("todo=todo-completed-99"));

    await waitFor(() => expect(apiMock.getTodo).toHaveBeenCalledWith("todo-completed-99"));
    const spotlight = await screen.findByTestId("todo-pinned-spotlight");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(within(spotlight).getByDisplayValue("Completed colleague ask")).toBeDefined();

    // Created by someone else: even though assigned to viewer, privacy toggle must stay locked.
    const privacy = within(spotlight).getByRole("button", { name: "Only your own todos can be private" });
    expect(privacy.hasAttribute("disabled")).toBe(true);

    fireEvent.click(within(spotlight).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByTestId("todo-pinned-spotlight")).toBeNull());
    expect(nav.replace).toHaveBeenCalledWith("/acme/todos");
  });

  it("lazily fetches completed todos when expanding the Completed drawer", async () => {
    renderPage();
    await screen.findByText("Confirm CRO quote ceiling");
    expect(apiMock.listTodos).not.toHaveBeenCalledWith(expect.objectContaining({ status: "done" }));

    fireEvent.click(screen.getByTestId("todo-completed-toggle"));
    await waitFor(() =>
      expect(apiMock.listTodos).toHaveBeenCalledWith(expect.objectContaining({ status: "done" })),
    );
  });

  it("supports referencing a project module, L3 work item, and any-level cockpit category via one unified picker and @ menu", async () => {
    renderPage();
    const bar = screen.getByTestId("todo-quick-create");
    const title = within(bar).getByLabelText("Add a todo... Type @ to mention people, issues, modules, or cockpit categories") as HTMLInputElement;
    await waitFor(() => expect(apiMock.getCockpitPlan).toHaveBeenCalled());

    // 1. Pick the module's bound L2 cockpit node via `@`. The module appears ONCE
    // (as the cockpit node), never as a duplicate module option.
    fireEvent.change(title, { target: { value: "@Phase", selectionStart: 6 } });
    const popover1 = await screen.findByTestId("todo-mention-popover");
    expect(popover1.querySelector('[data-mention-option="module:module-1"]')).toBeNull();
    const l2Option = popover1.querySelector('[data-mention-option="cockpit_node:node-l2"]');
    expect(l2Option).not.toBeNull();
    fireEvent.mouseDown(l2Option!);
    expect(bar.querySelector('[data-linked-scope-chip="node-l2"]')).not.toBeNull();

    // 2. Pick L3 work item via `@`.
    fireEvent.change(title, { target: { value: "@01.02.01", selectionStart: 9 } });
    const popover2 = await screen.findByTestId("todo-mention-popover");
    const wiOption = popover2.querySelector('[data-mention-option="cockpit_node:node-l3"]');
    expect(wiOption).not.toBeNull();
    fireEvent.mouseDown(wiOption!);
    expect(bar.querySelector('[data-linked-scope-chip="node-l3"]')).not.toBeNull();

    // 3. Pick L4 cockpit category via the same unified picker.
    fireEvent.click(within(bar).getByRole("button", { name: "Scope / Cockpit" }));
    const l4Option = await waitFor(() => {
      const option = document.querySelector('[data-scope-node-option="node-l4"]');
      expect(option).not.toBeNull();
      return option!;
    });
    fireEvent.click(l4Option);
    expect(bar.querySelector('[data-linked-scope-chip="node-l4"]')).not.toBeNull();

    // Submit and verify only the finest target is sent; the backend syncs the rest.
    fireEvent.change(title, { target: { value: "Verify ethics sign-off", selectionStart: 21 } });
    fireEvent.keyDown(title, { key: "Enter" });

    await waitFor(() =>
      expect(apiMock.createTodo).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Verify ethics sign-off",
          linked_cockpit_node_id: "node-l4",
        }),
      ),
    );
  });

  it("picking an @issue fills an empty composer scope from the issue", async () => {
    const issue = {
      id: "issue-2",
      workspace_id: "ws-1",
      number: 2,
      identifier: "DEV-2",
      title: "Module scoped issue",
      status: "todo",
      priority: "medium",
      project_id: "project-1",
      module_id: "module-1",
      work_item_id: "node-l3",
      created_at: "2026-11-29T08:00:00Z",
      updated_at: "2026-11-29T08:00:00Z",
    };
    apiMock.listIssues.mockResolvedValue({ issues: [issue], total: 1 });
    apiMock.searchIssues.mockResolvedValue({ issues: [issue], total: 1 });
    renderPage();
    const bar = screen.getByTestId("todo-quick-create");
    const title = within(bar).getByLabelText("Add a todo... Type @ to mention people, issues, modules, or cockpit categories") as HTMLInputElement;

    fireEvent.change(title, { target: { value: "@DEV-2", selectionStart: 6 } });
    await screen.findByTestId("todo-mention-popover");
    const issueOption = await waitFor(() => {
      const option = document.querySelector('[data-mention-option="issue:issue-2"]');
      expect(option).not.toBeNull();
      return option!;
    });
    fireEvent.mouseDown(issueOption);

    expect(bar.querySelector('[data-linked-issue-chip="issue-2"]')).not.toBeNull();
    expect(bar.querySelector('[data-linked-scope-chip="node-l3"]')).not.toBeNull();
  });

  it("renders a single finest-level ownership tag on todo rows", async () => {
    apiMock.listTodos.mockResolvedValue({
      todos: [
        todo({
          id: "todo-linked-all",
          title: "Track regulatory filing",
          project_id: "project-1",
          module_id: "module-1",
          module_title: "Phase 1 Protocol",
          linked_work_item_id: "node-l3",
          linked_work_item_code: "01.02.01",
          linked_work_item_name: "Protocol Drafting",
          linked_cockpit_node_id: "node-l4",
          linked_cockpit_node_code: "01.02.01.01",
          linked_cockpit_node_name: "Ethics Checklist",
          linked_cockpit_node_level: 4,
        }),
        todo({
          id: "todo-module-only",
          title: "Ship module work",
          project_id: "project-1",
          module_id: "module-1",
          module_title: "Phase 1 Protocol",
          linked_cockpit_node_id: "node-l2",
          linked_cockpit_node_code: "01.02",
          linked_cockpit_node_name: "Clinical Operations",
          linked_cockpit_node_level: 2,
        }),
      ],
      total: 2,
      has_more: false,
      counts: SUMMARY,
    });

    renderPage();
    await screen.findByText("Track regulatory filing");

    // The L4 todo shows only the L4 chip; module/work-item links are not stacked.
    const l4Row = document.querySelector('[data-todo-row="todo-linked-all"]') as HTMLElement;
    const cockpitLink = within(l4Row).getByRole("link", {
      name: "Open cockpit category 01.02.01.01 Ethics Checklist",
    });
    expect(cockpitLink.getAttribute("href")).toBe("/acme/cockpit?node=node-l4");
    expect(
      within(l4Row).queryByRole("link", { name: "Open work item 01.02.01 Protocol Drafting" }),
    ).toBeNull();
    expect(within(l4Row).queryByRole("link", { name: "Open module Phase 1 Protocol" })).toBeNull();

    // The L2-only todo shows the module tag with its code prefix.
    const moduleRow = document.querySelector('[data-todo-row="todo-module-only"]') as HTMLElement;
    const modLink = within(moduleRow).getByRole("link", { name: "Open module Phase 1 Protocol" });
    expect(modLink.getAttribute("href")).toBe("/acme/projects/project-1?module=module-1");
    expect(modLink.textContent).toContain("01.02 Phase 1 Protocol");
  });

  it("shows multi-assignee sign-off progress, supports partial completion with Undo, and toggles individual assignees", async () => {
    const multiTodo = todo({
      id: "todo-multi",
      title: "Sign off phase 2 budget",
      creator_id: ME,
      assignees: [
        { user_id: ME, completed_at: null, completed_by_type: null, completed_by_id: null },
        { user_id: COLLEAGUE, completed_at: null, completed_by_type: null, completed_by_id: null },
        { user_id: THIRD, completed_at: null, completed_by_type: null, completed_by_id: null },
      ],
    });
    const afterMyPart = todo({
      ...multiTodo,
      assignees: [
        {
          user_id: ME,
          completed_at: "2026-12-01T09:00:00Z",
          completed_by_type: "member",
          completed_by_id: ME,
        },
        { user_id: COLLEAGUE, completed_at: null, completed_by_type: null, completed_by_id: null },
        { user_id: THIRD, completed_at: null, completed_by_type: null, completed_by_id: null },
      ],
    });
    const afterColleaguePart = todo({
      ...multiTodo,
      assignees: [
        {
          user_id: ME,
          completed_at: "2026-12-01T09:00:00Z",
          completed_by_type: "member",
          completed_by_id: ME,
        },
        {
          user_id: COLLEAGUE,
          completed_at: "2026-12-01T09:05:00Z",
          completed_by_type: "member",
          completed_by_id: ME,
        },
        { user_id: THIRD, completed_at: null, completed_by_type: null, completed_by_id: null },
      ],
    });
    apiMock.listTodos.mockResolvedValue({
      todos: [multiTodo],
      total: 1,
      has_more: false,
      counts: SUMMARY,
    });
    apiMock.completeTodo
      .mockResolvedValueOnce(afterMyPart)
      .mockResolvedValueOnce(afterColleaguePart);
    apiMock.reopenTodo.mockResolvedValue(multiTodo);

    const toastSpy = vi.spyOn(toast, "success");
    renderPage();
    await screen.findByText("Sign off phase 2 budget");

    const row = document.querySelector('[data-todo-row="todo-multi"]') as HTMLElement;
    // Even on "My todos", multi-assignee chip is always visible with 0/3 progress.
    const chip = within(row).getByTestId("todo-assignees-chip");
    expect(chip.textContent).toContain("0/3");

    // Clicking main checkbox marks caller's own part and shows partial-completion Undo toast.
    fireEvent.click(within(row).getByRole("checkbox", { name: "Mark my part done" }));
    await waitFor(() => expect(apiMock.completeTodo).toHaveBeenCalledWith("todo-multi"));
    await waitFor(() =>
      expect(toastSpy).toHaveBeenCalledWith(
        "Completed your part (1/3): Sign off phase 2 budget",
        expect.anything(),
      ),
    );

    // Open assignees popover and toggle Colleague's part (allowed because viewer is creator).
    fireEvent.click(chip);
    const colleagueToggle = await screen.findByRole("checkbox", { name: "Mark Colleague done" });
    fireEvent.click(colleagueToggle);
    await waitFor(() =>
      expect(apiMock.completeTodo).toHaveBeenCalledWith("todo-multi", {
        assignee_user_id: COLLEAGUE,
      }),
    );
    await waitFor(() =>
      expect(toastSpy).toHaveBeenCalledWith(
        "Updated sign-off (2/3): Sign off phase 2 budget",
        expect.anything(),
      ),
    );

    toastSpy.mockRestore();
  });

  it("renders indeterminate state for a non-assignee creator and restricts co-assignees from toggling others", async () => {
    const creatorWatchingPartial = todo({
      id: "todo-partial-creator",
      title: "Legal & finance review",
      creator_id: ME,
      assignees: [
        {
          user_id: COLLEAGUE,
          completed_at: "2026-12-01T09:00:00Z",
          completed_by_type: "member",
          completed_by_id: COLLEAGUE,
        },
        { user_id: THIRD, completed_at: null, completed_by_type: null, completed_by_id: null },
      ],
    });
    const coAssigneeTodo = todo({
      id: "todo-coassignee",
      title: "Co-assignee check",
      creator_id: THIRD,
      assignees: [
        { user_id: ME, completed_at: null, completed_by_type: null, completed_by_id: null },
        { user_id: COLLEAGUE, completed_at: null, completed_by_type: null, completed_by_id: null },
      ],
    });
    apiMock.listTodos.mockResolvedValue({
      todos: [creatorWatchingPartial, coAssigneeTodo],
      total: 2,
      has_more: false,
      counts: SUMMARY,
    });

    renderPage();
    await screen.findByText("Legal & finance review");

    const creatorRow = document.querySelector('[data-todo-row="todo-partial-creator"]') as HTMLElement;
    const mixedCheckbox = within(creatorRow).getByRole("checkbox", { name: "Mark all done" });
    expect(mixedCheckbox.getAttribute("aria-checked")).toBe("mixed");

    // Expand co-assignee row: viewer can toggle own part, but Colleague's toggle is disabled.
    fireEvent.click(screen.getByText("Co-assignee check"));
    const progressBox = await screen.findByTestId("todo-assignee-progress");
    const myToggle = within(progressBox).getByRole("checkbox", { name: "Mark Me done" });
    const otherToggle = within(progressBox).getByRole("checkbox", { name: "Mark Colleague done" });
    expect(myToggle.hasAttribute("disabled")).toBe(false);
    expect(otherToggle.hasAttribute("disabled")).toBe(true);
  });

  it("promotes a private todo in the same PATCH that adds a collaborator", async () => {
    apiMock.listTodos.mockResolvedValue({
      todos: [todo({ visibility: "private" })], total: 1, has_more: false, counts: SUMMARY,
    });
    let confirmUpdate!: (value: TodoItem) => void;
    apiMock.updateTodo.mockReturnValueOnce(new Promise<TodoItem>((resolve) => { confirmUpdate = resolve; }));
    renderPage();
    const rowTitle = await screen.findByText("Confirm CRO quote ceiling");
    fireEvent.click(rowTitle);
    const inlineEditor = await screen.findByTestId("todo-inline-editor");

    // Open inline assignee picker (currently [ME]) and toggle Colleague on.
    fireEvent.click(within(inlineEditor).getByRole("button", { name: "Assignee" }));
    const colleagueItem = await screen.findByText("Colleague");
    fireEvent.click(colleagueItem);

    // Picker stays open and has not fired PATCH yet.
    expect(apiMock.updateTodo).not.toHaveBeenCalled();

    // Click the picker Done button to close and commit ONE PATCH with both assignees.
    const pickerDone = screen.getAllByRole("button", { name: "Done" }).find((btn) => !inlineEditor.contains(btn));
    expect(pickerDone).toBeDefined();
    fireEvent.click(pickerDone!);

    await waitFor(() => expect(apiMock.updateTodo).toHaveBeenCalledTimes(1));
    expect(apiMock.updateTodo).toHaveBeenCalledWith(
      "todo-1",
      expect.objectContaining({
        assignee_user_ids: [ME, COLLEAGUE],
        visibility: "workspace",
        expected_revision: 1,
      }),
    );
    const visibility = within(inlineEditor).getByRole("button", { name: "Only your own todos can be private" });
    expect(visibility.getAttribute("aria-pressed")).toBe("false");

    const shared = todo({ visibility: "workspace", assignee_user_ids: [ME, COLLEAGUE], revision: 2 });
    apiMock.listTodos.mockResolvedValue({ todos: [shared], total: 1, has_more: false, counts: SUMMARY });
    await act(async () => { confirmUpdate(shared); });
  });

  it("renders prominent direct open-issue buttons on bound todo rows without expanding the row", async () => {
    apiMock.listTodos.mockResolvedValue({
      todos: [
        todo({
          id: "todo-linked-issue",
          title: "Verify protocol amendment",
          linked_issue_id: "issue-1",
          linked_issue_identifier: "ACME-42",
          linked_issue_title: "Finalize protocol amendment",
          source_comment_id: "comment-9",
        }),
        todo({
          id: "todo-promoted-issue",
          title: "Track vendor sign-off",
          promoted_issue_id: "issue-2",
          promoted_issue_identifier: "ACME-99",
          promoted_issue_title: "Vendor sign-off",
          assignee_user_id: COLLEAGUE,
          assignee_user_ids: [COLLEAGUE],
          assignees: [{ user_id: COLLEAGUE, completed_at: null, completed_by_type: null, completed_by_id: null }],
          creator_id: COLLEAGUE,
        }),
      ],
      total: 2,
      has_more: false,
      counts: SUMMARY,
    });

    renderPage();
    await screen.findByText("Verify protocol amendment");

    const linkedRow = document.querySelector('[data-todo-row="todo-linked-issue"]') as HTMLElement;
    const openLinked = within(linkedRow).getByTestId("todo-open-issue-linked");
    expect(openLinked.getAttribute("href")).toBe("/acme/issues/ACME-42#comment-comment-9");
    expect(openLinked.textContent).toContain("Open ACME-42");

    // Clicking the direct open-issue button does not expand the inline editor.
    fireEvent.click(openLinked);
    expect(linkedRow.getAttribute("data-todo-expanded")).toBe("false");

    // Promoted issue button also renders prominently even on rows the viewer cannot edit.
    const promotedRow = document.querySelector('[data-todo-row="todo-promoted-issue"]') as HTMLElement;
    const openPromoted = within(promotedRow).getByTestId("todo-open-issue-promoted");
    expect(openPromoted.getAttribute("href")).toBe("/acme/issues/ACME-99");
    expect(openPromoted.textContent).toContain("Open ACME-99");

    // Expanding read-only row keeps a prominent open-issue button in the footer.
    fireEvent.click(within(promotedRow).getByText("Track vendor sign-off"));
    const expandedPromoted = await within(promotedRow).findByTestId("todo-expanded-open-issue-promoted");
    expect(expandedPromoted.getAttribute("href")).toBe("/acme/issues/ACME-99");
  });
});

describe("multi-assignee todo helpers", () => {
  it("derives progress, viewer checkbox state, and toggle permissions accurately", () => {
    const partial = todo({
      creator_id: THIRD,
      assignees: [
        {
          user_id: ME,
          completed_at: "2026-12-01T09:00:00Z",
          completed_by_type: "member",
          completed_by_id: ME,
        },
        { user_id: COLLEAGUE, completed_at: null, completed_by_type: null, completed_by_id: null },
      ],
    });

    expect(getTodoAssigneeIds(partial)).toEqual([ME, COLLEAGUE]);
    expect(getTodoProgress(partial)).toEqual({ completed: 1, total: 2, isMulti: true });
    expect(isTodoCheckedForViewer(partial, ME)).toBe(true);
    expect(isTodoCheckedForViewer(partial, COLLEAGUE)).toBe(false);
    expect(isTodoCheckedForViewer(partial, THIRD)).toBe(false);
    expect(isTodoIndeterminateForViewer(partial, ME)).toBe(false);
    expect(isTodoIndeterminateForViewer(partial, THIRD)).toBe(true);
    expect(canCompleteTodo(partial, COLLEAGUE, false)).toBe(true);
    expect(canCompleteTodo(partial, THIRD, false)).toBe(true);
    expect(canCompleteTodo(partial, "stranger", false)).toBe(false);
    expect(canCompleteTodo(partial, "stranger", true)).toBe(true);
    expect(canToggleAssignee(partial, ME, ME, false)).toBe(true);
    expect(canToggleAssignee(partial, COLLEAGUE, ME, false)).toBe(false);
    expect(canToggleAssignee(partial, COLLEAGUE, THIRD, false)).toBe(true);
    expect(canToggleAssignee(partial, COLLEAGUE, "stranger", true)).toBe(true);
  });
});
