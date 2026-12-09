"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useSyncExternalStore, type MouseEvent, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  DndContext,
  PointerSensor,
  closestCenter,
  pointerWithin,
  useDroppable,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
} from "@dnd-kit/core";
import { SortableContext, arrayMove, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { restrictToFirstScrollableAncestor, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import { CSS } from "@dnd-kit/utilities";
import { Blocks, Folder, FolderKanban, FolderMinus, FolderOpen, ListTree, Plus } from "@multica/ui/icons";
import { cn } from "@multica/ui/lib/utils";
import { IconButton } from "@multica/ui/components/common/icon-button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@multica/ui/components/ui/dropdown-menu";
import { useAuthStore } from "@multica/core/auth";
import { cockpitNodeDetailOptions, cockpitPlanOptions, EMPTY_COCKPIT_SCOPE } from "@multica/core/cockpit";
import { moduleListOptions } from "@multica/core/modules/queries";
import { formatModuleTitle, formatProjectTitle } from "@multica/core/projects/coded-title";
import { useIssueStatuses } from "@multica/core/issue-statuses/hooks";
import { issueKeys, issueTableFacetsOptions, sidebarIssuesOptions } from "@multica/core/issues/queries";
import { filterDependencyState, statusCatalogSource } from "@multica/core/issues/surface/filter-dependency";
import {
  NO_PROJECT_FACET_KEY,
  NO_PROJECT_ORDER_ID,
  NO_PROJECT_SIDEBAR_SOURCE,
  SIDEBAR_FIRST_PAGE,
  noProjectCountRequest,
  noProjectSidebarRequest,
  projectSidebarSource,
  type SidebarIssuesRequest,
} from "@multica/core/issues/sidebar-list";
import { useSidebarProjectPrefs, useUpdateSidebarProjectPrefs } from "@multica/core/issues/sidebar-project-prefs";
import { openCreateIssueWithPreference } from "@multica/core/issues/stores/create-mode-store";
import { useSidebarKeptStore } from "@multica/core/issues/stores/sidebar-kept-store";
import { useSidebarTreeStore, type SidebarIssueSettings } from "@multica/core/issues/stores/sidebar-tree-store";
import { useModalStore } from "@multica/core/modals";
import { useWorkspacePaths } from "@multica/core/paths";
import {
  projectFolderTreeKey,
  sidebarProjectRowIds,
  sidebarProjectRows,
  type SidebarFolderChild,
  type SidebarFolderRow,
  type SidebarProjectRow,
} from "@multica/core/projects/folder-tree";
import type { Issue, ListIssuesResponse, Project } from "@multica/core/types";
import { planModuleGroups, type PlanModuleGroup } from "../../plan-tree/plan-rows";
import { useNavigation } from "../../navigation";
import { useT } from "../../i18n";
import {
  PANEL_ROW_CLASS,
  PanelCount,
  PanelDisclosure,
  PanelLink,
  PanelList,
  PanelSection,
  isPathWithin,
  panelRowStateClass,
} from "../panel-nav";
import { ProjectIcon } from "../../projects/components/project-icon";
import { ProjectMenu } from "../../projects/components/project-row-actions";
import { getProjectFoldersExtension, useProjectFolders, type ProjectFolders } from "../../extensions";
import { shouldOpenRowMenu, useRowMenu } from "../../common/point-menu";
import { CollectionRowContext } from "../collection-list/row-context";
import { useDragClickGuard } from "../use-drag-click-guard";
import { ProjectsSectionSettings, SECTION_SETTINGS_REVEAL_CLASS } from "./sidebar-settings";
import { PrivateProjectLock, SidebarIssueList, TreeRow, TreeToggleRow } from "./sidebar-tree";

const DRAG_MODIFIERS = [restrictToVerticalAxis, restrictToFirstScrollableAncestor];

function useExpanded(key: string) {
  const expanded = useSidebarTreeStore((s) => s.expanded.includes(key));
  const setExpanded = useSidebarTreeStore((s) => s.setExpanded);
  return [expanded, (next: boolean) => setExpanded(key, next)] as const;
}

function usePrefetch(wsId: string, source: string, request: SidebarIssuesRequest | null | undefined) {
  const qc = useQueryClient();
  return () => {
    if (request) void qc.prefetchQuery(sidebarIssuesOptions(wsId, source, request, SIDEBAR_FIRST_PAGE));
  };
}

/** Hovering a project warms the read its expansion will make: the same plan
 *  query the project page's left column uses, so the two share one cache. */
function usePrefetchPlan(wsId: string, projectId: string) {
  const qc = useQueryClient();
  return () => {
    void qc.prefetchQuery(cockpitPlanOptions(wsId, { projectId, moduleId: null }));
  };
}

export interface IssueInTree {
  /** `null` when no expanded row lists the issue. */
  issueId: string | null;
  /** The sidebar sources of the expanded rows that list or keep it. */
  sources: readonly string[];
}

const NOT_IN_TREE: IssueInTree = { issueId: null, sources: [] };

function hasPrefix(key: readonly unknown[], prefix: readonly unknown[]): boolean {
  return prefix.every((part, i) => key[i] === part);
}

/**
 * Whether a cache entry can change `useIssueInTree`'s answer: a sidebar list,
 * or the detail of an issue a list keeps.
 */
function readsIntoTree(wsId: string, key: readonly unknown[]): boolean {
  if (hasPrefix(key, issueKeys.sidebarAll(wsId))) return true;
  const detail = issueKeys.detail(wsId, "");
  if (key.length !== detail.length || !hasPrefix(key, detail.slice(0, -1))) return false;
  const id = key[detail.length - 1];
  return Object.values(useSidebarKeptStore.getState().held).some((held) => held.id === id);
}

/**
 * Where the expanded rows list or keep the issue under `ref` — its UUID, or
 * an identifier like `MUL-123` matched case-insensitively as the server does.
 */
export function useIssueInTree(wsId: string, ref: string | null): IssueInTree {
  const qc = useQueryClient();
  const cache = qc.getQueryCache();
  const subscribe = useCallback(
    (onChange: () => void) => {
      // Only events on the entries the answer reads. Opening an issue mounts
      // hundreds of observers elsewhere in the cache, and rescanning the
      // whole cache for each of them blocked the main thread for seconds,
      // more the longer the session had filled the cache (MUL-9375).
      const unsubscribeCache = cache.subscribe((event) => {
        if (readsIntoTree(wsId, event.query.queryKey)) onChange();
      });
      const unsubscribeKept = useSidebarKeptStore.subscribe(onChange);
      return () => {
        unsubscribeCache();
        unsubscribeKept();
      };
    },
    [cache, wsId],
  );
  // The snapshot is a string so an unchanged answer compares equal.
  const snapshot = useSyncExternalStore(subscribe, () => {
    if (!ref) return "";
    const identifier = ref.toUpperCase();
    const matches = (issue: Issue) => issue.id === ref || issue.identifier.toUpperCase() === identifier;
    const sourceAt = issueKeys.sidebarAll(wsId).length;
    const shown = (queryKey: readonly unknown[]) =>
      cache.findAll({ queryKey }).filter((query) => query.getObserversCount() > 0);
    let issueId: string | null = null;
    const sources = new Set<string>();
    for (const query of shown(issueKeys.sidebarAll(wsId))) {
      const issue = (query.state.data as ListIssuesResponse | undefined)?.issues?.find(matches);
      if (!issue) continue;
      issueId = issue.id;
      sources.add(String(query.queryKey[sourceAt]));
    }
    // A shown list keeps the open issue its query dropped (`useKeptActiveItem`).
    for (const [list, held] of Object.entries(useSidebarKeptStore.getState().held)) {
      const issue = qc.getQueryData<Issue>(issueKeys.detail(wsId, held.id));
      if (!issue || !matches(issue) || shown([...issueKeys.sidebarAll(wsId), list]).length === 0) continue;
      issueId = issue.id;
      sources.add(list);
    }
    return issueId ? [issueId, ...sources].join("\n") : "";
  });
  return useMemo(() => {
    if (!snapshot) return NOT_IN_TREE;
    const [issueId, ...sources] = snapshot.split("\n");
    return { issueId: issueId!, sources };
  }, [snapshot]);
}

interface ProjectsSectionProps {
  wsId: string;
  pathname: string;
  /** Already filtered and ordered by the section's settings. */
  projects: readonly Project[];
  totalProjects: number;
  plainRowsLit: boolean;
  activeIssueId?: string | null;
  /** The one list that lights the open issue. */
  litSource?: string | null;
  /** The row, a project's or "No project", that marks the open issue no list shows. */
  locatedSource?: string | null;
}

export function ProjectsSection({
  wsId,
  pathname,
  projects,
  totalProjects,
  plainRowsLit,
  activeIssueId = null,
  litSource = null,
  locatedSource = null,
}: ProjectsSectionProps) {
  const { t } = useT("layout");
  const p = useWorkspacePaths();
  const collapsed = useSidebarTreeStore((s) => s.projectsCollapsed);
  const setCollapsed = useSidebarTreeStore((s) => s.setProjectsCollapsed);
  const setExpanded = useSidebarTreeStore((s) => s.setExpanded);
  const locate = useSidebarTreeStore((s) => s.locate);
  const { projectSettings, issueSettings, projectOrder } = useSidebarProjectPrefs(wsId);
  const updatePrefs = useUpdateSidebarProjectPrefs(wsId);
  const folders = useProjectFolders(wsId);
  const foldersExtension = getProjectFoldersExtension();
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));
  const { arm: armClickGuard, release: releaseClickGuard } = useDragClickGuard();
  const rows = useMemo(
    () => sidebarProjectRows(projects, folders.folders, folders.folderOf, projectSettings, projectOrder),
    [projects, folders.folders, folders.folderOf, projectSettings, projectOrder],
  );
  const topIds = useMemo(() => rows.map((row) => row.id), [rows]);
  const placement = useMemo(() => projectRowPlacement(rows), [rows]);
  const collisionDetection = useMemo(
    () => projectCollisionDetection(placement, folders.canFile),
    [placement, folders.canFile],
  );
  // Where the page's `?node=` points — read only on a project page. The
  // cockpit's own address uses `?node=` too (`cockpitObjectPath`), and its
  // rows must not open or light up a sidebar whose links all lead to the
  // project page. Same test as the project row's own `active`, so the two
  // can never disagree about which project is open.
  const { searchParams } = useNavigation();
  const nodeParam = searchParams?.get("node") ?? null;
  const routeProjectId = plainRowsLit
    ? projects.find((project) => isPathWithin(pathname, p.projectDetail(project.id)))?.id ?? null
    : null;
  const activeNodeId = routeProjectId ? nodeParam : null;
  const activeNode = useQuery({
    ...cockpitNodeDetailOptions(wsId, activeNodeId ?? "", EMPTY_COCKPIT_SCOPE),
    enabled: Boolean(activeNodeId && activeNodeId !== "none"),
  });
  const activeNodeRow = activeNode.data?.node ?? null;
  // Which project the selection lives in: the node read says, and for `none`
  // — which names no node — the open project page does.
  const activeProjectId =
    activeNodeId === "none"
      ? routeProjectId
      : activeNode.data?.binding?.project_id ?? null;
  // Rows on an older board carry no `kind`; the parent chain does, and that is
  // the same fallback the plan tree reads (`planNodeKind`). Depth 0/1/2 is
  // project/module/work item — never the code.
  const activeDepth = activeNode.data?.ancestors?.length ?? 0;
  const activeKind =
    activeNodeRow?.kind ??
    (activeNodeRow ? (activeDepth >= 2 ? "work_item" : activeDepth === 1 ? "module" : "project") : null);
  const activeModuleRowId = activeKind === "module" ? activeNodeRow?.id ?? null : null;
  const activeModuleId = activeNodeRow
    ? activeKind === "work_item"
      ? activeNode.data?.binding?.module_id ?? null
      : activeNodeRow.module_id ?? null
    : null;
  const activeWorkItemId = activeKind === "work_item" ? activeNodeRow?.id ?? null : null;

  // Reveal the folder path when arriving at a plan row or locating an issue.
  useEffect(() => {
    if (!activeProjectId && !locate) return;
    const path = folderPathTo(rows, (project) =>
      project.id === activeProjectId || projectSidebarSource(project.id) === locate?.source,
    );
    for (const folderId of path) setExpanded(projectFolderTreeKey(folderId), true);
  }, [activeProjectId, locate, rows, setExpanded]);

  const { canFile, moveProject } = folders;

  const onDragEnd = useCallback(
    ({ active, over }: DragEndEvent) => {
      releaseClickGuard();
      if (!over) return;
      const activeId = String(active.id);
      const overId = String(over.id);
      const from = placement.get(activeId);
      if (!from) return;
      if (overId.startsWith(FOLDER_DROP_PREFIX)) {
        const folderId = overId.slice(FOLDER_DROP_PREFIX.length);
        if (canFile && from.kind === "project" && from.container !== folderId) moveProject(activeId, folderId);
        return;
      }
      if (activeId === overId) return;
      const to = placement.get(overId);
      if (!to) return;
      let order: string[];
      if (from.container === to.container) {
        order = reorderedRowIds(rows, from.container, activeId, overId);
      } else {
        if (from.kind !== "project" || (!canFile && to.container !== TOP_CONTAINER)) return;
        moveProject(activeId, to.container === TOP_CONTAINER ? null : to.container);
        order = sidebarProjectRowIds(rows).filter((id) => id !== activeId);
        order.splice(order.indexOf(overId), 0, activeId);
      }
      updatePrefs({
        // Rows the settings hide keep their relative place after the shown ones.
        projectOrder: [...order, ...projectOrder.filter((id) => !order.includes(id))],
        projectSettings: { ordering: "manual" },
      });
    },
    [rows, placement, projectOrder, releaseClickGuard, updatePrefs, canFile, moveProject],
  );

  const isOpenProject = (project: Project) =>
    project.id === routeProjectId || locatedSource === projectSidebarSource(project.id);

  const renderProject = (project: Project) => (
    <ProjectTreeItem
      key={project.id}
      wsId={wsId}
      project={project}
      active={routeProjectId === project.id}
      showCount={projectSettings.showCount}
      minimalIcon={projectSettings.minimalIcons}
      activeNodeId={activeNodeId}
      activeProjectId={activeProjectId}
      activeModuleRowId={activeModuleRowId}
      activeModuleId={activeModuleId}
      activeWorkItemId={activeWorkItemId}
      located={locatedSource === projectSidebarSource(project.id)}
    />
  );

  return (
    <PanelSection
      label={t(($) => $.nav.projects)}
      collapsed={collapsed}
      onCollapsedChange={setCollapsed}
      action={
        <>
          <ProjectsSectionSettings wsId={wsId} className={SECTION_SETTINGS_REVEAL_CLASS} />
          {foldersExtension ? (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <IconButton
                    label={t(($) => $.panels.work.new_project)}
                    size="icon-xs"
                    className="text-muted-foreground"
                  >
                    <Plus />
                  </IconButton>
                }
              />
              <DropdownMenuContent align="end" className="w-auto min-w-44">
                <DropdownMenuItem onClick={() => useModalStore.getState().open("create-project")}>
                  <FolderKanban className="size-3.5" />
                  {t(($) => $.panels.work.new_project)}
                </DropdownMenuItem>
                <foldersExtension.AddMenuItems />
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            <IconButton
              label={t(($) => $.panels.work.new_project)}
              size="icon-xs"
              className="text-muted-foreground"
              onClick={() => useModalStore.getState().open("create-project")}
            >
              <Plus />
            </IconButton>
          )}
        </>
      }
    >
      <DndContext
        sensors={sensors}
        collisionDetection={collisionDetection}
        modifiers={DRAG_MODIFIERS}
        onDragStart={armClickGuard}
        onDragEnd={onDragEnd}
        onDragCancel={releaseClickGuard}
      >
        <SortableContext items={topIds} strategy={verticalListSortingStrategy}>
          <PanelList>
            {rows.map((row) =>
              row.kind === "no_project" ? (
                <NoProjectTreeItem
                  key={row.id}
                  wsId={wsId}
                  showCount={projectSettings.showCount}
                  issueSettings={issueSettings}
                  activeIssueId={litSource === NO_PROJECT_SIDEBAR_SOURCE ? activeIssueId : null}
                  openIssueId={activeIssueId}
                  located={locatedSource === NO_PROJECT_SIDEBAR_SOURCE}
                />
              ) : row.kind === "folder" ? (
                <ProjectFolderTreeItem
                  key={row.id}
                  row={row}
                  folders={folders}
                  isOpenProject={isOpenProject}
                  renderProject={renderProject}
                />
              ) : (
                renderProject(row.project)
              ),
            )}
          </PanelList>
        </SortableContext>
      </DndContext>
      <PanelList className="mt-px">
        {totalProjects === 0 ? (
          <li>
            <button
              type="button"
              className={cn(
                PANEL_ROW_CLASS,
                panelRowStateClass(false),
                "w-full text-caption text-muted-foreground [&_svg]:size-4 [&_svg]:shrink-0",
              )}
              onClick={() => useModalStore.getState().open("create-project")}
            >
              <Plus aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate text-left">
                {t(($) => $.panels.work.new_project)}
              </span>
            </button>
          </li>
        ) : (
          <PanelLink
            href={p.projects()}
            icon={<span className="size-4" aria-hidden />}
            label={t(($) => $.panels.work.all_projects, { count: totalProjects })}
            active={pathname === p.projects()}
            className="text-caption"
          />
        )}
      </PanelList>
    </PanelSection>
  );
}

