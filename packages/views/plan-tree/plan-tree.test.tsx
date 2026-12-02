// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@multica/core/i18n/react";
import enCockpit from "../locales/en/cockpit.json";
import enProjects from "../locales/en/projects.json";

const plan: {
  cockpit: { id: string; title: string; plan_reconciled_at: string | null };
  nodes: Record<string, unknown>[];
  task_counts: Record<string, unknown>[];
  context_node_ids: string[];
  payments: Record<string, unknown>[];
  milestones: never[]; node_index: never[]; meetings: never[]; meeting_issues: never[]; meeting_nodes: never[]; issue_links: never[];
} = {
  cockpit: { id: "cp", title: "Programme", plan_reconciled_at: null },
  nodes: [
    { id: "p1", code: "01", name: "项目一", kind: "project", position: 0, project_id: "proj-1" },
    { id: "m1", code: "01.01", name: "模块一", kind: "module", parent_id: "p1", position: 0, module_id: "mod-1", project_id: "proj-1" },
    { id: "w1", code: "01.01.01", name: "工作项一", kind: "work_item", parent_id: "m1", position: 0 },
    { id: "m2", code: "01.02", name: "模块二", kind: "module", parent_id: "p1", position: 1, module_id: "mod-2", project_id: "proj-1" },
    { id: "w2", code: "01.02.01", name: "工作项二", kind: "work_item", parent_id: "m2", position: 0 },
  ],
  // The server rolls counts up (cockpit_surface_read.sql rolled_counts), so
  // the module and project rows carry their subtree's totals too.
  task_counts: [
    { node_id: "p1", primary_total: 2, reference_total: 0, active: 1, done: 1, closed: 0 },
    { node_id: "m1", primary_total: 2, reference_total: 0, active: 1, done: 1, closed: 0 },
    { node_id: "w1", primary_total: 2, reference_total: 0, active: 1, done: 1, closed: 0 },
    { node_id: "m2", primary_total: 0, reference_total: 0, active: 0, done: 0, closed: 0 },
    { node_id: "w2", primary_total: 0, reference_total: 0, active: 0, done: 0, closed: 0 },
  ],
  context_node_ids: [],
  payments: [{ id: "pay-1", node_id: "m1", label: "第 1 笔", pay_date: "2026-10-01", amount: 10, position: 0 }],
  milestones: [], node_index: [], meetings: [], meeting_issues: [], meeting_nodes: [], issue_links: [],
};

const navMock = vi.hoisted(() => ({ push: vi.fn() }));
const pathActions = vi.hoisted(() => ({ open: vi.fn(), copy: vi.fn() }));
const apiMock = vi.hoisted(() => ({
  getCockpitPlan: vi.fn(async () => plan),
  getCockpitNodeTasks: vi.fn(async () => ({ node_id: "w1", items: [
    { id: "i1", identifier: "MUL-1", title: "首个任务", status: "todo", status_category: "unstarted", priority: "none",
      assignee_type: null, assignee_id: null, assignee_name: "", due_date: "2026-10-01", project_id: null, module_id: null,
      primary_node_id: "w1", primary_node_code: "01.01.01", primary_node_name: "工作项一" },
  ], total: 3, filtered_total: 3, next_cursor: null })),
  createModule: vi.fn(async (data: { title: string }) => ({ id: "m-new", title: data.title, project_id: "proj-1" })),
  createCockpitWorkItem: vi.fn(async (body: { name: string; creation_key?: string }) => ({ id: "w-new", name: body.name, code: "01.01.09" })),
  deleteCockpitNode: vi.fn(async () => {}),
  deleteModule: vi.fn(async () => {}),
  moveCockpitWorkItem: vi.fn(async (id: string, patch: { parent_id: string }) => ({ id, parent_id: patch.parent_id, code: "01.02.09" })),
  updateCockpitNode: vi.fn(async (id: string, patch: { name?: string }) => ({ id, name: patch.name, code: "01.01.01" })),
  updateModule: vi.fn(async (id: string, data: { title: string }) => ({ id, title: data.title })),
  updateProject: vi.fn(async (id: string, data: { title: string }) => ({ id, title: data.title })),
  listProjects: vi.fn(async () => ({ projects: [{ id: "proj-1", title: "P", collab_path: "/Volumes/Space/交付项目" }], total: 1 })),
  listPlanDirectories: vi.fn(async () => []),
  getContainerOperationBasis: vi.fn(async (wsId: string, kind: string, id: string) => ({
    workspace_id: wsId, schema_version: 1, generated_at: "2026-11-21T00:00:00Z", resource_kind: kind,
    resource_id: id, availability: "available", resource_revision: 1,
    delete: { state: "allowed", reason_codes: [] }, structural_edit: { state: "allowed", reason_codes: [] },
    add_child: { state: "allowed", reason_codes: [] }, targets: [], targets_total: 0,
  })),
}));
vi.mock("@multica/core/api", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("@multica/core/api");
  return { ...actual, api: apiMock, setApiInstance: () => {} };
});
vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "ws-1" }));
const nasState = vi.hoisted(() => ({ settings: { nas_enabled: true } }));
vi.mock("@multica/core/workspace", async (original) => ({
  ...(await original<typeof import("@multica/core/workspace")>()),
  useWorkspaceNasEnabled: () => nasState.settings.nas_enabled === true,
}));
vi.mock("@multica/core/paths", () => ({ useWorkspacePaths: () => ({
  issueDetail: (id: string) => `/ws/issues/${id}`,
  projectDetail: (id: string) => `/ws/projects/${id}`,
}) }));
vi.mock("../navigation", () => ({
  useNavigation: () => ({ push: navMock.push, searchParams: new URLSearchParams() }),
  AppLink: (p: never) => p,
}));
vi.mock("../common/local-path-link", async (original) => ({
  ...(await original<typeof import("../common/local-path-link")>()),
  useLocalPathActions: () => pathActions,
}));

