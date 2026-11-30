import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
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
  listModules: vi.fn(),
  getCockpitPlan: vi.fn(),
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
        expect.objectContaining({ title: "Follow up with CRO", assignee_user_id: ME }),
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
});