/** The sortable list a row sits in: the top level, or a folder's id. */
const TOP_CONTAINER = "top";
/** A folder row's drop target for filing a project in it, apart from its sortable id. */
const FOLDER_DROP_PREFIX = "folder-drop:";

interface ProjectRowPlace {
  kind: SidebarProjectRow<Project>["kind"];
  container: string;
}

function projectRowPlacement(rows: readonly SidebarProjectRow<Project>[]): Map<string, ProjectRowPlace> {
  const placement = new Map<string, ProjectRowPlace>();
  const place = (list: readonly SidebarProjectRow<Project>[], container: string) => {
    for (const row of list) {
      placement.set(row.id, { kind: row.kind, container });
      if (row.kind === "folder") place(row.children, row.id);
    }
  };
  place(rows, TOP_CONTAINER);
  return placement;
}

/** The manual order to save after moving `activeId` to `overId`'s place among `container`'s rows. */
function reorderedRowIds(
  rows: readonly SidebarProjectRow<Project>[],
  container: string,
  activeId: string,
  overId: string,
): string[] {
  const walk = (list: readonly SidebarProjectRow<Project>[], id: string): string[] => {
    let ordered = list;
    if (id === container) {
      const ids = list.map((row) => row.id);
      ordered = arrayMove([...list], ids.indexOf(activeId), ids.indexOf(overId));
    }
    return ordered.flatMap((row) => (row.kind === "folder" ? [row.id, ...walk(row.children, row.id)] : [row.id]));
  };
  return walk(rows, TOP_CONTAINER);
}

