import type {
  CockpitNode,
  CreateTodoRequest,
  Module,
  TodoItem,
  UpdateTodoRequest,
} from "@multica/core/types";

/**
 * One cockpit plan-tree node flattened in visual tree order with its 1-based
 * depth (`level`: 1=L1, 2=L2, 3=L3, 4=L4...), direct bindings, inherited
 * project/module/work-item binding, and ancestor breadcrumbs.
 */
export interface FlatCockpitNodeOption {
  id: string;
  code: string;
  name: string;
  level: number;
  parentId: string | null;
  /** The project this node itself binds to, without inheritance. */
  directProjectId: string | null;
  /** The module this node itself binds to, without inheritance. */
  directModuleId: string | null;
  resolvedProjectId: string | null;
  resolvedModuleId: string | null;
  /** The L3 work item this node belongs to (itself when it is the L3 node). */
  resolvedWorkItemId: string | null;
  isWorkItem: boolean;
  ancestors: string[];
}

export interface LinkedModuleRef {
  id: string;
  projectId: string;
  title: string;
  projectTitle?: string;
}

/**
 * The unified Project / Module / Work Item / Cockpit Node selection a todo
 * owns. Selecting any level syncs the rest; the picker and the composer only
 * ever send the finest target, and the backend derives the full tuple.
 */
export interface TodoScopeSelection {
  projectId: string | null;
  moduleId: string | null;
  workItemId: string | null;
  cockpitNodeId: string | null;
  moduleTitle?: string | null;
  workItemCode?: string | null;
  workItemName?: string | null;
  cockpitNodeCode?: string | null;
  cockpitNodeName?: string | null;
  cockpitNodeLevel?: number | null;
}

export const EMPTY_TODO_SCOPE: TodoScopeSelection = {
  projectId: null,
  moduleId: null,
  workItemId: null,
  cockpitNodeId: null,
};

function compareNodes(a: CockpitNode, b: CockpitNode): number {
  if (a.position !== b.position) return a.position - b.position;
  return a.code.localeCompare(b.code, undefined, { numeric: true });
}

export function formatCockpitNodeLabel(code: string | null | undefined, name: string | null | undefined): string {
  const c = (code ?? "").trim();
  const n = (name ?? "").trim();
  if (c && n) return `${c} ${n}`;
  return c || n;
}

/**
 * Prefix a project or module title with its synced cockpit code without
 * duplicating the prefix when the title already starts with it.
 */
export function formatLinkedScopeLabel(code: string | null | undefined, title: string | null | undefined): string {
  const c = (code ?? "").trim();
  const label = (title ?? "").trim();
  if (c && label && !label.startsWith(c)) return `${c} ${label}`;
  return label || c;
}

/**
 * Reports whether `scope.cockpitNodeId` points to a distinct cockpit category
 * finer than (or independent of) the synced L1 Project / L2 Module / L3 Work
 * Item mirrors — e.g. L4+ sub-nodes, unbound cockpit branches, or legacy L2
 * grouping categories under a project without a bound module.
 */
export function isCockpitNodeFinest(
  scope: Pick<
    TodoScopeSelection,
    "projectId" | "moduleId" | "workItemId" | "cockpitNodeId" | "cockpitNodeLevel"
  >,
  resolvedLevel?: number | null,
): boolean {
  if (!scope.cockpitNodeId) return false;
  const level = resolvedLevel ?? scope.cockpitNodeLevel ?? 0;
  const matchesProject = level === 1 && !!scope.projectId && !scope.moduleId && !scope.workItemId;
  const matchesModule = level === 2 && !!scope.moduleId && !scope.workItemId;
  const matchesWorkItem = !!scope.workItemId && scope.cockpitNodeId === scope.workItemId;
  return !matchesProject && !matchesModule && !matchesWorkItem;
}

/**
 * Flatten any workspace cockpit tree (arbitrary depth: L1, L2, L3, L4+) into
 * hierarchical render order while resolving inherited project/module/work-item
 * bindings and cycle-safe ancestor breadcrumbs.
 */
