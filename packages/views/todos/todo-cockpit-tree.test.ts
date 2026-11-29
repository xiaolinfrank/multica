// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { CockpitNode } from "@multica/core/types";
import { flattenCockpitNodes, formatCockpitNodeLabel } from "./todo-cockpit-tree";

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

describe("flattenCockpitNodes", () => {
  it("flattens arbitrary-depth trees (L1 -> L2 -> L3 -> L4) with inherited bindings and breadcrumbs", () => {
    const nodes: CockpitNode[] = [
      makeNode({ id: "l4", parent_id: "l3", code: "01.02.01.01", name: "Ethics Check", position: 0, kind: "work_item" }),
      makeNode({ id: "l2", parent_id: "l1", code: "01.02", name: "Clinical", position: 0, project_id: "p1", module_id: "m1", kind: "module" }),
      makeNode({ id: "l1", parent_id: null, code: "01", name: "R&D", position: 0, project_id: "p1", kind: "project" }),
      makeNode({ id: "l3", parent_id: "l2", code: "01.02.01", name: "Protocol", position: 0, kind: "work_item" }),
    ];

    const flat = flattenCockpitNodes(nodes);
    expect(flat.map((n) => [n.id, n.level, n.isWorkItem, n.resolvedProjectId, n.resolvedModuleId])).toEqual([
      ["l1", 1, false, "p1", null],
      ["l2", 2, false, "p1", "m1"],
      ["l3", 3, true, "p1", "m1"],
      ["l4", 4, false, "p1", "m1"],
    ]);
    expect(flat[3]?.ancestors).toEqual(["01 R&D", "01.02 Clinical", "01.02.01 Protocol"]);
  });

  it("formats code + name cleanly", () => {
    expect(formatCockpitNodeLabel("01.02", "Clinical")).toBe("01.02 Clinical");
    expect(formatCockpitNodeLabel("", "Only name")).toBe("Only name");
    expect(formatCockpitNodeLabel("01", "")).toBe("01");
  });
});