import { PlanTree } from "./plan-tree";
import { cockpitPlanOptions, cockpitScopeViewKey, useCockpitScopeViewStore } from "@multica/core/cockpit";
import { useModalStore } from "@multica/core/modals";

const reconciled = { ...plan, cockpit: { ...plan.cockpit, plan_reconciled_at: "2026-11-20T00:00:00Z" } };

function show(props: Partial<React.ComponentProps<typeof PlanTree>> = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const element = (next: Partial<React.ComponentProps<typeof PlanTree>>) => (
    <I18nProvider locale="en" resources={{ en: { cockpit: enCockpit, projects: enProjects } }}>
      <QueryClientProvider client={qc}>
        <PlanTree wsId="ws-1" scope={{ projectId: null, moduleId: null }} query="" readOnly={false} selectedId={null} onSelect={() => {}} {...next} />
      </QueryClientProvider>
    </I18nProvider>
  );
  const view = render(element(props));
  return { ...view, qc, rerenderWithQuery: async (query: string) => { view.rerender(element({ query })); await screen.findAllByRole("row"); } };
}
const rowOf = (kind: string) => screen.getAllByRole("row").find((row) => row.getAttribute("data-kind") === kind)!;
const rowsOf = (kind: string) => screen.getAllByRole("row").filter((row) => row.getAttribute("data-kind") === kind);

afterEach(() => {
  vi.clearAllMocks();
  nasState.settings = { nas_enabled: true };
  navMock.push.mockReset();
  // The fold state lives in the shared view store; a test that expands a row
  // must not hand the next one a different tree.
  useCockpitScopeViewStore.getState().reset();
});