export function flattenCockpitNodes(nodes: readonly CockpitNode[]): FlatCockpitNodeOption[] {
  if (nodes.length === 0) return [];
  const byId = new Map<string, CockpitNode>();
  const childrenByParent = new Map<string | null, CockpitNode[]>();
  for (const node of nodes) {
    byId.set(node.id, node);
  }
  for (const node of nodes) {
    const parentKey = node.parent_id && byId.has(node.parent_id) ? node.parent_id : null;
    const list = childrenByParent.get(parentKey) ?? [];
    list.push(node);
    childrenByParent.set(parentKey, list);
  }
  for (const list of childrenByParent.values()) {
    list.sort(compareNodes);
  }

  const out: FlatCockpitNodeOption[] = [];
  const visited = new Set<string>();

  const visit = (
    node: CockpitNode,
    level: number,
    inheritedProjectId: string | null,
    inheritedModuleId: string | null,
    inheritedWorkItemId: string | null,
    ancestors: string[],
  ) => {
    if (visited.has(node.id)) return;
    visited.add(node.id);
    const directProjectId = node.project_id ?? null;
    const directModuleId = node.module_id ?? null;
    const resolvedProjectId = directProjectId ?? inheritedProjectId;
    const resolvedModuleId = directModuleId ?? inheritedModuleId;
    const isWorkItem = level === 3 && !directProjectId && !directModuleId;
    const resolvedWorkItemId = isWorkItem ? node.id : inheritedWorkItemId;
    out.push({
      id: node.id,
      code: node.code,
      name: node.name,
      level,
      parentId: node.parent_id ?? null,
      directProjectId,
      directModuleId,
      resolvedProjectId,
      resolvedModuleId,
      resolvedWorkItemId,
      isWorkItem,
      ancestors,
    });
    const label = formatCockpitNodeLabel(node.code, node.name);
    const nextAncestors = label ? [...ancestors, label] : ancestors;
    const children = childrenByParent.get(node.id) ?? [];
    for (const child of children) {
      visit(child, level + 1, resolvedProjectId, resolvedModuleId, resolvedWorkItemId, nextAncestors);
    }
  };

  for (const root of childrenByParent.get(null) ?? []) {
    visit(root, 1, null, null, null, []);
  }
  return out;
}

function cockpitNodeById(
  id: string | null | undefined,
  cockpitNodes: readonly FlatCockpitNodeOption[],
): FlatCockpitNodeOption | undefined {
  if (!id) return undefined;
  return cockpitNodes.find((node) => node.id === id);
}

function nodeBindingFields(
  node: FlatCockpitNodeOption | undefined,
): Pick<TodoScopeSelection, "cockpitNodeId" | "cockpitNodeCode" | "cockpitNodeName" | "cockpitNodeLevel"> {
  if (!node) {
    return {
      cockpitNodeId: null,
      cockpitNodeCode: null,
      cockpitNodeName: null,
      cockpitNodeLevel: null,
    };
  }
  return {
    cockpitNodeId: node.id,
    cockpitNodeCode: node.code,
    cockpitNodeName: node.name,
    cockpitNodeLevel: node.level,
  };
}

export function isScopeEmpty(scope: TodoScopeSelection): boolean {
  return !scope.projectId && !scope.moduleId && !scope.workItemId && !scope.cockpitNodeId;
}

/** Select a Project; when a cockpit L1 is bound to it, link that node too. */
export function scopeFromProject(
  projectId: string,
  cockpitNodes: readonly FlatCockpitNodeOption[],
): TodoScopeSelection {
  const node = cockpitNodes.find(
    (candidate) =>
      candidate.level === 1 && candidate.directProjectId === projectId && !candidate.directModuleId,
  );
  return {
    projectId,
    moduleId: null,
    workItemId: null,
    moduleTitle: null,
    workItemCode: null,
    workItemName: null,
    ...nodeBindingFields(node),
  };
}

/** Select a Project Module; when a cockpit L2 is bound to it, link that node too. */
export function scopeFromModule(
  mod: Pick<Module, "id" | "project_id" | "title">,
  cockpitNodes: readonly FlatCockpitNodeOption[],
): TodoScopeSelection {
  const node = cockpitNodes.find((candidate) => candidate.directModuleId === mod.id);
  return {
    projectId: mod.project_id,
    moduleId: mod.id,
    workItemId: null,
    moduleTitle: mod.title,
    workItemCode: null,
    workItemName: null,
    ...nodeBindingFields(node),
  };
}

/**
 * Select a cockpit node at any level. L1/L2 work items sync platform bindings;
 * L4+ inherits the L3 work item; unbound nodes carry only their cockpit id.
 */
export function scopeFromCockpitNode(
  node: FlatCockpitNodeOption,
  modules: readonly Module[],
  cockpitNodes: readonly FlatCockpitNodeOption[],
): TodoScopeSelection {
  const moduleTitle = node.resolvedModuleId
    ? (modules.find((mod) => mod.id === node.resolvedModuleId)?.title ?? null)
    : null;
  if (node.isWorkItem) {
    return {
      projectId: node.resolvedProjectId,
      moduleId: node.resolvedModuleId,
      workItemId: node.id,
      moduleTitle,
      workItemCode: node.code,
      workItemName: node.name,
      ...nodeBindingFields(node),
    };
  }
  if (node.directModuleId) {
    return {
      projectId: node.resolvedProjectId,
      moduleId: node.directModuleId,
      workItemId: null,
      moduleTitle,
      workItemCode: null,
      workItemName: null,
      ...nodeBindingFields(node),
    };
  }
  if (node.level === 1 && node.directProjectId) {
    return {
      projectId: node.directProjectId,
      moduleId: null,
      workItemId: null,
      moduleTitle: null,
      workItemCode: null,
      workItemName: null,
      ...nodeBindingFields(node),
    };
  }
  const workItem = cockpitNodeById(node.resolvedWorkItemId, cockpitNodes);
  return {
    projectId: node.resolvedProjectId,
    moduleId: node.resolvedModuleId,
    workItemId: node.resolvedWorkItemId,
    moduleTitle,
    workItemCode: workItem?.code ?? null,
    workItemName: workItem?.name ?? null,
    ...nodeBindingFields(node),
  };
}

