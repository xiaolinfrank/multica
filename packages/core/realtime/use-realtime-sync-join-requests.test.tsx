/** @vitest-environment jsdom */
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WSClient } from "../api/ws-client";
import { setApiInstance } from "../api";
import type { ApiClient } from "../api/client";
import { createQueryClient } from "../query-client";
import type { Workspace } from "../types";
import { workspaceKeys } from "../workspace/queries";
import {
  markWorkspaceLeavePending,
  unmarkWorkspaceLeavePending,
} from "../workspace/pending-leave";
import { forgetLocalSearchIndex } from "../search-index/instance";
import { useRealtimeSync, type RealtimeSyncStores } from "./use-realtime-sync";

vi.mock("../search-index/instance", () => ({
  forgetLocalSearchIndex: vi.fn(async () => undefined),
}));
vi.mock("../platform/workspace-storage", () => ({
  getCurrentWsId: () => "ws-1",
  getCurrentSlug: () => "test-ws",
  createWorkspaceAwareStorage: (adapter: unknown) => adapter,
  registerForWorkspaceRehydration: () => {},
}));
vi.mock("../paths", () => ({
  useHasOnboarded: () => true,
  resolvePostAuthDestination: () => "/",
}));

afterEach(() => {
  cleanup();
  unmarkWorkspaceLeavePending("ws-1");
  vi.restoreAllMocks();
});

function createWrapper(qc: ReturnType<typeof createQueryClient>) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
  };
}

function createHandlers() {
  const handlers: Record<string, (payload: unknown, actorId?: string) => void> =
    {};
  const ws = {
    on: (event: string, handler: (payload: unknown) => void) => {
      handlers[event] = handler;
      return () => {
        delete handlers[event];
      };
    },
    onAny: () => () => {},
    onReconnect: () => () => {},
  } as unknown as WSClient;
  return { ws, handlers };
}

function createStores(refreshMe = vi.fn(async () => {})) {
  return {
    refreshMe,
    stores: {
      authStore: { getState: () => ({ user: { id: "u1" }, refreshMe }) },
    } as unknown as RealtimeSyncStores,
  };
}

const makeWorkspace = (id: string, slug: string): Workspace => ({
  id,
  name: slug,
  slug,
  description: null,
  context: null,
  settings: {},
  repos: [],
  issue_prefix: "MUL",
  avatar_url: null,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
});