describe("PlanTree", () => {
  it("shows the unreconciled notice, says who resolves it, and disables the structure buttons", async () => {
    show();
    expect(await screen.findByRole("status")).toHaveTextContent(enCockpit.plan_tree.unreconciled);
    // Read-only structure: no add/menu affordances on any row.
    expect(screen.queryByRole("button", { name: enCockpit.plan_tree.add_child })).toBeNull();
    expect(screen.queryByRole("button", { name: enCockpit.plan_tree.more })).toBeNull();
  });

  it("renders the three levels in plan order with the row's own code", async () => {
    apiMock.getCockpitPlan.mockResolvedValueOnce(reconciled);
    show();
    const rows = await screen.findAllByRole("row");
    expect(rows.map((r) => r.getAttribute("data-kind"))).toEqual([
      "project", "module", "work_item", "module", "work_item",
    ]);
    expect(within(rows[2]!).getByText("01.01.01")).toBeInTheDocument();
  });

  it("stops at the work item when issue rows are off", async () => {
    apiMock.getCockpitPlan.mockResolvedValueOnce(reconciled);
    show({ showIssueRows: false });
    const rows = await screen.findAllByRole("row");
    // The three levels stay: the tree's job here is where an issue is filed.
    expect(rows.map((r) => r.getAttribute("data-kind"))).toEqual([
      "project", "module", "work_item", "module", "work_item",
    ]);
    // A work item is a leaf in this mode: no fold affordance, nothing to read.
    const workItem = rowsOf("work_item")[0]!;
    expect(workItem).not.toHaveAttribute("aria-expanded");
    expect(within(workItem).queryByRole("button", { name: enCockpit.plan_tree.expand })).toBeNull();
    expect(apiMock.getCockpitNodeTasks).not.toHaveBeenCalled();
  });

  it("stays a name list even when the same scope left a work item expanded", async () => {
    // The fold state is shared per scope: the cockpit can leave a work item
    // open, and the project page's navigator must still show no issue rows —
    // and read no issues to get there.
    apiMock.getCockpitPlan.mockResolvedValueOnce(reconciled);
    useCockpitScopeViewStore.getState().updatePlan(
      cockpitScopeViewKey("ws-1", { projectId: null, moduleId: null }),
      { treeExpandedWorkItemIds: ["w1"] },
    );
    show({ showIssueRows: false });
    const rows = await screen.findAllByRole("row");
    expect(rows.map((r) => r.getAttribute("data-kind"))).toEqual([
      "project", "module", "work_item", "module", "work_item",
    ]);
    expect(screen.queryByText("MUL-1")).toBeNull();
    expect(apiMock.getCockpitNodeTasks).not.toHaveBeenCalled();
  });

  it("opens with every work item closed and reads no issues until one is opened", async () => {
    apiMock.getCockpitPlan.mockResolvedValueOnce(reconciled);
    show();
    await screen.findAllByRole("row");
    expect(rowsOf("work_item").map((row) => row.getAttribute("aria-expanded"))).toEqual(["false", "false"]);
    // A closed work item is not a read: first paint of a scope fires none.
    expect(apiMock.getCockpitNodeTasks).not.toHaveBeenCalled();
  });

  it("loads a work item's issues lazily and points the remainder at the project list", async () => {
    apiMock.getCockpitPlan.mockResolvedValueOnce(reconciled);
    show();
    await screen.findAllByRole("row");
    // Issues are not part of the tree read: expanding the work item loads them.
    const workItem = rowsOf("work_item")[0]!;
    fireEvent.click(within(workItem).getByRole("button", { name: enCockpit.plan_tree.expand }));
    expect(await screen.findByText(/首个任务/)).toBeInTheDocument();
    expect(apiMock.getCockpitNodeTasks).toHaveBeenCalledWith("w1", expect.objectContaining({ page_size: 20, relation: "primary" }), expect.anything());
    // S6 hands the project page the work item itself, so the page opens with
    // that row selected rather than only its module.
    fireEvent.click(screen.getByText("2 more · open in the list"));
    expect(navMock.push).toHaveBeenCalledWith("/ws/projects/proj-1?node=w1");
  });

  it("keeps work items closed after a scope switch", async () => {
    apiMock.getCockpitPlan.mockResolvedValue(reconciled);
    const { rerender } = show();
    await screen.findAllByRole("row");
    rerender(
      <I18nProvider locale="en" resources={{ en: { cockpit: enCockpit, projects: enProjects } }}>
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <PlanTree wsId="ws-1" scope={{ projectId: "proj-1", moduleId: "mod-1" }} query="" readOnly={false} selectedId={null} onSelect={() => {}} />
        </QueryClientProvider>
      </I18nProvider>,
    );
    await waitFor(() => expect(rowsOf("work_item").length).toBeGreaterThan(0));
    expect(rowsOf("work_item").every((row) => row.getAttribute("aria-expanded") === "false")).toBe(true);
    expect(apiMock.getCockpitNodeTasks).not.toHaveBeenCalled();
  });

  it("keeps a work item that arrives after mount closed", async () => {
    apiMock.getCockpitPlan.mockResolvedValueOnce(reconciled);
    const { qc } = show();
    await screen.findAllByRole("row");
    const next = structuredClone(reconciled);
    next.nodes.push({ id: "w3", code: "01.02.02", name: "工作项三", kind: "work_item", parent_id: "m2", position: 1 });
    act(() => {
      qc.setQueryData(cockpitPlanOptions("ws-1", { projectId: null, moduleId: null }).queryKey, next as never);
    });
    await waitFor(() => expect(rowsOf("work_item")).toHaveLength(3));
    // The new row was never opened, so it is closed — and nothing was read.
    expect(rowsOf("work_item").at(-1)).toHaveAttribute("aria-expanded", "false");
    expect(apiMock.getCockpitNodeTasks).not.toHaveBeenCalled();
  });

  it("filters to the search hits and the parents that place them", async () => {
    apiMock.getCockpitPlan.mockResolvedValueOnce(reconciled);
    show({ query: "工作项二" });
    await screen.findAllByRole("row");
    const rows = screen.getAllByRole("row");
    // The non-matching sibling 工作项一 is gone; the path to the hit stays.
    expect(rows.map((r) => r.getAttribute("data-kind"))).toEqual(["project", "module", "work_item"]);
    expect(within(rows[2]!).getByText("01.02.01")).toBeInTheDocument();
  });

  it("shows a search's rows as expanded and leaves the fold control inert", async () => {
    apiMock.getCockpitPlan.mockResolvedValue(reconciled);
    const { rerenderWithQuery } = show();
    await screen.findAllByRole("row");
    // Fold the module first, so the search overriding the fold is observable.
    fireEvent.click(within(rowOf("module")).getByRole("button", { name: enCockpit.plan_tree.collapse }));
    await waitFor(() => expect(rowOf("module")).toHaveAttribute("aria-expanded", "false"));
    await rerenderWithQuery("工作项二");
    // The hit still shows under the folded module, the rows read as expanded,
    // and the chevron is a placeholder: the query owns what is visible.
    expect(await screen.findByText("01.02.01")).toBeInTheDocument();
    expect(rowOf("module")).toHaveAttribute("aria-expanded", "true");
    expect(within(rowOf("module")).queryByRole("button", { name: enCockpit.plan_tree.collapse })).toBeNull();
  });

  it("leaves the fold state alone when an arrow key runs during a search", async () => {
    apiMock.getCockpitPlan.mockResolvedValue(reconciled);
    const { rerenderWithQuery } = show();
    const grid = await screen.findByRole("treegrid");
    // Fold the module, then search into it: the hit is painted under an open
    // module, but ArrowRight must not quietly store that as the new fold.
    fireEvent.click(within(rowOf("module")).getByRole("button", { name: enCockpit.plan_tree.collapse }));
    await waitFor(() => expect(rowOf("module")).toHaveAttribute("aria-expanded", "false"));
    await rerenderWithQuery("工作项一");
    fireEvent.keyDown(grid, { key: "Home" });
    fireEvent.keyDown(grid, { key: "ArrowDown" });
    await waitFor(() => expect(rowOf("module")).toHaveAttribute("data-active", "true"));
    fireEvent.keyDown(rowOf("module"), { key: "ArrowRight" });
    await rerenderWithQuery("");
    expect(rowOf("module")).toHaveAttribute("aria-expanded", "false");
    // And the mirror: an open module stays open when ArrowLeft runs mid-search.
    fireEvent.click(within(rowOf("module")).getByRole("button", { name: enCockpit.plan_tree.expand }));
    await waitFor(() => expect(rowOf("module")).toHaveAttribute("aria-expanded", "true"));
    await rerenderWithQuery("工作项一");
    fireEvent.keyDown(grid, { key: "Home" });
    fireEvent.keyDown(grid, { key: "ArrowDown" });
    await waitFor(() => expect(rowOf("module")).toHaveAttribute("data-active", "true"));
    fireEvent.keyDown(rowOf("module"), { key: "ArrowLeft" });
    await rerenderWithQuery("");
    expect(rowOf("module")).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("01.01.01")).toBeInTheDocument();
  });

  it("reports a collapsed work item hit as collapsed and reads none of its issues", async () => {
    apiMock.getCockpitPlan.mockResolvedValueOnce(reconciled);
    show({ query: "工作项一" });
    await screen.findAllByRole("row");
    // The row is a hit, not an expansion: it says closed and never asks for
    // the issues a closed row does not show.
    expect(rowOf("work_item")).toHaveAttribute("aria-expanded", "false");
    expect(apiMock.getCockpitNodeTasks).not.toHaveBeenCalled();
  });

  it("still expands a work item hit while the search runs", async () => {
    apiMock.getCockpitPlan.mockResolvedValue(reconciled);
    show({ query: "工作项一" });
    await screen.findAllByRole("row");
    const workItem = () => rowOf("work_item");
    expect(workItem()).toHaveAttribute("aria-expanded", "false");
    // Its chevron is a real control, unlike the containers' placeholders.
    expect(within(workItem()).getByRole("button", { name: enCockpit.plan_tree.expand })).toBeInTheDocument();
    // A work item's issues are not part of the filtered set, so its fold stays
    // live: opening it is a read, not a change to what the query shows.
    workItem().focus();
    await waitFor(() => expect(workItem()).toHaveAttribute("data-active", "true"));
    fireEvent.keyDown(workItem(), { key: "ArrowRight" });
    expect(await screen.findByText(/首个任务/)).toBeInTheDocument();
    expect(workItem()).toHaveAttribute("aria-expanded", "true");
    fireEvent.keyDown(workItem(), { key: "ArrowLeft" });
    await waitFor(() => expect(workItem()).toHaveAttribute("aria-expanded", "false"));
    expect(screen.queryByText(/首个任务/)).not.toBeInTheDocument();
    expect(apiMock.getCockpitNodeTasks).toHaveBeenCalledTimes(1);
  });

  it("expands a work item hit when its row is clicked during a search", async () => {
    apiMock.getCockpitPlan.mockResolvedValue(reconciled);
    show({ query: "工作项一" });
    await screen.findAllByRole("row");
    // Clicking the row itself (not a control) folds a work item even while a
    // query runs: its issues are a read, not part of the filtered set.
    fireEvent.click(rowOf("work_item"));
    expect(await screen.findByText(/首个任务/)).toBeInTheDocument();
    expect(rowOf("work_item")).toHaveAttribute("aria-expanded", "true");
  });

  it("keeps an expanded work item's issues on screen while it is a search hit", async () => {
    apiMock.getCockpitPlan.mockResolvedValue(reconciled);
    const { rerenderWithQuery } = show();
    await screen.findAllByRole("row");
    fireEvent.click(within(rowOf("work_item")).getByRole("button", { name: enCockpit.plan_tree.expand }));
    expect(await screen.findByText(/首个任务/)).toBeInTheDocument();
    await rerenderWithQuery("工作项一");
    expect(rowOf("work_item")).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText(/首个任务/)).toBeInTheDocument();
    // One read, not one per search keystroke: the same page stays cached.
    expect(apiMock.getCockpitNodeTasks).toHaveBeenCalledTimes(1);
  });

  it("creates a module inline from the project row", async () => {
    apiMock.getCockpitPlan.mockResolvedValueOnce(reconciled);
    show();
    fireEvent.click((await screen.findAllByRole("button", { name: enCockpit.plan_tree.add_child }))[0]!);
    const field = screen.getByPlaceholderText(enCockpit.plan_tree.new_module);
    fireEvent.change(field, { target: { value: "新模块" } });
    fireEvent.keyDown(field, { key: "Enter" });
    await waitFor(() => expect(apiMock.createModule).toHaveBeenCalledWith(expect.objectContaining({ title: "新模块", project_id: "proj-1" })));
  });

  it("reuses the creation key when a work-item create is retried", async () => {
    apiMock.getCockpitPlan.mockResolvedValueOnce(reconciled);
    apiMock.createCockpitWorkItem.mockRejectedValueOnce(new Error("network down"));
    show();
    await screen.findAllByRole("row");
    // The module row's "+" adds a work item.
    const moduleRow = rowOf("module");
    fireEvent.click(within(moduleRow).getByRole("button", { name: enCockpit.plan_tree.add_child }));
    const field = screen.getByPlaceholderText(enCockpit.plan_tree.new_work_item);
    fireEvent.change(field, { target: { value: "新工作项" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(await screen.findByRole("alert")).toHaveTextContent("network down");
    fireEvent.keyDown(field, { key: "Enter" });
    await waitFor(() => expect(apiMock.createCockpitWorkItem).toHaveBeenCalledTimes(2));
    const first = apiMock.createCockpitWorkItem.mock.calls[0]![0] as { creation_key: string };
    const second = apiMock.createCockpitWorkItem.mock.calls[1]![0] as { creation_key: string };
    // A retry replays the row the server may already have made.
    expect(second.creation_key).toBe(first.creation_key);
  });

  it("renames each level through the record that owns its title", async () => {
    apiMock.getCockpitPlan.mockResolvedValueOnce(reconciled);
    show();
    await screen.findAllByRole("row");
    const rename = async (kind: string, from: string, to: string) => {
      fireEvent.doubleClick(within(rowOf(kind)).getByRole("button", { name: from }));
      const input = within(rowOf(kind)).getByRole("textbox");
      fireEvent.change(input, { target: { value: to } });
      fireEvent.keyDown(input, { key: "Enter" });
    };
    await rename("project", "项目一", "新项目");
    await waitFor(() => expect(apiMock.updateProject).toHaveBeenCalledWith("proj-1", { title: "新项目" }));
    await rename("module", "模块一", "新模块");
    await waitFor(() => expect(apiMock.updateModule).toHaveBeenCalledWith("mod-1", { title: "新模块" }));
    await rename("work_item", "工作项一", "新工作项");
    await waitFor(() => expect(apiMock.updateCockpitNode).toHaveBeenCalledWith("w1", { name: "新工作项" }));
    // The L1/L2 name is a projection: their own node name is never written.
    expect(apiMock.updateCockpitNode).toHaveBeenCalledTimes(1);
  });

  it("opens the new-issue dialog filed into the work item's module", async () => {
    apiMock.getCockpitPlan.mockResolvedValueOnce(reconciled);
    show();
    await screen.findAllByRole("row");
    const open = vi.spyOn(useModalStore.getState(), "open");
    fireEvent.click(within(rowOf("work_item")).getByRole("button", { name: enCockpit.plan_tree.add_issue }));
    // A work item's own project_id/module_id are null by design (S2.1): the
    // filing comes from the module row above it, and the dialog is told which
    // row it was opened on so the create can carry work_item_id.
    expect(open).toHaveBeenCalledWith("create-issue", {
      project_id: "proj-1",
      module_id: "mod-1",
      work_item_id: "w1",
    });
    open.mockRestore();
  });

  it("deletes a work item through the work-item interface after naming its issues", async () => {
    apiMock.getCockpitPlan.mockResolvedValueOnce(reconciled);
    show();
    await screen.findAllByRole("row");
    fireEvent.click(within(rowOf("work_item")).getByRole("button", { name: enCockpit.plan_tree.more }));
    fireEvent.click(screen.getByRole("menuitem", { name: enCockpit.plan_tree.delete }));
    const confirmBar = screen.getByRole("dialog", { name: enCockpit.plan_tree.delete });
    expect(confirmBar).toHaveTextContent("2");
    fireEvent.click(within(confirmBar).getByRole("button", { name: enCockpit.plan_tree.confirm }));
    await waitFor(() => expect(apiMock.deleteCockpitNode).toHaveBeenCalledWith("w1"));
    expect(apiMock.deleteModule).not.toHaveBeenCalled();
  });

  it("deletes a module through the module interface, after listing what goes with it", async () => {
    apiMock.getCockpitPlan.mockResolvedValueOnce(reconciled);
    show();
    await screen.findAllByRole("row");
    fireEvent.click(within(rowOf("module")).getByRole("button", { name: enCockpit.plan_tree.more }));
    fireEvent.click(screen.getByRole("menuitem", { name: enCockpit.plan_tree.delete }));
    const dialog = await screen.findByRole("alertdialog");
    // One work item, one payment, two issues on this module.
    expect(dialog).toHaveTextContent("Deletes 1 work items and 1 payments; 2 issues lose their filing and stay in the project.");
    const confirm = await within(dialog).findByRole("button", { name: "Delete module" });
    await waitFor(() => expect(confirm).toBeEnabled());
    fireEvent.click(confirm);
    await waitFor(() => expect(apiMock.deleteModule).toHaveBeenCalledWith("ws-1", "mod-1"));
    expect(apiMock.deleteCockpitNode).not.toHaveBeenCalled();
  });

  it("moves a work item to the module picked in the menu", async () => {
    apiMock.getCockpitPlan.mockResolvedValueOnce(reconciled);
    show();
    await screen.findAllByRole("row");
    fireEvent.click(within(rowOf("work_item")).getByRole("button", { name: enCockpit.plan_tree.more }));
    fireEvent.click(screen.getByRole("menuitem", { name: enCockpit.plan_tree.move }));
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "m2" } });
    await waitFor(() => expect(apiMock.moveCockpitWorkItem).toHaveBeenCalledWith("w1", expect.objectContaining({ parent_id: "m2" })));
  });

  it("shows the issue, workflow and allowed statuses when a move is refused", async () => {
    apiMock.getCockpitPlan.mockResolvedValueOnce(reconciled);
    apiMock.moveCockpitWorkItem.mockRejectedValueOnce({ status: 400, body: {
      code: "status_not_in_workflow", error: "status not in workflow", issue: "MUL-607",
      workflow_name: "研发流程", allowed_statuses: ["待办", "进行中"],
    } });
    show();
    await screen.findAllByRole("row");
    fireEvent.click(within(rowOf("work_item")).getByRole("button", { name: enCockpit.plan_tree.more }));
    fireEvent.click(screen.getByRole("menuitem", { name: enCockpit.plan_tree.move }));
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "m2" } });
    expect(await screen.findByRole("alert")).toHaveTextContent("MUL-607");
    expect(screen.getByRole("alert")).toHaveTextContent("研发流程");
    expect(screen.getByRole("alert")).toHaveTextContent("待办 / 进行中");
  });

  it("shows the server's own message when a plan write is refused", async () => {
    apiMock.getCockpitPlan.mockResolvedValueOnce(reconciled);
    apiMock.moveCockpitWorkItem.mockRejectedValueOnce({ status: 409, body: { error: "目标模块已满，无法移动" } });
    show();
    await screen.findAllByRole("row");
    fireEvent.click(within(rowOf("work_item")).getByRole("button", { name: enCockpit.plan_tree.more }));
    fireEvent.click(screen.getByRole("menuitem", { name: enCockpit.plan_tree.move }));
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "m2" } });
    expect(await screen.findByRole("alert")).toHaveTextContent("目标模块已满，无法移动");
  });

  it("gives a context-only row no structure controls", async () => {
    apiMock.getCockpitPlan.mockResolvedValueOnce({ ...reconciled, context_node_ids: ["m1"] });
    show();
    await screen.findAllByRole("row");
    const moduleRow = rowOf("module");
    expect(within(moduleRow).queryByRole("button", { name: enCockpit.plan_tree.add_child })).toBeNull();
    expect(within(moduleRow).queryByRole("button", { name: enCockpit.plan_tree.add_issue })).toBeNull();
    expect(within(moduleRow).queryByRole("button", { name: enCockpit.plan_tree.more })).toBeNull();
    // Its work item is still editable — only the ancestor is context.
    expect(within(rowOf("work_item")).getByRole("button", { name: enCockpit.plan_tree.more })).toBeInTheDocument();
  });

  it("selects a row from its name as well as its address", async () => {
    apiMock.getCockpitPlan.mockResolvedValueOnce(reconciled);
    const opened: string[] = [];
    show({ onSelect: (id) => opened.push(id) });
    await screen.findAllByRole("row");
    // The name is the row's widest click target; it used to be click-dead.
    fireEvent.click(within(rowOf("module")).getByRole("button", { name: "模块一" }));
    fireEvent.click(within(rowOf("work_item")).getByRole("button", { name: enCockpit.plan_tree.open_row.replace("{{code}}", "01.01.01") }));
    expect(opened).toEqual(["m1", "w1"]);
    // Neither click folded the row it selected.
    expect(rowOf("module")).toHaveAttribute("aria-expanded", "true");
  });

  it("selects a row name while structure writes are read-only", async () => {
    apiMock.getCockpitPlan.mockResolvedValueOnce(reconciled);
    const opened: string[] = [];
    show({ readOnly: true, onSelect: (id) => opened.push(id) });
    await screen.findAllByRole("row");
    // Opening a row is a read: a read-only scope must not make it dead.
    fireEvent.click(within(rowOf("module")).getByRole("button", { name: "模块一" }));
    expect(opened).toEqual(["m1"]);
  });

  it("only starts inline rename from the name when structure writes are open", async () => {
    apiMock.getCockpitPlan.mockResolvedValueOnce(reconciled);
    show({ readOnly: true });
    await screen.findAllByRole("row");
    fireEvent.doubleClick(within(rowOf("module")).getByRole("button", { name: "模块一" }));
    expect(within(rowOf("module")).queryByRole("textbox")).toBeNull();
  });

  it("moves a cursor with the arrow keys and hands the row over on Enter", async () => {
    apiMock.getCockpitPlan.mockResolvedValueOnce(reconciled);
    const opened: string[] = [];
    show({ onSelect: (id) => opened.push(id) });
    const grid = await screen.findByRole("treegrid");
    expect(rowOf("project")).toHaveAttribute("aria-level", "1");
    // The cursor starts on the first row; one step down lands on the module.
    fireEvent.keyDown(grid, { key: "ArrowDown" });
    await waitFor(() => expect(rowOf("module")).toHaveAttribute("data-active", "true"));
    // Arrowing is navigation, not selection: the page is not told yet.
    expect(opened).toEqual([]);
    fireEvent.keyDown(rowOf("module"), { key: "Enter" });
    expect(opened).toEqual(["m1"]);
  });

  it("expands and collapses the row under the cursor", async () => {
    apiMock.getCockpitPlan.mockResolvedValueOnce(reconciled);
    show();
    const grid = await screen.findByRole("treegrid");
    const workItem = () => rowOf("work_item");
    // Put the cursor on the first work item (project → module → work item).
    fireEvent.keyDown(grid, { key: "ArrowDown" });
    fireEvent.keyDown(grid, { key: "ArrowDown" });
    await waitFor(() => expect(workItem()).toHaveAttribute("data-active", "true"));
    fireEvent.keyDown(workItem(), { key: "ArrowRight" });
    expect(await screen.findByText(/首个任务/)).toBeInTheDocument();
    fireEvent.keyDown(workItem(), { key: "ArrowLeft" });
    await waitFor(() => expect(workItem()).toHaveAttribute("aria-expanded", "false"));
  });

  it("renders the plan's columns in table mode, with the issue tally", async () => {
    apiMock.getCockpitPlan.mockResolvedValueOnce(reconciled);
    show({ variant: "table", onPatchNode: () => {}, ownerSuggestions: ["李林"] });
    expect(await screen.findByRole("columnheader", { name: enCockpit.plan_tree.column_owner })).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: enCockpit.plan_tree.column_dates })).toBeInTheDocument();
    const workItem = rowOf("work_item");
    // 2 primary, 0 reference — the same tally the gantt and the finance grid quote.
    expect(within(workItem).getByText("2 primary · 0 reference")).toBeInTheDocument();
  });
});

