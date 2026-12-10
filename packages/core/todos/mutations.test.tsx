// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, useInfiniteQuery, useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";

import { ApiClient, setApiInstance } from "../api";
import { EMPTY_TODO, EMPTY_TODO_LIST } from "../types";
import { useCompleteTodo, useUpdateTodo } from "./mutations";
import { todoDetailOptions, todoKeys, todoListOptions } from "./queries";

vi.mock("../auth", () => ({ useAuthStore: { getState: () => ({ user: { id: "user-1" } }) } }));
vi.mock("../paths/hooks", () => ({ useCurrentWorkspace: () => ({ id: "ws-1" }) }));

afterEach(() => vi.unstubAllGlobals());

function withQueryClient(qc: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
  };
}

it("uses separate cache entries for each non-empty todo tag", () => {
  const unfiltered = todoKeys.list("ws-1", { view: "my" });
  expect(todoKeys.list("ws-1", { view: "my", tag: "" })).toEqual(unfiltered);
  expect(todoKeys.list("ws-1", { view: "my", tag: "weekly" })).not.toEqual(unfiltered);
  expect(todoKeys.list("ws-1", { view: "my", tag: "weekly" })).not.toEqual(
    todoKeys.list("ws-1", { view: "my", tag: "daily" }),
  );
});

it("refreshes the filtered todo list after recurring completion without realtime", async () => {
  const todo = {
    ...EMPTY_TODO,
    id: "todo-1",
    workspace_id: "ws-1",
    title: "Review the weekly report",
    number: 1,
    code: "TD-1",
    due_date: "2026-12-10",
    recurrence: "weekly" as const,
    tags: ["team review"],
  };
  const successor = { ...todo, id: "todo-2", number: 2, code: "TD-2", due_date: "2026-12-17" };
  let completed = false;
  let releaseRefetch!: () => void;
  const refetchGate = new Promise<void>((resolve) => { releaseRefetch = resolve; });
  const fetchMock = vi.fn(async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/todos/todo-1/complete") {
      completed = true;
      return Response.json({ ...todo, status: "done", next_todo: successor });
    }
    expect(url.pathname).toBe("/api/todos");
    expect(url.searchParams.get("tag")).toBe("team review");
    if (completed) await refetchGate;
    return Response.json({ todos: [completed ? successor : todo], total: 1 });
  });
  vi.stubGlobal("fetch", fetchMock);
  setApiInstance(new ApiClient("https://api.example.test"));

  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const options = todoListOptions("ws-1", { tag: "team review", status: "open" });
  const { result } = renderHook(
    () => ({ list: useInfiniteQuery(options), complete: useCompleteTodo() }),
    { wrapper: withQueryClient(qc) },
  );
  await waitFor(() => expect(result.current.list.data?.pages[0]?.todos).toEqual([todo]));

  const onSettled = vi.fn();
  let completion!: Promise<void>;
  act(() => { completion = result.current.complete.mutateAsync(todo).then(() => { onSettled(); }); });
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
  expect(onSettled).not.toHaveBeenCalled();
  await act(async () => {
    releaseRefetch();
    await completion;
  });
  expect(qc.getQueryData(options.queryKey)).toMatchObject({ pages: [{ todos: [successor] }] });
});

it("publishes the PATCH revision to cached todo details before the refetch finishes", async () => {
  const todo = { ...EMPTY_TODO, id: "todo-1", workspace_id: "ws-1", code: "TD-1", revision: 3 };
  const updated = { ...todo, revision: 4, due_time: "14:00" };
  let releaseRefetch!: () => void;
  const refetchGate = new Promise<void>((resolve) => { releaseRefetch = resolve; });
  const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === "PATCH") {
      expect(JSON.parse(String(init.body))).toEqual({ expected_revision: 3, due_time: "14:00" });
    } else {
      await refetchGate;
    }
    return Response.json(updated);
  });
  vi.stubGlobal("fetch", fetchMock);
  setApiInstance(new ApiClient("https://api.example.test"));

  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  const detailKey = todoKeys.detail("ws-1", todo.id);
  const aliasKey = todoKeys.detail("ws-1", todo.code);
  const listKey = todoKeys.list("ws-1", {});
  const issueKey = todoKeys.byIssue("ws-1", "issue-1");
  const otherWorkspaceKey = todoKeys.detail("ws-2", todo.id);
  const page = { ...EMPTY_TODO_LIST, todos: [todo], total: 1 };
  qc.setQueryData(detailKey, todo);
  qc.setQueryData(aliasKey, todo);
  qc.setQueryData(otherWorkspaceKey, todo);
  qc.setQueryData(listKey, { pages: [page], pageParams: [0] });
  qc.setQueryData(issueKey, page);

  const { result } = renderHook(
    () => ({ detail: useQuery(todoDetailOptions("ws-1", todo.id)), update: useUpdateTodo() }),
    { wrapper: withQueryClient(qc) },
  );
  try {
    await act(async () => {
      await result.current.update.mutateAsync({ id: todo.id, expected_revision: todo.revision, due_time: "14:00" });
    });
    await waitFor(() => expect(result.current.detail.isFetching).toBe(true));
    expect(result.current.detail.data).toEqual(updated);
    expect(qc.getQueryData(aliasKey)).toEqual(updated);
    expect(qc.getQueryData(listKey)).toMatchObject({ pages: [{ todos: [updated] }] });
    expect(qc.getQueryData(issueKey)).toMatchObject({ todos: [updated] });
    expect(qc.getQueryData(otherWorkspaceKey)).toEqual(todo);
  } finally {
    await act(async () => { releaseRefetch(); });
  }
});
