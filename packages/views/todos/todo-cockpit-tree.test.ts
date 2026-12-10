// @vitest-environment node
import { describe, expect, it } from "vitest";
import { EMPTY_TODO } from "@multica/core/api/todo-schemas";
import type { CockpitNode, Module, TodoItem } from "@multica/core/types";
import {
  buildScopeCreateFields,
  buildScopeUpdatePatch,
  flattenCockpitNodes,
  formatCockpitNodeLabel,
  formatLinkedScopeLabel,
  isCockpitNodeFinest,
  isScopeEmpty,
  scopeFromCockpitNode,
  scopeFromIssue,
  scopeFromModule,
  scopeFromProject,
  scopeFromTodo,
} from "./todo-cockpit-tree";

function makeNode(overrides: Partial<CockpitNode> & Pick<CockpitNode, "id" | "code" | "name">): CockpitNode {
  return {
    cockpit_id: "cockpit-1",
    parent_id: null,
    position: 0,
    color: "",
    owner: "",
    collaborators: "",
    start_date: null,
    end_date: null,
    status: "",
    progress: 0,
    deliverable: "",
    dependencies: "",
    note: "",
    current_progress: "",
    vendor: "",
    budget_category: "",
    budget_amount: null,
    exec_status: "",
    contract: "",
    source: "",
    updated_by_type: "",
    updated_by_id: null,
    created_at: "2026-11-29T00:00:00Z",
    updated_at: "2026-11-29T00:00:00Z",
    project_id: null,
    module_id: null,
    ...overrides,
  };
}

function makeModule(overrides: Partial<Module> & Pick<Module, "id" | "project_id" | "title">): Module {
  return {
    workspace_id: "ws-1",
    description: null,
    position: 0,
    issue_count: 0,
    done_count: 0,
    created_at: "2026-11-29T00:00:00Z",
    updated_at: "2026-11-29T00:00:00Z",
    ...overrides,
  };
}

function makeTodo(overrides: Partial<TodoItem>): TodoItem {
  return {
    ...EMPTY_TODO,
    id: "todo-1",
    workspace_id: "ws-1",
    title: "Todo",
    notes: "",
    status: "open",
    priority: "none",
    due_date: null,
    position: 0,
    visibility: "workspace",
    assignee_user_id: "user-1",
    assignee_user_ids: ["user-1"],
    assignees: [
      {
        user_id: "user-1",
        completed_at: null,
        completed_by_type: null,
        completed_by_id: null,
      },
    ],
    creator_type: "member",
    creator_id: "user-1",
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
    created_at: "2026-11-29T00:00:00Z",
    updated_at: "2026-11-29T00:00:00Z",
    ...overrides,
  };
}

const nodes: CockpitNode[] = [
  makeNode({ id: "l1", code: "01", name: "R&D", position: 0, project_id: "p1" }),
  makeNode({ id: "l2", parent_id: "l1", code: "01.02", name: "Clinical", position: 0, project_id: "p1", module_id: "m1" }),
  makeNode({ id: "l3", parent_id: "l2", code: "01.02.01", name: "Protocol", position: 0 }),
  makeNode({ id: "l4", parent_id: "l3", code: "01.02.01.01", name: "Ethics", position: 0 }),
  makeNode({ id: "u1", code: "U1", name: "Unbound branch", position: 1 }),
  makeNode({ id: "u2", parent_id: "u1", code: "U1.01", name: "Unbound child", position: 0 }),
];

const flat = flattenCockpitNodes(nodes);
const modules: Module[] = [makeModule({ id: "m1", project_id: "p1", title: "Phase 1" })];
const byId = new Map(flat.map((node) => [node.id, node]));

describe("flattenCockpitNodes", () => {
  it("flattens arbitrary-depth trees with direct and inherited bindings", () => {
    expect(
      flat.map((node) => [
        node.id,
        node.level,
        node.directProjectId,
        node.directModuleId,
        node.resolvedProjectId,
        node.resolvedModuleId,
        node.resolvedWorkItemId,
        node.isWorkItem,
      ]),
    ).toEqual([
      ["l1", 1, "p1", null, "p1", null, null, false],
      ["l2", 2, "p1", "m1", "p1", "m1", null, false],
      ["l3", 3, null, null, "p1", "m1", "l3", true],
      ["l4", 4, null, null, "p1", "m1", "l3", false],
      ["u1", 1, null, null, null, null, null, false],
      ["u2", 2, null, null, null, null, null, false],
    ]);
    expect(byId.get("l4")?.ancestors).toEqual(["01 R&D", "01.02 Clinical", "01.02.01 Protocol"]);
  });

  it("formats code + name cleanly", () => {
    expect(formatCockpitNodeLabel("01.02", "Clinical")).toBe("01.02 Clinical");
    expect(formatCockpitNodeLabel("", "Only name")).toBe("Only name");
    expect(formatCockpitNodeLabel("01", "")).toBe("01");
  });
});

