// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
  closePane,
  closeTab,
  collectTerminalsInNode,
  fetchAggregatedWorkspaceDoc,
  generateHerdrId,
  insertPaneSplit,
  normalizeHerdrWorkspaceDoc,
  removePaneFromTree,
  renameSpace,
  renameTab,
  startInteractiveSession,
  type HerdrWorkspaceRpcClient,
} from "./herdr-workspace-doc";
import type { HerdrPaneNode, LocalAgentRegistryFile } from "../shared/types";

function makeRegistry(overrides: Partial<LocalAgentRegistryFile> = {}): LocalAgentRegistryFile {
  return {
    schemaVersion: 1,
    updatedAt: "2026-12-06T00:00:00.000Z",
    platform: "darwin",
    hcBinary: "/usr/local/bin/hc",
    herdrAppAvailable: true,
    agents: [
      {
        id: "opencode",
        label: "OpenCode",
        available: true,
        binaryPath: "/opt/homebrew/bin/opencode",
        capabilities: ["code"],
        nonInteractiveArgs: ["run", "{{prompt}}"],
      },
      {
        id: "codex",
        label: "Codex",
        available: false,
        binaryPath: null,
        capabilities: ["code"],
        nonInteractiveArgs: ["exec", "{{prompt}}"],
      },
    ],
    ...overrides,
  };
}

describe("normalizeHerdrWorkspaceDoc", () => {
  it("preserves unknown native Herdr fields on spaces, tabs, and panes for round-trip safety", () => {
    const raw = {
      spaces: [
        {
          id: "sp1",
          name: "Work",
          folder: "/repo",
          color: "#3366ff",
          pinned: true,
          tabs: [
            {
              id: "tb1",
              name: "Main",
              activePane: "p1",
              root: {
                id: "r1",
                type: "row",
                weights: [0.6, 0.4],
                zoomed: false,
                children: [
                  {
                    id: "p1",
                    type: "block",
                    content: { terminal: "t8p", customContentFlag: 123 },
                    customPaneFlag: "keep-me",
                  },
                  {
                    id: "p2",
                    type: "block",
                    content: { mod: "files", props: { path: "/repo", showHidden: true } },
                  },
                ],
              },
            },
          ],
        },
      ],
    };

    const spaces = normalizeHerdrWorkspaceDoc(raw);
    expect(spaces).toHaveLength(1);
    const space = spaces[0] as unknown as Record<string, unknown>;
    expect(space.color).toBe("#3366ff");
    expect(space.pinned).toBe(true);

    const tab = spaces[0]?.tabs[0] as unknown as Record<string, unknown>;
    expect(tab.activePane).toBe("p1");

    const root = spaces[0]?.tabs[0]?.root as unknown as Record<string, unknown>;
    expect(root.weights).toEqual([0.6, 0.4]);
    expect(root.zoomed).toBe(false);

    const child0 = spaces[0]?.tabs[0]?.root.children?.[0] as unknown as Record<string, unknown>;
    expect(child0.customPaneFlag).toBe("keep-me");
    expect((child0.content as Record<string, unknown>).customContentFlag).toBe(123);

    const child1 = spaces[0]?.tabs[0]?.root.children?.[1];
    expect(child1?.content).toEqual({
      mod: "files",
      props: { path: "/repo", showHidden: true },
    });
  });

  it("tags remote spaces with machine name and qualifies bare terminal addresses", () => {
    const raw = {
      spaces: [
        {
          id: "sp-remote",
          name: "GPU Box",
          folder: "/srv/app",
          tabs: [
            {
              id: "tb-remote",
              name: "Shell",
              root: {
                id: "p-remote",
                type: "block",
                content: { terminal: "t42" },
              },
            },
          ],
        },
      ],
    };

    const spaces = normalizeHerdrWorkspaceDoc(raw, "gpu-box");
    expect(spaces[0]?.machine).toBe("gpu-box");
    expect(spaces[0]?.tabs[0]?.root.content?.terminal).toBe("gpu-box/t42");
  });
});