/** Build the selection for an Issue's inherited scope (work item -> module -> project). */
export function scopeFromIssue(
  issue: { project_id?: string | null; module_id?: string | null; work_item_id?: string | null },
  modules: readonly Module[],
  cockpitNodes: readonly FlatCockpitNodeOption[],
): TodoScopeSelection {
  if (issue.work_item_id) {
    const node = cockpitNodeById(issue.work_item_id, cockpitNodes);
    if (node) return scopeFromCockpitNode(node, modules, cockpitNodes);
    return {
      projectId: issue.project_id ?? null,
      moduleId: issue.module_id ?? null,
      workItemId: issue.work_item_id,
      cockpitNodeId: issue.work_item_id,
    };
  }
  if (issue.module_id) {
    const node = cockpitNodes.find((candidate) => candidate.directModuleId === issue.module_id);
    if (node) return scopeFromCockpitNode(node, modules, cockpitNodes);
    const mod = modules.find((candidate) => candidate.id === issue.module_id);
    return {
      projectId: issue.project_id ?? mod?.project_id ?? null,
      moduleId: issue.module_id,
      workItemId: null,
      cockpitNodeId: null,
      moduleTitle: mod?.title ?? null,
    };
  }
  if (issue.project_id) {
    const node = cockpitNodes.find(
      (candidate) => candidate.level === 1 && candidate.directProjectId === issue.project_id,
    );
    if (node) return scopeFromCockpitNode(node, modules, cockpitNodes);
    return { projectId: issue.project_id, moduleId: null, workItemId: null, cockpitNodeId: null };
  }
  return { ...EMPTY_TODO_SCOPE };
}

/** Read the current todo's ownership into the unified selection shape. */
export function scopeFromTodo(todo: TodoItem): TodoScopeSelection {
  return {
    projectId: todo.project_id,
    moduleId: todo.module_id,
    workItemId: todo.linked_work_item_id,
    cockpitNodeId: todo.linked_cockpit_node_id,
    moduleTitle: todo.module_title,
    workItemCode: todo.linked_work_item_code,
    workItemName: todo.linked_work_item_name,
    cockpitNodeCode: todo.linked_cockpit_node_code,
    cockpitNodeName: todo.linked_cockpit_node_name,
    cockpitNodeLevel: todo.linked_cockpit_node_level,
  };
}

/**
 * Create payload fields for a selection. Only the finest target is sent; the
 * backend syncs the full 4-field tuple from it.
 */
export function buildScopeCreateFields(scope: TodoScopeSelection): Partial<CreateTodoRequest> {
  if (scope.cockpitNodeId) return { linked_cockpit_node_id: scope.cockpitNodeId };
  if (scope.workItemId) return { linked_work_item_id: scope.workItemId };
  if (scope.moduleId) return { module_id: scope.moduleId };
  if (scope.projectId) return { project_id: scope.projectId };
  return {};
}

function sameScope(a: TodoScopeSelection, b: TodoScopeSelection): boolean {
  return (
    (a.projectId ?? null) === (b.projectId ?? null) &&
    (a.moduleId ?? null) === (b.moduleId ?? null) &&
    (a.workItemId ?? null) === (b.workItemId ?? null) &&
    (a.cockpitNodeId ?? null) === (b.cockpitNodeId ?? null)
  );
}

/**
 * Update patch for moving a todo from `todo`'s current scope to `next`.
 * Clearing sends every clear flag; otherwise only the finest new target is
 * sent so the backend replaces the tuple atomically.
 */
export function buildScopeUpdatePatch(
  todo: TodoItem,
  next: TodoScopeSelection,
): Omit<UpdateTodoRequest, "expected_revision"> {
  const current = scopeFromTodo(todo);
  if (sameScope(current, next)) return {};
  if (isScopeEmpty(next)) {
    return {
      clear_project_id: true,
      clear_module_id: true,
      clear_linked_work_item_id: true,
      clear_linked_cockpit_node_id: true,
    };
  }
  if (next.cockpitNodeId) return { linked_cockpit_node_id: next.cockpitNodeId };
  if (next.workItemId) return { linked_work_item_id: next.workItemId };
  if (next.moduleId) return { module_id: next.moduleId };
  if (next.projectId) return { project_id: next.projectId };
  return {};
}