describe("PlanTree delivery folders", () => {
  const withFolders = {
    ...reconciled,
    nodes: reconciled.nodes.map((node) => {
      if (node.id === "m1") return { ...node, directory_name: "01.01模块一" };
      if (node.id === "w1") return { ...node, directory_name: "01.01.01工作项一" };
      return node;
    }),
  };

  it("opens the folder a row's plan address and title name", async () => {
    apiMock.getCockpitPlan.mockResolvedValueOnce(withFolders);
    show();
    const row = (await screen.findAllByRole("row")).find((r) => r.getAttribute("data-kind") === "module")!;
    fireEvent.click(within(row).getByRole("button", { name: enCockpit.directories.open }));
    expect(pathActions.open).toHaveBeenCalledWith("/Volumes/Space/交付项目/01.01模块一");

    const item = (await screen.findAllByRole("row")).find((r) => r.getAttribute("data-kind") === "work_item")!;
    fireEvent.click(within(item).getByRole("button", { name: enCockpit.directories.copy }));
    expect(pathActions.copy).toHaveBeenCalledWith("/Volumes/Space/交付项目/01.01模块一/01.01.01工作项一");
  });

  it("disables the folder actions and says why when the project has no root", async () => {
    apiMock.getCockpitPlan.mockResolvedValueOnce(withFolders);
    apiMock.listProjects.mockResolvedValueOnce({ projects: [{ id: "proj-1", title: "P", collab_path: null }], total: 1 } as never);
    show();
    const row = (await screen.findAllByRole("row")).find((r) => r.getAttribute("data-kind") === "module")!;
    const open = within(row).getByRole("button", { name: enCockpit.directories.open });
    expect(open).toBeDisabled();
    expect(open).toHaveAttribute("title", enCockpit.directories.unavailable);
    expect(pathActions.open).not.toHaveBeenCalled();
  });

  it("never asks the disk for a folder state while rendering the tree", async () => {
    apiMock.getCockpitPlan.mockResolvedValueOnce(withFolders);
    show();
    await screen.findAllByRole("row");
    expect(apiMock.listPlanDirectories).not.toHaveBeenCalled();
  });

  it("hides the folder actions in a workspace without NAS", async () => {
    nasState.settings = { nas_enabled: false };
    apiMock.getCockpitPlan.mockResolvedValueOnce(withFolders);
    show();
    const row = (await screen.findAllByRole("row")).find((r) => r.getAttribute("data-kind") === "module")!;
    expect(within(row).queryByRole("button", { name: enCockpit.directories.open })).toBeNull();
    expect(within(row).queryByRole("button", { name: enCockpit.directories.copy })).toBeNull();
  });
});