describe("fetchAggregatedWorkspaceDoc", () => {
  it("aggregates local and connected non-temporary remote machines without failing on unreachable remotes", async () => {
    const callRpc = vi.fn(
      async (method: string, params?: Record<string, unknown>) => {
        if (method === "machine.list") {
          return {
            machines: [
              { name: "mac-mini", state: "connected", host: "10.0.0.2", version: "0.1.23" },
              { name: "broken-box", state: "connected" },
              { name: "offline-box", state: "disconnected" },
              { name: "temp-box", state: "connected", temporary: true },
            ],
          };
        }
        if (method === "doc.get" && !params?.on) {
          return {
            version: 5,
            value: {
              spaces: [
                {
                  id: "sp-local",
                  name: "Local",
                  folder: "/Users/dev",
                  tabs: [
                    {
                      id: "tb-local",
                      name: "Main",
                      root: { id: "p-local", type: "block", content: { terminal: "t1" } },
                    },
                  ],
                },
              ],
            },
          };
        }
        if (method === "doc.get" && params?.on === "mac-mini") {
          return {
            version: 12,
            value: {
              spaces: [
                {
                  id: "sp-mini",
                  name: "Mini",
                  folder: "/Users/mini",
                  tabs: [
                    {
                      id: "tb-mini",
                      name: "Build",
                      root: { id: "p-mini", type: "block", content: { terminal: "t9" } },
                    },
                  ],
                },
              ],
            },
          };
        }
        if (method === "doc.get" && params?.on === "broken-box") {
          throw new Error("remote timeout");
        }
        throw new Error(`unexpected RPC ${method}`);
      },
    );

    const doc = await fetchAggregatedWorkspaceDoc({ callRpc } as HerdrWorkspaceRpcClient);
    expect(doc.version).toBe(5);
    expect(doc.machines).toHaveLength(4);
    expect(doc.machineVersions).toEqual({ "mac-mini": 12 });
    expect(doc.spaces).toHaveLength(2);
    expect(doc.spaces[0]?.id).toBe("sp-local");
    expect(doc.spaces[0]?.tabs[0]?.root.content?.terminal).toBe("t1");
    expect(doc.spaces[1]?.machine).toBe("mac-mini");
    expect(doc.spaces[1]?.tabs[0]?.root.content?.terminal).toBe("mac-mini/t9");
    // Must not fetch doc from disconnected or temporary machines.
    expect(callRpc).not.toHaveBeenCalledWith(
      "doc.get",
      expect.objectContaining({ on: "offline-box" }),
      expect.anything(),
    );
    expect(callRpc).not.toHaveBeenCalledWith(
      "doc.get",
      expect.objectContaining({ on: "temp-box" }),
      expect.anything(),
    );
  });
});

describe("pure pane tree helpers", () => {
  it("generates Herdr-formatted 32-hex IDs", () => {
    expect(generateHerdrId("sp")).toMatch(/^sp[0-9a-f]{32}$/);
    expect(generateHerdrId("tb")).toMatch(/^tb[0-9a-f]{32}$/);
    expect(generateHerdrId("p")).toMatch(/^p[0-9a-f]{32}$/);
  });

  it("insertPaneSplit splits right into row, down into column, appends in same-direction containers, and handles nested splits", () => {
    const p1: HerdrPaneNode = { id: "p1", type: "block", content: { terminal: "t1" } };
    const p2: HerdrPaneNode = { id: "p2", type: "block", content: { terminal: "t2" } };
    const p3: HerdrPaneNode = { id: "p3", type: "block", content: { terminal: "t3" } };
    const p4: HerdrPaneNode = { id: "p4", type: "block", content: { terminal: "t4" } };

    // Split p1 right -> row [p1, p2]
    const rowTree = insertPaneSplit(p1, "p1", p2, "right");
    expect(rowTree.type).toBe("row");
    expect(rowTree.children?.map((c) => c.id)).toEqual(["p1", "p2"]);
    expect(rowTree.weights).toEqual([0.5, 0.5]);

    // Split p2 right inside existing row -> flat row [p1, p2, p3]
    const flatRow = insertPaneSplit(rowTree, "p2", p3, "right");
    expect(flatRow.type).toBe("row");
    expect(flatRow.children?.map((c) => c.id)).toEqual(["p1", "p2", "p3"]);
    expect(flatRow.weights).toEqual([0.5, 0.25, 0.25]);

    // Split p2 down inside row -> nested column [p2, p4]
    const nested = insertPaneSplit(flatRow, "p2", p4, "down");
    expect(nested.type).toBe("row");
    expect(nested.children?.[1]?.type).toBe("column");
    expect(nested.children?.[1]?.children?.map((c) => c.id)).toEqual(["p2", "p4"]);
    expect(collectTerminalsInNode(nested)).toEqual(["t1", "t2", "t4", "t3"]);
  });

  it("removePaneFromTree collapses single-child containers and returns null when empty", () => {
    const tree: HerdrPaneNode = {
      id: "r1",
      type: "row",
      weights: [0.5, 0.5],
      children: [
        { id: "p1", type: "block", content: { terminal: "t1" } },
        {
          id: "c1",
          type: "column",
          weights: [0.5, 0.5],
          children: [
            { id: "p2", type: "block", content: { terminal: "t2" } },
            { id: "p3", type: "block", content: { terminal: "t3" } },
          ],
        },
      ],
    };

    // Removing p2 collapses c1 to p3.
    const afterP2 = removePaneFromTree(tree, "p2");
    expect(afterP2?.type).toBe("row");
    expect(afterP2?.children?.map((c) => c.id)).toEqual(["p1", "p3"]);

    // Removing p1 collapses r1 to p3.
    const afterP1 = removePaneFromTree(afterP2 as HerdrPaneNode, "p1");
    expect(afterP1?.id).toBe("p3");
    expect(afterP1?.type).toBe("block");

    // Removing last pane returns null.
    expect(removePaneFromTree(afterP1 as HerdrPaneNode, "p3")).toBeNull();
  });
});