/** The folders, outermost first, down to the first project `match` accepts; empty when none does. */
function folderPathTo(rows: readonly SidebarProjectRow<Project>[], match: (project: Project) => boolean): string[] {
  for (const row of rows) {
    if (row.kind !== "folder") continue;
    if (row.children.some((child) => child.kind === "project" && match(child.project))) return [row.id];
    const inner = folderPathTo(row.children, match);
    if (inner.length > 0) return [row.id, ...inner];
  }
  return [];
}

function folderHolds(row: SidebarFolderRow<Project>, match: (project: Project) => boolean): boolean {
  return row.children.some((child) => (child.kind === "project" ? match(child.project) : folderHolds(child, match)));
}

/**
 * A project held over a folder row files into that folder, when filing is
 * allowed. Otherwise rows sort among their neighbours, and a project dropped
 * among another list's rows moves to that list. Folders and "No project"
 * stay among their siblings, and a project sorts within its own folder
 * without its folder row in the way.
 */
const projectCollisionDetection = (
  placement: ReadonlyMap<string, ProjectRowPlace>,
  canFile: boolean,
): CollisionDetection => (args) => {
  const from = placement.get(String(args.active.id));
  const isProject = from?.kind === "project";
  if (isProject && canFile) {
    const into = pointerWithin({
      ...args,
      droppableContainers: args.droppableContainers.filter(
        (container) =>
          String(container.id).startsWith(FOLDER_DROP_PREFIX) &&
          String(container.id) !== FOLDER_DROP_PREFIX + from.container,
      ),
    });
    if (into.length > 0) return into;
  }
  return closestCenter({
    ...args,
    droppableContainers: args.droppableContainers.filter((container) => {
      if (String(container.id).startsWith(FOLDER_DROP_PREFIX)) return false;
      if (!isProject) return placement.get(String(container.id))?.container === from?.container;
      return container.id !== from.container;
    }),
  });
};