describe("scope helpers", () => {
  it("selects a project and its bound L1 node", () => {
    expect(scopeFromProject("p1", flat)).toMatchObject({
      projectId: "p1",
      moduleId: null,
      workItemId: null,
      cockpitNodeId: "l1",
      cockpitNodeCode: "01",
      cockpitNodeLevel: 1,
    });
    expect(scopeFromProject("missing", flat).cockpitNodeId).toBeNull();
  });

  it("selects a module with its project and bound L2 node", () => {
    expect(scopeFromModule(modules[0]!, flat)).toMatchObject({
      projectId: "p1",
      moduleId: "m1",
      workItemId: null,
      moduleTitle: "Phase 1",
      cockpitNodeId: "l2",
      cockpitNodeLevel: 2,
    });
  });

  it("selects L1/L2/L3/L4+ and unbound cockpit nodes correctly", () => {
    expect(scopeFromCockpitNode(byId.get("l1")!, modules, flat)).toMatchObject({
      projectId: "p1",
      moduleId: null,
      workItemId: null,
      cockpitNodeId: "l1",
    });
    expect(scopeFromCockpitNode(byId.get("l2")!, modules, flat)).toMatchObject({
      projectId: "p1",
      moduleId: "m1",
      workItemId: null,
      cockpitNodeId: "l2",
    });
    expect(scopeFromCockpitNode(byId.get("l3")!, modules, flat)).toMatchObject({
      projectId: "p1",
      moduleId: "m1",
      workItemId: "l3",
      cockpitNodeId: "l3",
      workItemCode: "01.02.01",
    });
    expect(scopeFromCockpitNode(byId.get("l4")!, modules, flat)).toMatchObject({
      projectId: "p1",
      moduleId: "m1",
      workItemId: "l3",
      cockpitNodeId: "l4",
      cockpitNodeLevel: 4,
    });
    expect(scopeFromCockpitNode(byId.get("u2")!, modules, flat)).toMatchObject({
      projectId: null,
      moduleId: null,
      workItemId: null,
      cockpitNodeId: "u2",
    });
    expect(isScopeEmpty(scopeFromCockpitNode(byId.get("u2")!, modules, flat))).toBe(false);
  });

  it("inherits the finest issue target", () => {
    expect(scopeFromIssue({ project_id: "p1", module_id: "m1", work_item_id: "l3" }, modules, flat)).toMatchObject({
      projectId: "p1",
      moduleId: "m1",
      workItemId: "l3",
      cockpitNodeId: "l3",
    });
    expect(scopeFromIssue({ project_id: "p1", module_id: "m1" }, modules, flat)).toMatchObject({
      projectId: "p1",
      moduleId: "m1",
      workItemId: null,
      cockpitNodeId: "l2",
    });
    expect(scopeFromIssue({ project_id: "p1" }, modules, flat)).toMatchObject({
      projectId: "p1",
      moduleId: null,
      cockpitNodeId: "l1",
    });
    expect(isScopeEmpty(scopeFromIssue({}, modules, flat))).toBe(true);
  });

  it("maps a todo row onto the unified selection", () => {
    expect(
      scopeFromTodo(
        makeTodo({
          project_id: "p1",
          module_id: "m1",
          linked_work_item_id: "l3",
          linked_cockpit_node_id: "l4",
        }),
      ),
    ).toMatchObject({
      projectId: "p1",
      moduleId: "m1",
      workItemId: "l3",
      cockpitNodeId: "l4",
    });
  });
});