describe("startInteractiveSession", () => {
  it("enforces the program allowlist and rejects arbitrary commands", async () => {
    const callRpc = vi.fn();
    const res = await startInteractiveSession(
      { callRpc } as HerdrWorkspaceRpcClient,
      makeRegistry(),
      { program: "bash -c 'rm -rf /'" },
    );
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/allowlist/i);
    expect(callRpc).not.toHaveBeenCalled();

    const missingAgent = await startInteractiveSession(
      { callRpc } as HerdrWorkspaceRpcClient,
      makeRegistry(),
      { program: "codex" },
    );
    expect(missingAgent.ok).toBe(false);
    expect(missingAgent.error).toMatch(/unavailable|not installed/i);
    expect(callRpc).not.toHaveBeenCalled();
  });

  it("creates a new space for an agent with keep:true, herdr + bayclaw labels, and retries once on doc.set conflict", async () => {
    let docVersion = 2;
    let docSetCalls = 0;
    const savedDocs: Array<Record<string, unknown>> = [];
    const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];

    const callRpc = vi.fn(
      async (method: string, params: Record<string, unknown> = {}) => {
        rpcCalls.push({ method, params });
        if (method === "terminal.run") {
          return { address: "t101" };
        }
        if (method === "terminal.send") {
          return { ok: true };
        }
        if (method === "doc.get") {
          return {
            version: docVersion,
            value: {
              extraTopLevel: "preserve-me",
              spaces: [],
            },
          };
        }
        if (method === "doc.set") {
          docSetCalls += 1;
          if (docSetCalls === 1) {
            docVersion = 3;
            throw new Error("version conflict");
          }
          savedDocs.push(params.value as Record<string, unknown>);
          return { version: docVersion + 1 };
        }
        throw new Error(`unexpected ${method}`);
      },
    );

    const res = await startInteractiveSession(
      { callRpc } as HerdrWorkspaceRpcClient,
      makeRegistry(),
      {
        program: "opencode",
        cwd: "/work/project",
        name: "Feature Space",
        prompt: "Inspect tests",
      },
    );

    expect(res.ok).toBe(true);
    expect(res.address).toBe("t101");
    expect(res.spaceId).toMatch(/^sp[0-9a-f]{32}$/);
    expect(res.tabId).toMatch(/^tb[0-9a-f]{32}$/);
    expect(res.paneId).toMatch(/^p[0-9a-f]{32}$/);

    const runCall = rpcCalls.find((c) => c.method === "terminal.run");
    expect(runCall?.params).toEqual({
      keep: true,
      no_parent: true,
      argv: ["/opt/homebrew/bin/opencode"],
      cwd: "/work/project",
      labels: {
        "herdr.space": res.spaceId,
        "herdr.tab": res.tabId,
        "bayclaw.managed": "1",
        "bayclaw.source": "manual",
        "bayclaw.agent": "opencode",
      },
    });

    // Prompt was forwarded via terminal.send.
    expect(
      rpcCalls.some(
        (c) =>
          c.method === "terminal.send" &&
          c.params.terminal === "t101" &&
          c.params.text === "Inspect tests",
      ),
    ).toBe(true);

    // Retried once after conflict and preserved top-level unknown field.
    expect(docSetCalls).toBe(2);
    const savedDoc = savedDocs[0];
    expect(savedDoc?.extraTopLevel).toBe("preserve-me");
    const spaces = savedDoc?.spaces as Array<{ id: string; name: string; folder: string; tabs: Array<{ id: string; root: HerdrPaneNode }> }>;
    expect(spaces).toHaveLength(1);
    expect(spaces[0]?.id).toBe(res.spaceId);
    expect(spaces[0]?.name).toBe("Feature Space");
    expect(spaces[0]?.folder).toBe("/work/project");
    expect(spaces[0]?.tabs[0]?.root.type).toBe("row");
    expect(spaces[0]?.tabs[0]?.root.children?.[0]?.content?.terminal).toBe("t101");
  });

  it("supports adding a tab in an existing space and splitting a pane in an existing tab (including shell without bayclaw labels)", async () => {
    let docState = {
      version: 1,
      value: {
        spaces: [
          {
            id: "sp-existing",
            name: "Main",
            folder: "/repo",
            tabs: [
              {
                id: "tb-existing",
                name: "Tab 1",
                root: { id: "p-existing", type: "block", content: { terminal: "t1" } },
              },
            ],
          },
        ],
      } as Record<string, unknown>,
    };
    let nextTerm = 2;

    const callRpc = vi.fn(
      async (method: string, params: Record<string, unknown> = {}) => {
        if (method === "terminal.run") {
          return { address: `t${nextTerm++}` };
        }
        if (method === "doc.get") {
          return { version: docState.version, value: docState.value };
        }
        if (method === "doc.set") {
          docState = {
            version: docState.version + 1,
            value: params.value as Record<string, unknown>,
          };
          return { version: docState.version };
        }
        throw new Error(`unexpected ${method}`);
      },
    );

    // 1. Add new shell tab in existing space.
    const tabRes = await startInteractiveSession(
      { callRpc } as HerdrWorkspaceRpcClient,
      makeRegistry(),
      { program: "shell", spaceId: "sp-existing", name: "Shell 2" },
    );
    expect(tabRes.ok).toBe(true);
    expect(tabRes.spaceId).toBe("sp-existing");
    expect(tabRes.address).toBe("t2");

    // Verify shell did not attach bayclaw.* labels and omitted argv.
    const shellRun = callRpc.mock.calls.find(
      ([m]) => m === "terminal.run",
    )?.[1] as Record<string, unknown>;
    expect(shellRun.argv).toBeUndefined();
    expect(shellRun.keep).toBe(true);
    expect(shellRun.labels).toEqual({
      "herdr.space": "sp-existing",
      "herdr.tab": tabRes.tabId,
    });

    // 2. Split inside tb-existing to the right of p-existing.
    const splitRes = await startInteractiveSession(
      { callRpc } as HerdrWorkspaceRpcClient,
      makeRegistry(),
      {
        program: "shell",
        spaceId: "sp-existing",
        tabId: "tb-existing",
        splitDirection: "right",
        splitTargetPaneId: "p-existing",
      },
    );
    expect(splitRes.ok).toBe(true);
    expect(splitRes.tabId).toBe("tb-existing");
    const spaces = docState.value.spaces as Array<{
      tabs: Array<{ id: string; root: HerdrPaneNode }>;
    }>;
    expect(spaces[0]?.tabs).toHaveLength(2);
    expect(spaces[0]?.tabs[0]?.root.type).toBe("row");
    expect(collectTerminalsInNode(spaces[0]?.tabs[0]?.root)).toEqual(["t1", "t3"]);
  });

  it("writes bare local terminal IDs when targeting a remote machine", async () => {
    const writtenValues: Array<Record<string, unknown>> = [];
    const callRpc = vi.fn(
      async (method: string, params: Record<string, unknown> = {}) => {
        if (method === "terminal.run") {
          expect(params.on).toBe("gpu-box");
          expect(params.argv).toEqual(["claude"]);
          return { address: "gpu-box/t88" };
        }
        if (method === "doc.get") {
          expect(params.on).toBe("gpu-box");
          return { version: 1, value: { spaces: [] } };
        }
        if (method === "doc.set") {
          expect(params.on).toBe("gpu-box");
          writtenValues.push(params.value as Record<string, unknown>);
          return { version: 2 };
        }
        throw new Error(`unexpected ${method}`);
      },
    );

    const res = await startInteractiveSession(
      { callRpc } as HerdrWorkspaceRpcClient,
      makeRegistry(),
      { program: "claude-code", machine: "gpu-box", cwd: "/srv/code" },
    );

    expect(res.ok).toBe(true);
    expect(res.address).toBe("gpu-box/t88");
    const spaces = writtenValues[0]?.spaces as Array<{
      machine?: string;
      tabs: Array<{ root: HerdrPaneNode }>;
    }>;
    expect(spaces[0]?.machine).toBeUndefined();
    expect(spaces[0]?.tabs[0]?.root.type).toBe("row");
    expect(spaces[0]?.tabs[0]?.root.children?.[0]?.content?.terminal).toBe("t88");
  });
});