/**
 * A folder of projects and subfolders: it only expands, and what it holds
 * sits under it on the same connector line as an expanded project's issues.
 */
function ProjectFolderTreeItem({
  row,
  folders,
  isOpenProject,
  renderProject,
}: {
  row: SidebarFolderRow<Project>;
  folders: ProjectFolders;
  /** The open project, or the one whose row marks the open issue. */
  isOpenProject: (project: Project) => boolean;
  renderProject: (project: Project) => ReactNode;
}) {
  const { t } = useT("layout");
  const { folder, children } = row;
  const extension = getProjectFoldersExtension();
  const FolderMenu = extension?.FolderMenu;
  const AddMenuItems = extension?.AddMenuItems;
  const listId = useId();
  const rowRef = useRef<HTMLButtonElement>(null);
  const [expanded, setExpanded] = useExpanded(projectFolderTreeKey(folder.id));
  const { listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: folder.id });
  const { setNodeRef: setDropRef, isOver } = useDroppable({ id: FOLDER_DROP_PREFIX + folder.id });
  const setRowRef = useCallback(
    (node: HTMLDivElement | null) => {
      setActivatorNodeRef(node);
      setDropRef(node);
    },
    [setActivatorNodeRef, setDropRef],
  );
  const rowMenu = useRowMenu();
  const rowMenuContext = useMemo(
    () => ({ menu: rowMenu.menu, setMenu: rowMenu.setMenu }),
    [rowMenu.menu, rowMenu.setMenu],
  );
  const childIds = useMemo(() => children.map((child) => child.id), [children]);

  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn(isDragging && SORTABLE_ROW_DRAGGING_CLASS)}
    >
      <TreeToggleRow
        ref={rowRef}
        rowRef={setRowRef}
        {...listeners}
        label={folder.name}
        icon={expanded ? <FolderOpen className="size-4 shrink-0" /> : <Folder className="size-4 shrink-0" />}
        located={!expanded && folderHolds(row, isOpenProject)}
        expanded={expanded}
        onExpandedChange={setExpanded}
        listId={listId}
        className={cn(isOver && "bg-nav-item-hover text-nav-item-hover-foreground ring-1 ring-surface-border")}
        onContextMenu={(event: MouseEvent) => {
          if (shouldOpenRowMenu(event)) rowMenu.openAtPointer(event);
        }}
        trailing={
          folders.canFile && (
            <span className="relative flex h-5 min-w-5 items-center justify-end">
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <IconButton
                      label={folders.labels.addTo(folder.name)}
                      size="icon-xs"
                      className="absolute -right-2 z-10 text-muted-foreground opacity-0 transition-opacity group-focus-within/row:opacity-100 group-hover/row:opacity-100 focus-visible:opacity-100 aria-expanded:opacity-100 [@media(pointer:coarse)]:opacity-100"
                      onPointerDown={(event) => event.stopPropagation()}
                    >
                      <Plus />
                    </IconButton>
                  }
                />
                <DropdownMenuContent align="end" className="w-auto min-w-44">
                  <DropdownMenuItem
                    onClick={() => useModalStore.getState().open("create-project", { folderId: folder.id })}
                  >
                    <FolderKanban className="size-3.5" />
                    {t(($) => $.panels.work.new_project)}
                  </DropdownMenuItem>
                  {AddMenuItems && <AddMenuItems parent={folder} />}
                </DropdownMenuContent>
              </DropdownMenu>
            </span>
          )
        }
      />
      {rowMenu.menu.point && FolderMenu && (
        <CollectionRowContext.Provider value={rowMenuContext}>
          <FolderMenu folder={folder} />
        </CollectionRowContext.Provider>
      )}
      <PanelDisclosure open={expanded}>
        {/* Same connector as an expanded project's issues, so the projects'
            icons sit on the folder's label column: 1px border + 5px + the
            row's 12px reaches the folder row's 12px + 16px icon + 10px gap. */}
        <SortableContext items={childIds} strategy={verticalListSortingStrategy}>
          <ul id={listId} className="ml-5 space-y-px border-l border-surface-border pl-[5px]">
            {children.length === 0 ? (
              <li className="flex h-7 items-center px-3 text-caption text-faint-foreground">
                {folders.labels.empty}
              </li>
            ) : (
              children.map((child: SidebarFolderChild<Project>) =>
                child.kind === "folder" ? (
                  <ProjectFolderTreeItem
                    key={child.id}
                    row={child}
                    folders={folders}
                    isOpenProject={isOpenProject}
                    renderProject={renderProject}
                  />
                ) : (
                  renderProject(child.project)
                ),
              )
            )}
          </ul>
        </SortableContext>
      </PanelDisclosure>
    </li>
  );
}

