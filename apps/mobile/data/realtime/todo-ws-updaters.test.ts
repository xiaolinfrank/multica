// @vitest-environment node
import { EMPTY_TODO, EMPTY_TODO_LIST } from "@multica/core/api/todo-schemas";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { todoKeys } from "@/data/queries/todos";
import type { WSSubscriptionSetup } from "@/lib/use-ws-subscriptions";
import { refreshTodos } from "./todo-ws-updaters";
import type { WSClient } from "./ws-client";
import { useTodosRealtime } from "./use-todos-realtime";

const state = vi.hoisted(() => ({
  qc: undefined as unknown as QueryClient,
  setup: undefined as unknown as WSSubscriptionSetup,
}));
vi.mock("@tanstack/react-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-query")>()),
  useQueryClient: () => state.qc,
}));
vi.mock("@/lib/use-ws-subscriptions", () => ({
  useWSSubscriptions: (setup: WSSubscriptionSetup) => { state.setup = setup; },
}));
vi.mock("@/data/api", () => ({ api: {} }));

const wsId = "ws-1";
const todo = { ...EMPTY_TODO, id: "todo-1", workspace_id: wsId, title: "Created" };
const updated = { ...todo, title: "Edited" };
const listKey = todoKeys.list(wsId, { view: "my" });
const issueKey = todoKeys.byIssue(wsId, "issue-1");
const summaryKey = todoKeys.summary(wsId);
const detailKey = todoKeys.detail(wsId, todo.id);
const otherDetailKey = todoKeys.detail("ws-2", todo.id);

function subscribe() {
  const handlers = new Map<string, (payload?: unknown) => void>();
  const ws = {
    on: (type: string, handler: (payload: unknown) => void) => {
      handlers.set(type, handler);
      return () => handlers.delete(type);
    },
    onReconnect: (handler: () => void) => {
      handlers.set("reconnect", handler);
      return () => handlers.delete("reconnect");
    },
  } as unknown as WSClient;
  useTodosRealtime();
  const unsubs = state.setup(ws, wsId);
  return {
    handlers,
    emit(type: string, payload?: unknown) {
      expect(handlers.has(type)).toBe(true);
      handlers.get(type)?.(payload);
    },
    cleanup: () => unsubs?.forEach((unsubscribe) => unsubscribe()),
  };
}

beforeEach(() => {
  state.qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  const page = { ...EMPTY_TODO_LIST, todos: [todo], total: 51, has_more: true };
  state.qc.setQueryData(listKey, { pages: [page], pageParams: [0] });
  state.qc.setQueryData(issueKey, { pages: [page], pageParams: [0] });
  state.qc.setQueryData(summaryKey, page.counts);
  state.qc.setQueryData(otherDetailKey, todo);
});
afterEach(() => state.qc.clear());

describe("mobile todo realtime", () => {
  it("patches created and updated details and refreshes server-owned projections", async () => {
    const subscription = subscribe();
    try {
      subscription.emit("todo:created", { todo });
      expect(state.qc.getQueryData(detailKey)).toEqual(todo);
      await vi.waitFor(() => {
        for (const key of [listKey, issueKey, summaryKey]) {
          expect(state.qc.getQueryState(key)?.isInvalidated).toBe(true);
        }
      });
      subscription.emit("todo:updated", { todo: updated });
      expect(state.qc.getQueryData(detailKey)).toEqual(updated);
      expect(state.qc.getQueryData(otherDetailKey)).toEqual(todo);
      expect(state.qc.getQueryState(detailKey)?.isInvalidated).toBe(false);
      expect(state.qc.getQueryState(otherDetailKey)?.isInvalidated).toBe(false);
    } finally {
      subscription.cleanup();
    }
    expect(subscription.handlers.size).toBe(0);
  });

  it("immediately removes a row and detail when the server revokes workspace visibility", async () => {
    const subscription = subscribe();
    try {
      subscription.emit("todo:updated", { todo: updated });
      subscription.emit("todo:deleted", { todo_id: todo.id });
      expect(state.qc.getQueryData(detailKey)).toBeUndefined();
      expect(state.qc.getQueryData(listKey)).toMatchObject({ pages: [{ todos: [], total: 51, has_more: true }] });
      expect(state.qc.getQueryData(issueKey)).toMatchObject({ pages: [{ todos: [] }] });
      expect(state.qc.getQueryData(otherDetailKey)).toEqual(todo);
      await vi.waitFor(() => expect(state.qc.getQueryState(summaryKey)?.isInvalidated).toBe(true));
      expect(state.qc.getQueryData(detailKey)).toBeUndefined();
    } finally {
      subscription.cleanup();
    }
  });

  it("replaces the record immediately for a mounted observer after visibility is revoked", () => {
    state.qc.setQueryData(detailKey, todo);
    const detail = new QueryObserver(state.qc, { queryKey: detailKey });
    const unsubscribe = detail.subscribe(() => {});
    const subscription = subscribe();
    try {
      expect(detail.getCurrentResult().data).toEqual(todo);
      subscription.emit("todo:deleted", { todo_id: todo.id });
      expect(detail.getCurrentResult().data).toEqual(EMPTY_TODO);
      const privateTodo = { ...updated, visibility: "private" };
      subscription.emit("todo:updated", { todo: privateTodo });
      expect(detail.getCurrentResult().data).toEqual(privateTodo);
    } finally {
      unsubscribe();
      subscription.cleanup();
    }
  });

  it("refreshes details as well as lists and badges on reconnect", async () => {
    state.qc.setQueryData(detailKey, todo);
    const subscription = subscribe();
    try {
      subscription.emit("reconnect");
      await vi.waitFor(() => {
        for (const key of [detailKey, listKey, issueKey, summaryKey]) {
          expect(state.qc.getQueryState(key)?.isInvalidated).toBe(true);
        }
      });
      expect(state.qc.getQueryState(otherDetailKey)?.isInvalidated).toBe(false);
    } finally {
      subscription.cleanup();
    }
  });

  it("replaces an in-flight first read with a post-event summary read", async () => {
    state.qc.removeQueries({ queryKey: summaryKey });
    const firstReadAborted = vi.fn();
    const observer = new QueryObserver(state.qc, {
      queryKey: summaryKey,
      queryFn: vi.fn(({ signal }: { signal: AbortSignal }) => new Promise<{ my_open: number }>((resolve, reject) => {
        signal.addEventListener("abort", () => {
          firstReadAborted();
          reject(signal.reason);
        }, { once: true });
        if (firstReadAborted.mock.calls.length > 0) resolve({ my_open: 4 });
      })),
    });
    const unsubscribe = observer.subscribe(() => {});
    try {
      await refreshTodos(state.qc, wsId);
      expect(firstReadAborted).toHaveBeenCalledOnce();
      expect(observer.getCurrentResult().data).toEqual({ my_open: 4 });
    } finally {
      unsubscribe();
    }
  });
});
