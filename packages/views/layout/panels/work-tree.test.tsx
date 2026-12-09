import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DragEndEvent } from "@dnd-kit/core";
import type { IssueViewPreference } from "@multica/core/api/schemas";
import { buildIssueStatusCatalog } from "@multica/core/issue-statuses/queries";
import { issueTableFacetsOptions } from "@multica/core/issues/queries";
import { NO_PROJECT_FACET_KEY, NO_PROJECT_ORDER_ID, NO_PROJECT_SIDEBAR_SOURCE, noProjectCountRequest } from "@multica/core/issues/sidebar-list";
import type { SidebarFolder } from "@multica/core/projects/folder-tree";
import { DropdownMenuItem } from "@multica/ui/components/ui/dropdown-menu";
import { registerProjectFoldersExtension, type ProjectFolders } from "../../extensions";
import { issueViewPreferenceOptions } from "@multica/core/issue-views/preferences";
import { setApiInstance } from "@multica/core/api";
import type { ApiClient } from "@multica/core/api/client";
import {
  DEFAULT_SIDEBAR_ISSUE_SETTINGS,
  DEFAULT_SIDEBAR_PROJECT_SETTINGS,
  type SidebarProjectSettings,
  useSidebarTreeStore,
} from "@multica/core/issues/stores/sidebar-tree-store";
import { SIDEBAR_PROJECTS_SCOPE } from "@multica/core/issues/sidebar-project-prefs";
import type { Project } from "@multica/core/types";
import { renderWithI18n } from "../../test/i18n";
import { ProjectsSection } from "./work-tree";

const apiMock = vi.hoisted(() => ({ putIssueViewPreference: vi.fn() }));

const openCreateIssue = vi.hoisted(() => vi.fn());
vi.mock("@multica/core/issues/stores/create-mode-store", () => ({
  openCreateIssueWithPreference: openCreateIssue,
}));

const dnd = vi.hoisted(() => ({ onDragEnd: undefined as ((event: DragEndEvent) => void) | undefined }));