const SORTABLE_ROW_DRAGGING_CLASS =
  "relative z-20 rounded-lg bg-surface-raised shadow-menu ring-1 ring-surface-border";

/**
 * Issues outside every project, listed like a project's. No page shows them,
 * so the row only expands.
 */
function NoProjectTreeItem({
  wsId,
  showCount,
  issueSettings,
  activeIssueId,
  openIssueId,
  located,
}: {
  wsId: string;
  showCount: boolean;
  issueSettings: SidebarIssueSettings;
  activeIssueId: string | null;
  openIssueId: string | null;
  located: boolean;
}) {
  const { t } = useT("layout");
  const listId = useId();
  const rowRef = useRef<HTMLButtonElement>(null);
  const [expanded, setExpanded] = useExpanded(NO_PROJECT_SIDEBAR_SOURCE);
  const userId = useAuthStore.getState?.().user?.id;
  const statusCatalog = useIssueStatuses(wsId);
  const catalogDependency = filterDependencyState(true, [statusCatalogSource(statusCatalog)]);
  const params = catalogDependency.unresolved
    ? undefined
    : noProjectSidebarRequest(issueSettings, statusCatalog.statuses, userId);
  const prefetch = usePrefetch(wsId, NO_PROJECT_SIDEBAR_SOURCE, params);
  const { data: count = 0 } = useQuery({
    ...issueTableFacetsOptions(wsId, noProjectCountRequest(statusCatalog.statuses)),
    enabled: showCount && !catalogDependency.unresolved,
    select: (data) =>
      data.facets[0]?.values.find((value) => value.key === NO_PROJECT_FACET_KEY)?.count ?? 0,
  });
  const label = t(($) => $.panels.work.no_project);
  const { listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({
    id: NO_PROJECT_ORDER_ID,
  });

  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn(isDragging && SORTABLE_ROW_DRAGGING_CLASS)}
    >
      <TreeToggleRow
        ref={rowRef}
        rowRef={setActivatorNodeRef}
        {...listeners}
        label={label}
        icon={<FolderMinus className="size-4 shrink-0" />}
        located={located}
        expanded={expanded}
        onExpandedChange={setExpanded}
        listId={listId}
        onPrefetch={prefetch}
        trailing={
          <span className="relative flex h-5 min-w-5 items-center justify-end">
            {showCount && (
              <PanelCount
                value={count}
                className="transition-opacity group-focus-within/row:opacity-0 group-hover/row:opacity-0 [@media(pointer:coarse)]:opacity-0"
              />
            )}
            <IconButton
              label={t(($) => $.panels.work.new_issue_no_project)}
              size="icon-xs"
              className="absolute -right-2 z-10 text-muted-foreground opacity-0 transition-opacity group-focus-within/row:opacity-100 group-hover/row:opacity-100 focus-visible:opacity-100 [@media(pointer:coarse)]:opacity-100"
              onPointerDown={(event) => event.stopPropagation()}
              // Explicit: an unfinished draft's project must not fill in.
              onClick={() => openCreateIssueWithPreference({ project_id: null })}
            >
              <Plus />
            </IconButton>
          </span>
        }
      />
      <PanelDisclosure open={expanded}>
        <SidebarIssueList
          id={listId}
          wsId={wsId}
          source={NO_PROJECT_SIDEBAR_SOURCE}
          params={params}
          paramsError={catalogDependency.error}
          onRetry={catalogDependency.retry}
          activeIssueId={activeIssueId}
          openIssueId={openIssueId}
          ownsOpen={(issue) => !issue.project_id}
          onCollapse={() => {
            setExpanded(false);
            rowRef.current?.focus();
          }}
        />
      </PanelDisclosure>
    </li>
  );
}