describe("scope payload builders", () => {
  it("sends only the finest create target", () => {
    expect(buildScopeCreateFields(scopeFromCockpitNode(byId.get("l4")!, modules, flat))).toEqual({
      linked_cockpit_node_id: "l4",
    });
    expect(buildScopeCreateFields(scopeFromCockpitNode(byId.get("l3")!, modules, flat))).toEqual({
      linked_cockpit_node_id: "l3",
    });
    // A bound module is represented by its L2 node, which is finer than module_id.
    expect(buildScopeCreateFields(scopeFromModule(modules[0]!, flat))).toEqual({
      linked_cockpit_node_id: "l2",
    });
    expect(
      buildScopeCreateFields(scopeFromModule(makeModule({ id: "m2", project_id: "p1", title: "No cockpit" }), flat)),
    ).toEqual({ module_id: "m2" });
    // A project bound to an L1 node sends the node; an unbound project sends project_id.
    expect(buildScopeCreateFields(scopeFromProject("p1", flat))).toEqual({
      linked_cockpit_node_id: "l1",
    });
    expect(buildScopeCreateFields(scopeFromProject("p2", flat))).toEqual({ project_id: "p2" });
    expect(buildScopeCreateFields({ projectId: null, moduleId: null, workItemId: null, cockpitNodeId: null })).toEqual({});
  });

  it("builds update patches for clearing and switching levels", () => {
    const ownedL4 = makeTodo({
      project_id: "p1",
      module_id: "m1",
      linked_work_item_id: "l3",
      linked_cockpit_node_id: "l4",
      linked_cockpit_node_level: 4,
    });
    const ownedL3 = makeTodo({
      project_id: "p1",
      module_id: "m1",
      linked_work_item_id: "l3",
      linked_cockpit_node_id: "l3",
      linked_cockpit_node_level: 3,
    });
    expect(
      buildScopeUpdatePatch(ownedL4, {
        projectId: null,
        moduleId: null,
        workItemId: null,
        cockpitNodeId: null,
      }),
    ).toEqual({
      clear_project_id: true,
      clear_module_id: true,
      clear_linked_work_item_id: true,
      clear_linked_cockpit_node_id: true,
    });
    expect(buildScopeUpdatePatch(ownedL4, scopeFromProject("p1", flat))).toEqual({
      linked_cockpit_node_id: "l1",
    });
    expect(buildScopeUpdatePatch(ownedL4, scopeFromModule(modules[0]!, flat))).toEqual({
      linked_cockpit_node_id: "l2",
    });
    expect(buildScopeUpdatePatch(ownedL3, scopeFromCockpitNode(byId.get("l4")!, modules, flat))).toEqual({
      linked_cockpit_node_id: "l4",
    });
    // Same selection is a no-op.
    expect(buildScopeUpdatePatch(ownedL4, scopeFromTodo(ownedL4))).toEqual({});
  });

  it("distinguishes synced L1/L2/L3 mirrors from distinct cockpit categories (L4+, legacy L2, unbound)", () => {
    // Bound L1 project mirror -> false (renders Project tag)
    expect(isCockpitNodeFinest(scopeFromProject("p1", flat))).toBe(false);
    // Bound L2 module mirror -> false (renders Module tag)
    expect(isCockpitNodeFinest(scopeFromModule(modules[0]!, flat))).toBe(false);
    // L3 work item -> false (renders Work Item tag)
    expect(isCockpitNodeFinest(scopeFromCockpitNode(byId.get("l3")!, modules, flat))).toBe(false);
    // L4 sub-node -> true (renders L4 Cockpit tag)
    expect(isCockpitNodeFinest(scopeFromCockpitNode(byId.get("l4")!, modules, flat))).toBe(true);
    // Unbound branch -> true
    expect(isCockpitNodeFinest(scopeFromCockpitNode(byId.get("u2")!, modules, flat))).toBe(true);
    // Legacy L2 grouping under a project without a module -> true (must not collapse back to Project)
    expect(
      isCockpitNodeFinest({
        projectId: "p1",
        moduleId: null,
        workItemId: null,
        cockpitNodeId: "legacy-l2",
        cockpitNodeLevel: 2,
      }),
    ).toBe(true);
    // Label prefix avoids duplicating code already in title
    expect(formatLinkedScopeLabel("01.02", "Phase 1")).toBe("01.02 Phase 1");
    expect(formatLinkedScopeLabel("01.02", "01.02 Phase 1")).toBe("01.02 Phase 1");
  });
});