describe("closePane, closeTab, renameSpace, renameTab", () => {
  it("mutates workspace doc cleanly and kills closed pane/tab terminals", async () => {
    let docState = {
      version: 10,
      value: {
        spaces: [
          {
            id: "sp1",
            name: "Old Space",
            folder: "/repo",
            customSpace: "keep",
            tabs: [
              {
                id: "tb1",
                name: "Tab A",
                root: {
                  id: "r1",
                  type: "row",
                  children: [
                    { id: "p1", type: "block", content: { terminal: "t1" } },
                    { id: "p2", type: "block", content: { terminal: "t2" } },
                  ],
                },
              },
              {
                id: "tb2",
                name: "Tab B",
                root: {
                  id: "r2",
                  type: "column",
                  children: [
                    { id: "p3", type: "block", content: { terminal: "t3" } },
                    { id: "p4", type: "block", content: { terminal: "t4" } },
                  ],
                },
              },
            ],
          },
        ],
      } as Record<string, unknown>,
    };
    const killed: string[] = [];

    const callRpc = vi.fn(
      async (method: string, params: Record<string, unknown> = {}) => {
        if (method === "doc.get") {
          return { version: docState.version, value: docState.value };
        }
        if (method === "doc.set") {
          docState = {
            version: docState.version + 1,
            value: params.value as Record<string, unknown>,
          };
          return { version: docState.version };
        }
        if (method === "terminal.kill") {
          killed.push(String(params.terminal));
          return { ok: true };
        }
        throw new Error(`unexpected ${method}`);
      },
    );

    const client = { callRpc } as HerdrWorkspaceRpcClient;

    // Rename space and tab.
    expect(await renameSpace(client, { spaceId: "sp1", name: "Renamed Space" })).toEqual({
      ok: true,
    });
    expect(
      await renameTab(client, { spaceId: "sp1", tabId: "tb1", name: "Renamed Tab" }),
    ).toEqual({ ok: true });

    let spaces = docState.value.spaces as Array<{
      id: string;
      name: string;
      customSpace?: string;
      tabs: Array<{ id: string; name: string; root: HerdrPaneNode }>;
    }>;
    expect(spaces[0]?.name).toBe("Renamed Space");
    expect(spaces[0]?.customSpace).toBe("keep");
    expect(spaces[0]?.tabs[0]?.name).toBe("Renamed Tab");

    // Close one pane in tb1 -> collapses row to p1 and kills t2.
    expect(
      await closePane(client, { spaceId: "sp1", tabId: "tb1", paneId: "p2" }),
    ).toEqual({ ok: true });
    expect(killed).toEqual(["t2"]);
    spaces = docState.value.spaces as typeof spaces;
    expect(spaces[0]?.tabs[0]?.root.id).toBe("p1");

    // Close entire tb2 -> kills both t3 and t4.
    expect(await closeTab(client, { spaceId: "sp1", tabId: "tb2" })).toEqual({
      ok: true,
    });
    expect(killed).toEqual(["t2", "t3", "t4"]);
    spaces = docState.value.spaces as typeof spaces;
    expect(spaces[0]?.tabs).toHaveLength(1);

    // Close last remaining pane in sp1 -> removes tab and empty space, kills t1.
    expect(
      await closePane(client, { spaceId: "sp1", tabId: "tb1", paneId: "p1" }),
    ).toEqual({ ok: true });
    expect(killed).toEqual(["t2", "t3", "t4", "t1"]);
    expect(docState.value.spaces).toEqual([]);
  });
});