function ProjectTreeItem({
  wsId,
  project,
  active,
  showCount,
  minimalIcon,
  located,
  activeNodeId,
  activeProjectId,
  activeModuleRowId,
  activeModuleId,
  activeWorkItemId,
}: {
  wsId: string;
  project: Project;
  active: boolean;
  showCount: boolean;
  minimalIcon: boolean;
  located: boolean;
  /** The `?node=` on a project page for this project, or null. */
  activeNodeId: string | null;
  activeProjectId: string | null;
  activeModuleRowId: string | null;
  /** The module record the selected row sits under, so its list opens. */
  activeModuleId: string | null;
  activeWorkItemId: string | null;
}) {
  const { t } = useT("layout");
  const p = useWorkspacePaths();
  const listId = useId();
  const linkRef = useRef<HTMLAnchorElement>(null);
  const source = projectSidebarSource(project.id);
  const [expanded, setExpanded] = useExpanded(source);
  const prefetch = usePrefetchPlan(wsId, project.id);

  const { listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: project.id });
  // Right-click opens the projects page's row menu at the cursor. It mounts on
  // the first right-click, so idle rows hold no menu or its queries.
  const rowMenu = useRowMenu();
  const rowMenuContext = useMemo(
    () => ({ menu: rowMenu.menu, setMenu: rowMenu.setMenu }),
    [rowMenu.menu, rowMenu.setMenu],
  );

  // Arrive from a link that names a row inside this project: open the project
  // so the highlighted row is on screen. Keyed on the selection, so collapsing
  // it by hand afterwards sticks.
  const openedFor = useRef<string | null>(null);
  useEffect(() => {
    if (activeProjectId !== project.id) {
      openedFor.current = null;
      return;
    }
    if (openedFor.current === activeProjectId) return;
    openedFor.current = activeProjectId;
    setExpanded(true);
  }, [activeProjectId, project.id, setExpanded]);

  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn(isDragging && SORTABLE_ROW_DRAGGING_CLASS)}
    >
      <TreeRow
        ref={linkRef}
        rowRef={setActivatorNodeRef}
        {...listeners}
        href={p.projectDetail(project.id)}
        label={formatProjectTitle(project)}
        icon={
          project.icon && !minimalIcon ? (
            <ProjectIcon project={project} size="md" />
          ) : (
            <FolderKanban className="size-4 shrink-0" />
          )
        }
        active={active}
        located={located}
        expanded={expanded}
        onExpandedChange={setExpanded}
        listId={listId}
        toggleLabel={t(($) => $.panels.work.project_plan, { name: formatProjectTitle(project) })}
        onPrefetch={prefetch}
        labelSuffix={project.visibility === "private" && <PrivateProjectLock />}
        onContextMenu={(event: MouseEvent) => {
          if (shouldOpenRowMenu(event)) rowMenu.openAtPointer(event);
        }}
        trailing={
          // The button takes the count's place on hover, so the row never reflows.
          <span className="relative flex h-5 min-w-5 items-center justify-end">
            {showCount && (
              <PanelCount
                value={project.issue_count - project.done_count}
                className="transition-opacity group-focus-within/row:opacity-0 group-hover/row:opacity-0 [@media(pointer:coarse)]:opacity-0"
              />
            )}
            <IconButton
              label={t(($) => $.panels.work.new_issue_in_project, { name: project.title })}
              size="icon-xs"
              className="absolute -right-2 z-10 text-muted-foreground opacity-0 transition-opacity group-focus-within/row:opacity-100 group-hover/row:opacity-100 focus-visible:opacity-100 [@media(pointer:coarse)]:opacity-100"
              onPointerDown={(event) => event.stopPropagation()}
              onClick={() => openCreateIssueWithPreference({ project_id: project.id })}
            >
              <Plus />
            </IconButton>
          </span>
        }
      />
      {rowMenu.menu.point && (
        <CollectionRowContext.Provider value={rowMenuContext}>
          <ProjectMenu
            project={project}
            triggerHidden
            leading={
              <DropdownMenuItem onClick={() => openCreateIssueWithPreference({ project_id: project.id })}>
                <Plus />
                {t(($) => $.panels.work.new_issue_here)}
              </DropdownMenuItem>
            }
          />
        </CollectionRowContext.Provider>
      )}
      <PanelDisclosure open={expanded}>
        <ProjectPlanRows
          wsId={wsId}
          projectId={project.id}
          listId={listId}
          activeNodeId={activeProjectId === project.id ? activeNodeId : null}
          activeModuleRowId={activeModuleRowId}
          activeModuleId={activeModuleId}
          activeWorkItemId={activeWorkItemId}
        />
      </PanelDisclosure>
    </li>
  );
}