vi.mock("@dnd-kit/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@dnd-kit/core")>();
  return {
    ...actual,
    DndContext: (props: React.ComponentProps<typeof actual.DndContext>) => {
      dnd.onDragEnd = props.onDragEnd;
      return <actual.DndContext {...props} />;
    },
  };
});
vi.mock("@multica/core/issue-statuses/hooks", () => ({
  useIssueStatuses: () => buildIssueStatusCatalog([]),
}));
const nav = vi.hoisted(() => ({ searchParams: null as URLSearchParams | null }));
vi.mock("../../navigation", () => ({
  AppLink: ({
    children,
    href,
    newTabTitle: _newTabTitle,
    ...props
  }: { children: ReactNode; href: string; newTabTitle?: string } & React.ComponentProps<"a">) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
  useWarmRoute: () => undefined,
  useNavigation: () => ({ searchParams: nav.searchParams, pathname: "/acme/issues", push: vi.fn() }),
}));
vi.mock("@multica/ui/components/common/tooltip-hint", () => ({
  TooltipHint: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("@multica/core/paths", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@multica/core/paths")>();
  return { ...actual, useWorkspacePaths: () => actual.paths.workspace("acme") };
});

const project = (id: string, title: string): Project =>
  ({ id, title, status: "in_progress", issue_count: 4, done_count: 1 }) as Project;
const PROJECTS = [project("p1", "Desktop"), project("p2", "Mobile"), project("p3", "Web")];

const MODULE_RECORD = {
  id: "mod-record-2",
  workspace_id: "ws-1",
  project_id: "p1",
  title: "Docking",
  description: null,
  position: 0,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
  issue_count: 0,
  done_count: 0,
};

/** The project-scoped plan read the tree makes. Ids deliberately sort against
 *  the codes, so a list ordered by anything but the plan reads backwards. */
function planData() {
  return {
    workspace_id: "ws-1",
    scope: { project_id: "p1", module_id: null, project_title: "Desktop", module_title: "" },
    cockpit: { id: "cp", workspace_id: "ws-1", title: "Desktop", goal_date: null, plan_reconciled_at: "2026-11-20T00:00:00Z" },
    actor: { user_id: "u1", role: "owner", is_human: true },
    has_meeting_workflows: false,
    has_stable_bindings: false,
    complete: true,
    nodes: [
      { id: "row-b", code: "01.02", name: "Docking", kind: "module", parent_id: null, position: 1, module_id: "mod-record-2", project_id: "p1" },
      { id: "wi-b1", code: "01.02.02", name: "Cohort handover", kind: "work_item", parent_id: "row-b", position: 1 },
      { id: "wi-b0", code: "01.02.01", name: "Interface draft", kind: "work_item", parent_id: "row-b", position: 0 },
      { id: "row-a", code: "01.01", name: "Parser", kind: "module", parent_id: null, position: 0, module_id: "mod-record-1", project_id: "p1" },
      { id: "wi-a0", code: "01.01.01", name: "Grammar pass", kind: "work_item", parent_id: "row-a", position: 0 },
    ],
    task_counts: [],
    context_node_ids: [],
    payments: [],
    milestones: [],
    node_index: [],
  };
}

afterEach(() => registerProjectFoldersExtension(null));

const GROWTH: SidebarFolder = { id: "f1", name: "Growth", parent_id: null };
const ADS: SidebarFolder = { id: "f2", name: "Ads", parent_id: "f1" };
const moveProject = vi.fn();

/** Registers folders the way packages/ee provides them. */
function provideFolders(folders: SidebarFolder[], folderOf: Record<string, string> = {}, canFile = true) {
  moveProject.mockReset();
  const value: ProjectFolders = {
    folders,
    folderOf: new Map(Object.entries(folderOf)),
    canFile,
    moveProject,
    labels: { group: "Folder", noFolder: "No folder", empty: "No projects", addTo: (name) => `Add to ${name}` },
  };
  registerProjectFoldersExtension({
    useProjectFolders: () => value,
    AddMenuItems: ({ parent }) => <DropdownMenuItem>{parent ? "New subfolder" : "New folder"}</DropdownMenuItem>,
    FolderMenu: () => null,
    ProjectMenuItems: () => null,
    CreateProjectField: () => null,
    Host: () => null,
  });
}

const nodeDetail = {
  workspace_id: "ws-1",
  scope: { project_id: null, module_id: null, project_title: "", module_title: "" },
  cockpit: null,
  actor: { user_id: "u1", role: "owner", is_human: true },
  has_meeting_workflows: false,
  has_stable_bindings: false,
  node: null as Record<string, unknown> | null,
  ancestors: [] as Array<Record<string, unknown>>,
  children_count: 0,
  scope_match: true,
  binding: null as Record<string, unknown> | null,
  node_index: [],
  payments: { items: [], total: 0, next_cursor: null },
  payment_total: 0,
  meetings: { items: [], total: 0, next_cursor: null },
};

const savedPrefs = (prefs: Record<string, unknown>): IssueViewPreference => ({
  scope_type: "sidebar_projects",
  scope_id: "u1",
  updated_at: "2026-10-31T00:00:00Z",
  prefs: { hidden: [], order: [], ...prefs },
});

/** API mocks at the client boundary: these are the reads the tree really
 *  makes — the plan (modules + work items), the node detail for `?node=`,
 *  and the module records for the unreconciled fallback. */
function installApi(overrides: Partial<Record<string, unknown>> = {}) {
  // `api` is a proxy over a singleton, so mocking at the client boundary is
  // `setApiInstance` — replacing the `api` export would bypass the proxy.
  setApiInstance({
    putIssueViewPreference: apiMock.putIssueViewPreference,
    getIssueViewPreference: vi.fn(() => new Promise(() => {})),
    listIssueTableFacets: vi.fn(async () => ({ query_fingerprint: "", total: 0, facets: [] })),
    getCockpitPlan: vi.fn(async () => planData()),
    getCockpitNodeDetail: vi.fn(async () => nodeDetail),
    listModules: vi.fn(async () => ({ modules: [MODULE_RECORD], total: 1 })),
    listIssues: vi.fn(async () => ({ issues: [], total: 0 })),
    ...overrides,
  } as unknown as ApiClient);
}

/** `path` is the project page for Desktop unless given otherwise — the
 *  cockpit's own address uses `?node=` too, and the tree must only answer
 *  it on a project page. */
function renderSection(
  path = "/acme/projects/p1",
  projects = PROJECTS,
  projectSettings: Partial<SidebarProjectSettings> = {},
  order: string[] = ["p9"],
) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(issueTableFacetsOptions("ws-1", noProjectCountRequest([])).queryKey, {
    query_fingerprint: "",
    total: 7,
    facets: [{ kind: "project", values: [{ key: NO_PROJECT_FACET_KEY, count: 7 }] }],
  });
  qc.setQueryData(
    issueViewPreferenceOptions("ws-1", SIDEBAR_PROJECTS_SCOPE).queryKey,
    savedPrefs({
      projects: { ...DEFAULT_SIDEBAR_PROJECT_SETTINGS, ordering: "name", showCount: true, ...projectSettings },
      issues: DEFAULT_SIDEBAR_ISSUE_SETTINGS,
      order,
    }),
  );
  renderWithI18n(
    <QueryClientProvider client={qc}>
      <ProjectsSection
        wsId="ws-1"
        pathname={path}
        projects={projects}
        totalProjects={4}
        plainRowsLit
      />
    </QueryClientProvider>,
  );
}

const expandDesktop = () =>
  fireEvent.click(screen.getByRole("button", { name: "Show or hide Desktop's modules and work items" }));

beforeEach(() => {
  useSidebarTreeStore.setState({ expanded: [], projectsCollapsed: false });
  nav.searchParams = null;
  apiMock.putIssueViewPreference
    .mockReset()
    .mockImplementation(async ({ prefs }: { prefs: Record<string, unknown> }) => savedPrefs(prefs));
  installApi();
});

const rowNames = () =>
  screen.getAllByRole("button", { name: /^(No project|Show or hide .+'s modules and work items)$/ })
    .map((row) => row.getAttribute("aria-label")?.match(/^Show or hide (.+)'s modules and work items$/)?.[1] ?? "No project");

describe("ProjectsSection", () => {
  it("keeps the row-level behaviors the tree always had", () => {
    renderSection();
    expect(screen.getAllByText("3")).toHaveLength(3);

    fireEvent.click(screen.getByRole("button", { name: "Show or hide Mobile's modules and work items" }));
    expect(useSidebarTreeStore.getState().expanded).toEqual(["project:p2"]);
    expect(screen.getAllByRole("button", { name: "Project display" })).toHaveLength(1);
  });

  it("saves a manual order for every device, keeping hidden projects after the shown ones", async () => {
    renderSection();
    act(() => dnd.onDragEnd?.({ active: { id: "p3" }, over: { id: "p1" } } as DragEndEvent));
    await waitFor(() => expect(apiMock.putIssueViewPreference).toHaveBeenCalledTimes(1));
    const { prefs } = apiMock.putIssueViewPreference.mock.calls[0]![0];
    expect(prefs.order).toEqual([NO_PROJECT_ORDER_ID, "p3", "p1", "p2", "p9"]);
    expect(prefs.projects.ordering).toBe("manual");
  });

  it("files projects under their folders, which only expand", () => {
    provideFolders([GROWTH], { p2: "f1" });
    renderSection("/acme/issues", [project("p1", "Desktop"), project("p2", "Mobile")], {}, []);
    expect(screen.queryByRole("link", { name: "Mobile" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Growth" }));
    expect(useSidebarTreeStore.getState().expanded).toEqual(["folder:f1"]);
    const mobile = screen.getByRole("link", { name: "Mobile" });
    expect(mobile.closest("ul")).toHaveAttribute("id", screen.getByRole("button", { name: "Growth" }).getAttribute("aria-controls"));
    expect(rowNames()).toEqual(["No project", "Mobile", "Desktop"]);
  });

  it("keeps an empty folder so projects can be filed in it", () => {
    provideFolders([GROWTH]);
    renderSection("/acme/issues", PROJECTS, {}, []);
    fireEvent.click(screen.getByRole("button", { name: "Growth" }));
    expect(screen.getByText("No projects")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add to Growth" })).toBeInTheDocument();
  });

  it("hides a folder whose projects the settings hide", () => {
    provideFolders([GROWTH], { p2: "f1" });
    renderSection("/acme/issues", [project("p1", "Desktop")], {}, []);
    expect(screen.queryByRole("button", { name: "Growth" })).toBeNull();
  });

  it("files a project dropped on a folder", () => {
    provideFolders([GROWTH]);
    renderSection("/acme/issues", PROJECTS, {}, []);
    act(() => dnd.onDragEnd?.({ active: { id: "p1" }, over: { id: "folder-drop:f1" } } as DragEndEvent));
    expect(moveProject).toHaveBeenCalledWith("p1", "f1");
    expect(apiMock.putIssueViewPreference).not.toHaveBeenCalled();
  });

  it("moves a project dragged out of its folder to the top level, where it was dropped", async () => {
    useSidebarTreeStore.setState({ expanded: ["folder:f1"] });
    provideFolders([GROWTH], { p2: "f1" });
    renderSection("/acme/issues", PROJECTS, {}, []);
    act(() => dnd.onDragEnd?.({ active: { id: "p2" }, over: { id: "p3" } } as DragEndEvent));
    expect(moveProject).toHaveBeenCalledWith("p2", null);
    await waitFor(() => expect(apiMock.putIssueViewPreference).toHaveBeenCalledTimes(1));
    const { prefs } = apiMock.putIssueViewPreference.mock.calls[0]![0];
    expect(prefs.order).toEqual([NO_PROJECT_ORDER_ID, "f1", "p1", "p2", "p3"]);
  });

  it("files nothing while filing is unavailable, but still lets projects out", () => {
    useSidebarTreeStore.setState({ expanded: ["folder:f1"] });
    provideFolders([GROWTH], { p2: "f1" }, false);
    renderSection("/acme/issues", PROJECTS, {}, []);
    expect(screen.queryByRole("button", { name: "Add to Growth" })).toBeNull();
    act(() => dnd.onDragEnd?.({ active: { id: "p1" }, over: { id: "folder-drop:f1" } } as DragEndEvent));
    act(() => dnd.onDragEnd?.({ active: { id: "p3" }, over: { id: "p2" } } as DragEndEvent));
    expect(moveProject).not.toHaveBeenCalled();
    act(() => dnd.onDragEnd?.({ active: { id: "p2" }, over: { id: "p3" } } as DragEndEvent));
    expect(moveProject).toHaveBeenCalledWith("p2", null);
  });

  it("nests subfolders under their folder, before its projects", () => {
    useSidebarTreeStore.setState({ expanded: ["folder:f1", "folder:f2"] });
    provideFolders([ADS, GROWTH], { p1: "f2", p2: "f1" });
    renderSection("/acme/issues", PROJECTS, {}, []);
    const ads = screen.getByRole("button", { name: "Ads" });
    expect(ads.closest("ul")).toHaveAttribute("id", screen.getByRole("button", { name: "Growth" }).getAttribute("aria-controls"));
    expect(screen.getByRole("link", { name: "Desktop" }).closest("ul")).toHaveAttribute("id", ads.getAttribute("aria-controls"));
    expect(rowNames()).toEqual(["No project", "Desktop", "Mobile", "Web"]);
  });

  it("offers a project or a subfolder from a folder's add button", async () => {
    provideFolders([GROWTH]);
    renderSection("/acme/issues", PROJECTS, {}, []);
    fireEvent.click(screen.getByRole("button", { name: "Add to Growth" }));
    const menu = await screen.findByRole("menu");
    const items = Array.from(menu.querySelectorAll('[role="menuitem"]'), (el) => el.textContent?.trim());
    expect(items).toEqual(["New project", "New subfolder"]);
  });

  it("files a project dropped on a subfolder, and sorts rows within one", async () => {
    useSidebarTreeStore.setState({ expanded: ["folder:f1", "folder:f2"] });
    provideFolders([GROWTH, ADS], { p1: "f2", p2: "f2" });
    renderSection("/acme/issues", PROJECTS, {}, []);
    act(() => dnd.onDragEnd?.({ active: { id: "p3" }, over: { id: "folder-drop:f2" } } as DragEndEvent));
    expect(moveProject).toHaveBeenCalledWith("p3", "f2");

    act(() => dnd.onDragEnd?.({ active: { id: "p2" }, over: { id: "p1" } } as DragEndEvent));
    await waitFor(() => expect(apiMock.putIssueViewPreference).toHaveBeenCalledTimes(1));
    const { prefs } = apiMock.putIssueViewPreference.mock.calls[0]![0];
    expect(prefs.order).toEqual([NO_PROJECT_ORDER_ID, "f1", "f2", "p2", "p1", "p3"]);
  });

  it("adds the extension's items to the section's add menu", async () => {
    provideFolders([]);
    renderSection();
    fireEvent.click(screen.getByRole("button", { name: "New project" }));
    const menu = await screen.findByRole("menu");
    const items = Array.from(menu.querySelectorAll('[role="menuitem"]'), (el) => el.textContent?.trim());
    expect(items).toEqual(["New project", "New folder"]);
  });

  it("opens a new project straight from the add button without folders", () => {
    renderSection();
    fireEvent.click(screen.getByRole("button", { name: "New project" }));
    expect(screen.queryByRole("menu")).toBeNull();
  });

  // dnd-kit stops the release's click at the document without cancelling
  // it. Where React listens below the document (Desktop), it never sees that
  // click, so the row must not wait for it before opening on the next one.
  it("does not open the project released at the end of a drag, and opens it on the next click", async () => {
    renderSection();
    const row = screen.getByRole("link", { name: "Mobile" });
    const pointer = { isPrimary: true, button: 0, clientX: 30, clientY: 100 };
    fireEvent.pointerDown(row, pointer);
    fireEvent.pointerMove(document, { ...pointer, clientY: 110 });
    fireEvent.pointerUp(document, { ...pointer, clientY: 110 });

    expect(fireEvent.click(row)).toBe(false);

    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(fireEvent.click(row)).toBe(true);
  });

  it("creates an issue in a project from its row", () => {
    renderSection();
    fireEvent.click(screen.getByRole("button", { name: "New issue in Mobile" }));
    expect(openCreateIssue).toHaveBeenCalledWith({ project_id: "p2" });
  });

  it("lists issues outside every project under No project, which only expands", () => {
    renderSection();
    expect(screen.queryByRole("link", { name: "No project" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "No project" }));
    expect(useSidebarTreeStore.getState().expanded).toEqual([NO_PROJECT_SIDEBAR_SOURCE]);
    expect(screen.getByRole("button", { name: "No project" })).toHaveAttribute("aria-expanded", "true");
    expect(document.querySelector(`[data-sidebar-list="${NO_PROJECT_SIDEBAR_SOURCE}"]`)).not.toBeNull();
  });

  it("counts the open issues outside every project", () => {
    renderSection("/acme/issues", PROJECTS, { showCount: true });
    expect(screen.getByRole("button", { name: "No project" }).parentElement).toHaveTextContent("7");
  });

  it("hides counts when disabled", () => {
    renderSection("/acme/issues", PROJECTS, { showCount: false });
    expect(screen.queryByText("3")).toBeNull();
    expect(screen.getByRole("button", { name: "No project" }).parentElement).not.toHaveTextContent("7");
  });

  it("creates an issue without a project from the No project row", () => {
    renderSection();
    openCreateIssue.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "New issue without a project" }));
    expect(openCreateIssue).toHaveBeenCalledWith({ project_id: null });
  });

  it("lists No project first, and saves where it is dragged", async () => {
    renderSection();
    expect(rowNames()).toEqual(["No project", "Desktop", "Mobile", "Web"]);

    act(() => dnd.onDragEnd?.({ active: { id: NO_PROJECT_ORDER_ID }, over: { id: "p2" } } as DragEndEvent));
    await waitFor(() => expect(apiMock.putIssueViewPreference).toHaveBeenCalledTimes(1));
    const { prefs } = apiMock.putIssueViewPreference.mock.calls[0]![0];
    expect(prefs.order).toEqual(["p1", "p2", NO_PROJECT_ORDER_ID, "p3", "p9"]);
    expect(prefs.projects.ordering).toBe("manual");
  });

  it("keeps No project where it was dragged", () => {
    renderSection("/acme/issues", PROJECTS, { ordering: "manual" }, ["p1", NO_PROJECT_ORDER_ID, "p2", "p3"]);
    expect(rowNames()).toEqual(["Desktop", "No project", "Mobile", "Web"]);
  });

  it("leaves out No project when its setting is off", () => {
    renderSection("/acme/issues", PROJECTS, { showNoProject: false });
    expect(screen.queryByRole("button", { name: "No project" })).toBeNull();
  });

  it("collapses from the section label", () => {
    renderSection();
    fireEvent.click(screen.getByRole("button", { name: "Projects" }));
    expect(useSidebarTreeStore.getState().projectsCollapsed).toBe(true);
  });

  it("keeps the view-all link when the filter matches no projects", () => {
    renderSection("/acme/projects/p1", []);

    // No rows means no empty list above the link — just the way into all of them.
    expect(screen.queryByText("Desktop")).toBeNull();
    expect(screen.getByRole("link", { name: "View all 4 projects" })).toHaveAttribute(
      "href",
      "/acme/projects",
    );
  });
});

describe("a project's tree under the Work panel", () => {
  it("lists modules and work items, never tasks, and asks for no issue list", async () => {
    const listIssues = vi.fn(async () => ({ issues: [], total: 0 }));
    installApi({ listIssues });
    renderSection();
    expandDesktop();

    // Plan order: 01.01 before 01.02 — the fixture's row ids sort the other way.
    expect(await screen.findByText("01.01 Parser")).toBeInTheDocument();
    expect(screen.getByText("01.02 Docking")).toBeInTheDocument();
    expect(screen.getByText("No module")).toBeInTheDocument();
    // No task row, and no task read behind one.
    expect(screen.queryByText("Grammar pass")).toBeNull();
    expect(listIssues).not.toHaveBeenCalled();
  });

  it("expands a module to its work items in plan order, and itself never appears among them", async () => {
    renderSection();
    expandDesktop();
    fireEvent.click(await screen.findByRole("button", { name: "Show or hide module Docking's work items" }));

    const rows = await screen.findAllByText(/^01\.02\.0/);
    expect(rows.map((row) => row.textContent)).toEqual(["01.02.01 Interface draft", "01.02.02 Cohort handover"]);
    expect(screen.getAllByText("01.02 Docking")).toHaveLength(1);
  });

  it("caps a module's work items and points the rest at the project page", async () => {
    const many = planData();
    const items = Array.from({ length: 25 }, (_, i) => ({
      id: `wi-cap-${i}`,
      code: `01.01.${String(i + 1).padStart(2, "0")}`,
      name: `Cap ${i + 1}`,
      kind: "work_item",
      parent_id: "row-a",
      position: i,
    }));
    many.nodes = [many.nodes[0]!, many.nodes[3]!, ...items];
    installApi({ getCockpitPlan: vi.fn(async () => many) });
    renderSection();
    expandDesktop();
    fireEvent.click(await screen.findByRole("button", { name: "Show or hide module Parser's work items" }));

    expect(await screen.findByText("01.01.20 Cap 20")).toBeInTheDocument();
    expect(screen.queryByText("01.01.21 Cap 21")).toBeNull();
    const more = screen.getByText("View all 25 in the project");
    expect(more.closest("a")).toHaveAttribute("href", expect.stringContaining("node=row-a"));
  });

  it.each([false, true])("opens and highlights the work item named in the URL (filed: %s)", async (filed) => {
    if (filed) provideFolders([GROWTH, ADS], { p1: "f2" });
    const detail = structuredClone(nodeDetail);
    detail.node = { id: "wi-b0", code: "01.02.01", name: "Interface draft", kind: "work_item" };
    detail.binding = { project_id: "p1", module_id: "mod-record-2", eligible: true, reason: "" };
    const nodeDetailRead = vi.fn(async () => detail);
    installApi({ getCockpitNodeDetail: nodeDetailRead });
    nav.searchParams = new URLSearchParams({ node: "wi-b0" });
    renderSection();

    // Arrival opens the project and the module holding the selection.
    await waitFor(() => expect(useSidebarTreeStore.getState().expanded).toContain("project:p1"));
    const workItem = await screen.findByText("01.02.01 Interface draft");
    expect(workItem.closest("a")).toHaveAttribute("href", expect.stringContaining("node=wi-b0"));
    expect(workItem.closest("a")).toHaveAttribute("aria-current", "page");
    if (filed) expect(useSidebarTreeStore.getState().expanded).toEqual(
      expect.arrayContaining(["folder:f1", "folder:f2", "project:p1", "plan-module:row-b"]),
    );
    // The module row links to its own row, not to the bare project page.
    const moduleRow = screen.getByText("01.02 Docking").closest("a")!;
    expect(moduleRow).toHaveAttribute("href", expect.stringContaining("node=row-b"));
    expect(moduleRow).not.toHaveAttribute("aria-current");
    useSidebarTreeStore.setState({ expanded: [] });
  });

  it("ignores ?node= on a page that is not the project's own", async () => {
    // The cockpit's address carries `?node=` for its own rows. Opening one
    // there must not open this project or light up a row — every row links
    // to the project page, so the highlight would lead somewhere else.
    const nodeDetailRead = vi.fn(async () => nodeDetail);
    installApi({ getCockpitNodeDetail: nodeDetailRead });
    nav.searchParams = new URLSearchParams({ node: "wi-b0" });
    renderSection("/acme/cockpit");

    await screen.findByText("Desktop");
    expect(useSidebarTreeStore.getState().expanded).toEqual([]);
    expect(screen.queryByText("01.02.01 Interface draft")).toBeNull();
    expect(nodeDetailRead).not.toHaveBeenCalled();
  });

  it("lights up the unfiled row for ?node=none", async () => {
    nav.searchParams = new URLSearchParams({ node: "none" });
    renderSection();
    // Arrival with a selection opens the project on its own.
    await waitFor(() => expect(useSidebarTreeStore.getState().expanded).toContain("project:p1"));

    const unfiled = await screen.findByText("No module");
    expect(unfiled.closest("a")).toHaveAttribute("href", expect.stringContaining("node=none"));
    expect(unfiled.closest("a")).toHaveAttribute("aria-current", "page");
  });

  it("reads a row with no kind field from its parents, like the plan does", async () => {
    // An older board's detail carries no `kind`; depth is the only level
    // signal, and it must not fall back to reading the code.
    const detail = structuredClone(nodeDetail);
    detail.node = { id: "wi-b0", code: "01.02.01", name: "Interface draft" };
    detail.ancestors = [{ id: "root", code: "01", name: "Desktop" }, { id: "row-b", code: "01.02", name: "Docking" }];
    detail.binding = { project_id: "p1", module_id: "mod-record-2", eligible: true, reason: "" };
    installApi({ getCockpitNodeDetail: vi.fn(async () => detail) });
    nav.searchParams = new URLSearchParams({ node: "wi-b0" });
    renderSection();

    await waitFor(() => expect(useSidebarTreeStore.getState().expanded).toContain("project:p1"));
    const workItem = await screen.findByText("01.02.01 Interface draft");
    expect(workItem.closest("a")).toHaveAttribute("aria-current", "page");
    useSidebarTreeStore.setState({ expanded: [] });
  });

  it("lights up the module row itself for a converted ?module= selection", async () => {
    const detail = structuredClone(nodeDetail);
    detail.node = { id: "row-a", code: "01.01", name: "Parser", kind: "module", module_id: "mod-record-1", project_id: "p1" };
    detail.binding = { project_id: "p1", module_id: "mod-record-1", eligible: true, reason: "" };
    installApi({ getCockpitNodeDetail: vi.fn(async () => detail) });
    nav.searchParams = new URLSearchParams({ node: "row-a" });
    renderSection();

    await waitFor(() => expect(useSidebarTreeStore.getState().expanded).toContain("project:p1"));
    expect((await screen.findByText("01.01 Parser")).closest("a")).toHaveAttribute("aria-current", "page");
    useSidebarTreeStore.setState({ expanded: [] });
  });

  it("falls back to the module records when the read says it is incomplete", async () => {
    // A read with `complete: false` is a partial plan; its module order and
    // work items cannot be trusted, so the tree shows the module records.
    installApi({ getCockpitPlan: vi.fn(async () => ({ ...planData(), complete: false })) });
    renderSection();
    expandDesktop();

    expect(await screen.findByText("Docking")).toBeInTheDocument();
    expect(screen.queryByText("No module")).toBeNull();
    expect(screen.queryByText(/^01\.0/)).toBeNull();
  });

  it("falls back to the module records when the board has not been reconciled", async () => {
    const unreconciled = { ...planData(), cockpit: { ...planData().cockpit!, plan_reconciled_at: null } };
    installApi({ getCockpitPlan: vi.fn(async () => unreconciled) });
    renderSection();
    expandDesktop();

    const fallbackRow = await screen.findByText("Docking");
    expect(fallbackRow.closest("a")).toHaveAttribute("href", expect.stringContaining("module=mod-record-2"));
    expect(screen.queryByText("No module")).toBeNull();
  });

  it("falls back the same way when the plan read fails outright", async () => {
    installApi({ getCockpitPlan: vi.fn(async () => { throw new Error("offline"); }) });
    renderSection();
    expandDesktop();
    expect(await screen.findByText("Docking")).toBeInTheDocument();
    expect(screen.queryByText(/could not|failed/i)).toBeNull();
  });
});
