import type { CockpitNode } from "@multica/core/types";

/**
 * One cockpit plan-tree node flattened in visual tree order with its 1-based
 * depth (`level`: 1=L1, 2=L2, 3=L3, 4=L4...), inherited project/module binding,
 * work-item classification, and ancestor breadcrumbs.
 */
export interface FlatCockpitNodeOption {
  id: string;
  code: string;
  name: string;
  level: number;
  parentId: string | null;
  resolvedProjectId: string | null;
  resolvedModuleId: string | null;
  isWorkItem: boolean;
  ancestors: string[];
}

export interface LinkedCockpitNodeRef {
  id: string;
  code: string;
  name: string;
  level: number | null;
}

export interface LinkedWorkItemRef {
  id: string;
  code: string;
  name: string;
}

export interface LinkedModuleRef {
  id: string;
  projectId: string;
  title: string;
  projectTitle?: string;
}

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
 * Flatten any workspace cockpit tree (arbitrary depth: L1, L2, L3, L4+) into
 * hierarchical render order while resolving inherited project/module bindings
 * and cycle-safe ancestor breadcrumbs.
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
    ancestors: string[],
  ) => {
    if (visited.has(node.id)) return;
    visited.add(node.id);
    const resolvedProjectId = node.project_id ?? inheritedProjectId;
    const resolvedModuleId = node.module_id ?? inheritedModuleId;
    const isWorkItem = level === 3 && !node.project_id && !node.module_id;
    out.push({
      id: node.id,
      code: node.code,
      name: node.name,
      level,
      parentId: node.parent_id ?? null,
      resolvedProjectId,
      resolvedModuleId,
      isWorkItem,
      ancestors,
    });
    const label = formatCockpitNodeLabel(node.code, node.name);
    const nextAncestors = label ? [...ancestors, label] : ancestors;
    const children = childrenByParent.get(node.id) ?? [];
    for (const child of children) {
      visit(child, level + 1, resolvedProjectId, resolvedModuleId, nextAncestors);
    }
  };

  for (const root of childrenByParent.get(null) ?? []) {
    visit(root, 1, null, null, []);
  }
  return out;
}