/** The plan's modules, each with its work items, under a project row.
 *
 *  This is the plan read, not the issue list: the tree answers "what is this
 *  project made of" (modules and work items, in plan order), and tasks live
 *  on the project page. A board that has not been reconciled, or a read that
 *  failed, falls back to the module records alone — the reason belongs on the
 *  project page, which has room to explain it.
 */
const WORK_ITEM_CAP = 20;
const PLAN_LIST_CLASS = "mb-2 ml-5 border-l border-surface-border pl-1.5";
const PLAN_CHILD_CLASS = "text-caption";

function ProjectPlanRows({
  wsId,
  projectId,
  listId,
  activeNodeId,
  activeModuleRowId,
  activeModuleId,
  activeWorkItemId,
}: {
  wsId: string;
  projectId: string;
  listId: string;
  activeNodeId: string | null;
  activeModuleRowId: string | null;
  activeModuleId: string | null;
  activeWorkItemId: string | null;
}) {
  const { t } = useT("projects");
  const p = useWorkspacePaths();
  const projectHref = p.projectDetail(projectId);
  const plan = useQuery(cockpitPlanOptions(wsId, { projectId, moduleId: null }));
  const data = plan.data;
  const ready = plan.isSuccess && Boolean(data?.cockpit?.plan_reconciled_at) && data?.complete === true;
  const fallback = useQuery({
    ...moduleListOptions(wsId, projectId),
    // Also on a failed read: `isError` is a settled answer too, and the
    // modules are what the tree can still show.
    enabled: (plan.isSuccess || plan.isError) && !ready,
  });
  const groups = useMemo(
    () => (ready && data ? planModuleGroups({ nodes: data.nodes, counts: data.task_counts }) : []),
    [data, ready],
  );

  if (!ready) {
    const modules = fallback.data ?? [];
    if (modules.length === 0) return null;
    // Unreconciled or unreadable: the module records still name the places
    // work can be filed, and the project page rewrites `?module=` to `?node=`.
    return (
      <ul id={listId} className={PLAN_LIST_CLASS}>
        {modules.map((module) => (
          <li key={module.id}>
            <TreeRow
              href={`${projectHref}?module=${encodeURIComponent(module.id)}`}
              label={formatModuleTitle(module)}
              icon={<Blocks className="size-4 shrink-0" />}
              active={false}
              className={PLAN_CHILD_CLASS}
            />
          </li>
        ))}
      </ul>
    );
  }

  return (
    <ul id={listId} className={PLAN_LIST_CLASS}>
      {groups.map((group) => (
        <PlanModuleItem
          key={group.moduleRow.node.id}
          group={group}
          projectHref={projectHref}
          activeModuleRowId={activeModuleRowId}
          activeModuleId={activeModuleId}
          activeWorkItemId={activeWorkItemId}
        />
      ))}
      <li>
        <TreeRow
          href={`${projectHref}?node=none`}
          label={t(($) => $.detail.no_module_row)}
          icon={<span className="size-4 shrink-0" aria-hidden />}
          active={activeNodeId === "none"}
          className={PLAN_CHILD_CLASS}
        />
      </li>
    </ul>
  );
}