describe("useRealtimeSync — join requests", () => {
  it("refreshes the admin pending list and discovery on join_request:created", () => {
    const qc = createQueryClient();
    const { ws, handlers } = createHandlers();
    const { stores } = createStores();
    qc.setQueryData(workspaceKeys.joinRequests("ws-1", "pending"), []);
    qc.setQueryData(workspaceKeys.joinRequests("ws-2", "pending"), []);
    qc.setQueryData(workspaceKeys.myJoinRequests(), []);
    qc.setQueryData(workspaceKeys.discover(""), { items: [], total: 0 });

    renderHook(() => useRealtimeSync(ws, stores), {
      wrapper: createWrapper(qc),
    });

    act(() => {
      handlers["join_request:created"]!({
        request: { id: "req-1", workspace_id: "ws-1" },
        user_id: "u2",
        workspace_id: "ws-1",
      });
    });

    expect(qc.getQueryState(workspaceKeys.joinRequests("ws-1", "pending"))?.isInvalidated).toBe(true);
    expect(qc.getQueryState(workspaceKeys.myJoinRequests())?.isInvalidated).toBe(true);
    expect(qc.getQueryState(workspaceKeys.discover(""))?.isInvalidated).toBe(true);
    // Another workspace's admin list is untouched.
    expect(qc.getQueryState(workspaceKeys.joinRequests("ws-2", "pending"))?.isInvalidated).toBe(false);
  });

  it("refreshes the decided request and, on self approval, the workspace list and profile", () => {
    const qc = createQueryClient();
    const { ws, handlers } = createHandlers();
    const { stores, refreshMe } = createStores();
    qc.setQueryData(workspaceKeys.list(), [makeWorkspace("ws-1", "acme")]);
    qc.setQueryData(workspaceKeys.joinRequests("ws-1", "pending"), []);
    qc.setQueryData(workspaceKeys.joinRequest("ws-1", "req-1"), {
      id: "req-1",
      status: "pending",
    });
    qc.setQueryData(workspaceKeys.discover(""), { items: [], total: 0 });

    renderHook(() => useRealtimeSync(ws, stores), {
      wrapper: createWrapper(qc),
    });

    act(() => {
      handlers["join_request:updated"]!({
        request: { id: "req-1", workspace_id: "ws-1", status: "approved" },
        user_id: "u1",
        workspace_id: "ws-1",
      });
    });

    expect(qc.getQueryState(workspaceKeys.joinRequests("ws-1", "pending"))?.isInvalidated).toBe(true);
    expect(qc.getQueryState(workspaceKeys.joinRequest("ws-1", "req-1"))?.isInvalidated).toBe(true);
    expect(qc.getQueryState(workspaceKeys.list())?.isInvalidated).toBe(true);
    expect(qc.getQueryState(workspaceKeys.discover(""))?.isInvalidated).toBe(true);
    expect(refreshMe).toHaveBeenCalledTimes(1);
  });

  it("leaves the workspace list and profile alone when someone else is approved", () => {
    const qc = createQueryClient();
    const { ws, handlers } = createHandlers();
    const { stores, refreshMe } = createStores();
    qc.setQueryData(workspaceKeys.list(), [makeWorkspace("ws-1", "acme")]);
    qc.setQueryData(workspaceKeys.myJoinRequests(), []);

    renderHook(() => useRealtimeSync(ws, stores), {
      wrapper: createWrapper(qc),
    });

    act(() => {
      handlers["join_request:updated"]!({
        request: { id: "req-1", workspace_id: "ws-1", status: "approved" },
        user_id: "u2",
        workspace_id: "ws-1",
      });
    });

    expect(qc.getQueryState(workspaceKeys.list())?.isInvalidated).toBe(false);
    expect(qc.getQueryState(workspaceKeys.myJoinRequests())?.isInvalidated).toBe(true);
    expect(refreshMe).not.toHaveBeenCalled();
  });
});

describe("useRealtimeSync — self-initiated leave", () => {
  it("skips relocation for a member:removed caused by this client's LEAVE", () => {
    const qc = createQueryClient();
    const { ws, handlers } = createHandlers();
    const { stores } = createStores();
    const onToast = vi.fn();
    renderHook(() => useRealtimeSync(ws, stores, onToast), {
      wrapper: createWrapper(qc),
    });

    markWorkspaceLeavePending("ws-1");
    act(() => {
      handlers["member:removed"]!({
        member_id: "m1",
        user_id: "u1",
        workspace_id: "ws-1",
      });
    });

    // useLeaveWorkspace.onSuccess owns cleanup and navigation.
    expect(forgetLocalSearchIndex).not.toHaveBeenCalled();
    expect(onToast).not.toHaveBeenCalled();
  });

  it("still relocates for a removal initiated elsewhere", async () => {
    setApiInstance({
      listWorkspaces: vi.fn().mockResolvedValue([]),
    } as unknown as ApiClient);
    const qc = createQueryClient();
    const { ws, handlers } = createHandlers();
    const { stores } = createStores();
    const onToast = vi.fn();
    renderHook(() => useRealtimeSync(ws, stores, onToast), {
      wrapper: createWrapper(qc),
    });

    await act(async () => {
      handlers["member:removed"]!({
        member_id: "m1",
        user_id: "u1",
        workspace_id: "ws-1",
      });
      // Let the relocation lookup settle before teardown.
      await Promise.resolve();
    });

    expect(forgetLocalSearchIndex).toHaveBeenCalledWith("ws-1");
    expect(onToast).toHaveBeenCalledWith(
      "You were removed from this workspace",
      "info",
    );
  });
});
