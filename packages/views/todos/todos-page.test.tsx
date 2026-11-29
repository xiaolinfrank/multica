import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useTodoViewStore } from "@multica/core/todos";
import type { TodoItem } from "@multica/core/types";
import { renderWithI18n } from "../test/i18n";
import { NavigationProvider, type NavigationAdapter } from "../navigation";
import { TodosPage } from "./todos-page";

const ME = "user-1";
const COLLEAGUE = "user-2";

const todo = (overrides: Partial<TodoItem> = {}): TodoItem => ({
  id: "todo-1",
  workspace_id: "ws-1",
  title: "Confirm CRO quote ceiling",
  notes: "",
  status: "open",
  priority: "high",
  due_date: null,
  position: 1000,
  visibility: "workspace",
  assignee_user_id: ME,
  creator_type: "member",
  creator_id: ME,
  source_task_id: null,
  completed_by_type: null,
  completed_by_id: null,
  completed_at: null,
  source_type: "manual",
  project_id: null,
  effective_project_id: null,
  linked_issue_id: null,
  linked_issue_identifier: null,
  linked_issue_title: null,
  source_comment_id: null,
  linked_meeting_id: null,
  linked_work_item_id: null,
  promoted_issue_id: null,
  promoted_issue_identifier: null,
  promoted_issue_title: null,
  revision: 1,
  created_at: "2026-11-29T09:00:00Z",
  updated_at: "2026-11-29T09:00:00Z",
  ...overrides,
});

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
  listMembers: vi.fn(),
  listAgents: vi.fn(),
  listIssues: vi.fn(),
  searchIssues: vi.fn(),
}));

vi.mock("@multica/core/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@multica/core/api")>()),
  api: apiMock,
}));

vi.mock("@multica/core/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@multica/core/hooks")>()),
  useWorkspaceId: () => "ws-1",
}));

vi.mock("@multica/core/paths", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@multica/core/paths")>();
  return {
    ...actual,
    useWorkspacePaths: () => actual.paths.workspace("acme"),
    useCurrentWorkspace: () => ({ id: "ws-1" }),
  };
});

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
  return renderWithI18n(
    <QueryClientProvider client={qc}>
      <NavigationProvider value={{ ...nav, searchParams }}>
        <TodosPage />
      </NavigationProvider>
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
  apiMock.completeTodo.mockResolvedValue(todo({ status: "done" }));
  apiMock.reopenTodo.mockResolvedValue(todo());
  apiMock.listProjects.mockResolvedValue({ projects: [] });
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
    const titleInput = within(bar).getByLabelText("Add a todo... Type @ to reference an issue or assign people");
    expect(addButton.hasAttribute("disabled")).toBe(false);

    fireEvent.click(addButton);
    expect(document.activeElement).toBe(titleInput);
    expect(apiMock.createTodo).not.toHaveBeenCalled();
  });

  it("creates a todo from the quick-create bar on Enter", async () => {
    renderPage();
    const bar = screen.getByTestId("todo-quick-create");
    const title = within(bar).getByLabelText("Add a todo... Type @ to reference an issue or assign people");
    fireEvent.change(title, { target: { value: "Follow up with CRO" } });
    fireEvent.keyDown(title, { key: "Enter" });

    await waitFor(() =>
      expect(apiMock.createTodo).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Follow up with CRO", assignee_user_id: ME }),
      ),
    );
  });

  it("supports @ referencing an issue and assigning multiple human members including self", async () => {
    renderPage();
    const bar = screen.getByTestId("todo-quick-create");
    const title = within(bar).getByLabelText("Add a todo... Type @ to reference an issue or assign people") as HTMLInputElement;
    // Wait for member directory so the @ popover lists Me + Colleague.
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

    // 4. Enter title and submit -> creates 2 todos (Me and Colleague) both linked to issue-1
    fireEvent.change(title, { target: { value: "Review protocol numbers", selectionStart: 23 } });
    fireEvent.click(within(bar).getByRole("button", { name: "Add todo" }));

    await waitFor(() => expect(apiMock.createTodo).toHaveBeenCalledTimes(2));
    expect(apiMock.createTodo).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Review protocol numbers",
        assignee_user_id: ME,
        linked_issue_id: "issue-1",
        visibility: "workspace",
      }),
    );
    expect(apiMock.createTodo).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Review protocol numbers",
        assignee_user_id: COLLEAGUE,
        linked_issue_id: "issue-1",
        visibility: "workspace",
      }),
    );
  });

  it("toggles completion from a row checkbox", async () => {
    renderPage();
    await screen.findByText("Confirm CRO quote ceiling");
    fireEvent.click(screen.getByRole("checkbox", { name: "Mark done" }));
    await waitFor(() => expect(apiMock.completeTodo).toHaveBeenCalledWith("todo-1"));
  });

  it("disables the private toggle once the todo is assigned to someone else", async () => {
    renderPage();
    const bar = screen.getByTestId("todo-quick-create");
    const assignee = within(bar).getByLabelText("Assignee") as HTMLSelectElement;
    // The picker is populated from the member directory; the toggle only has a
    // choice to make once that directory is there.
    await waitFor(() => expect(assignee.options.length).toBe(2));
    const privacy = within(bar).getByRole("button", { name: "Only me" });
    expect(privacy.hasAttribute("disabled")).toBe(false);
    expect(privacy.getAttribute("aria-pressed")).toBe("false");

    fireEvent.change(assignee, { target: { value: COLLEAGUE } });

    const locked = within(bar).getByRole("button", { name: "Only your own todos can be private" });
    expect(locked.hasAttribute("disabled")).toBe(true);
  });

  it("filters the list by creator type", async () => {
    renderPage();
    await screen.findByText("Confirm CRO quote ceiling");
    fireEvent.change(screen.getByLabelText("Created by"), { target: { value: "agent" } });
    await waitFor(() =>
      expect(apiMock.listTodos).toHaveBeenCalledWith(expect.objectContaining({ creator_type: "agent" })),
    );
  });

  it("fetches and opens a deep-linked ?todo= outside the current list, and does not reopen on close", async () => {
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
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByDisplayValue("Completed colleague ask")).toBeDefined();
    // Created by someone else: even though assigned to viewer, privacy toggle must stay locked.
    const privacy = within(dialog).getByRole("button", { name: "Only your own todos can be private" });
    expect(privacy.hasAttribute("disabled")).toBe(true);

    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(nav.replace).toHaveBeenCalledWith("/acme/todos");
  });
});