function PlanModuleItem({
  group,
  projectHref,
  activeModuleRowId,
  activeModuleId,
  activeWorkItemId,
}: {
  group: PlanModuleGroup;
  projectHref: string;
  activeModuleRowId: string | null;
  activeModuleId: string | null;
  activeWorkItemId: string | null;
}) {
  const { t } = useT("projects");
  const { t: tl } = useT("layout");
  const row = group.moduleRow;
  const childListId = useId();
  // Its own key: a plan module is not the project row and not a view, and its
  // fold state must survive an unrelated expand elsewhere.
  const [open, setOpen] = useExpanded(`plan-module:${row.node.id}`);
  const active = activeModuleRowId === row.node.id;

  const openedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!activeModuleId || row.node.module_id !== activeModuleId) return;
    if (openedFor.current === activeModuleId) return;
    openedFor.current = activeModuleId;
    setOpen(true);
  }, [activeModuleId, open, row.node.module_id, setOpen]);

  const shown = group.workItems.slice(0, WORK_ITEM_CAP);
  const hasMore = group.workItems.length > WORK_ITEM_CAP;

  return (
    <li>
      <TreeRow
        href={`${projectHref}?node=${encodeURIComponent(row.node.id)}`}
        label={`${row.code} ${row.name}`.trim()}
        icon={<Blocks className="size-4 shrink-0" />}
        active={active}
        expanded={open}
        onExpandedChange={setOpen}
        listId={childListId}
        toggleLabel={tl(($) => $.panels.work.module_plan, { name: row.name })}
        className={PLAN_CHILD_CLASS}
      />
      {open && (
        <ul id={childListId} className="mb-1 ml-4 border-l border-surface-border pl-1.5">
          {shown.map((item) => (
            <li key={item.node.id}>
              <TreeRow
                href={`${projectHref}?node=${encodeURIComponent(item.node.id)}`}
                label={`${item.code} ${item.name}`.trim()}
                icon={<ListTree className="size-3.5 shrink-0" />}
                active={activeWorkItemId === item.node.id}
                className="pl-6 text-caption"
              />
            </li>
          ))}
          {hasMore && (
            <li>
              <TreeRow
                href={`${projectHref}?node=${encodeURIComponent(row.node.id)}`}
                label={t(($) => $.module.view_all_work_items, { n: group.workItems.length })}
                icon={<span className="size-4 shrink-0" aria-hidden />}
                active={false}
                className="pl-6 text-caption text-muted-foreground"
              />
            </li>
          )}
        </ul>
      )}
    </li>
  );
}
