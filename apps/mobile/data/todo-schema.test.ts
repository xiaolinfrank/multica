// @vitest-environment node
import { EMPTY_TODO, EMPTY_TODO_LIST, EMPTY_TODO_SUMMARY } from "@multica/core/api/todo-schemas";
import { InfiniteQueryObserver, QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "./api";
import { issueTodosOptions } from "./queries/todos";

vi.hoisted(() => {
  process.env.EXPO_PUBLIC_API_URL = "https://api.example.test";
});
vi.mock("@/data/workspace-store", () => ({ getCurrentSlug: () => null }));

const fetchMock = vi.fn<typeof fetch>();
const todoPath = "https://api.example.test/api/todos";
const rawTodo = { id: "todo-1", workspace_id: "ws-1", title: "Review notes" };
const doneAt = "2026-12-08T03:00:00Z";

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("mobile todo API responses", () => {
  it("preserves the full-scope total and normalizes independent assignee sign-off", async () => {
    fetchMock.mockResolvedValue(Response.json({
      todos: [{ ...rawTodo, assignees: [{ user_id: "u1", completed_at: doneAt }, { user_id: "u2" }] }],
      counts: { my_open: 2 },
      total: 81,
      has_more: true,
    }));
    const result = await api.listTodos({ view: "my", linked_issue_id: "MUL-123", offset: 0, limit: 50, q: "江 review" });
    expect(fetchMock).toHaveBeenCalledWith(
      `${todoPath}?view=my&linked_issue_id=MUL-123&offset=0&limit=50&q=%E6%B1%9F+review`,
      expect.any(Object),
    );
    expect(result).toMatchObject({
      total: 81, has_more: true, counts: { my_open: 2, my_overdue: 0 },
      todos: [{
        ...rawTodo,
        status: "open",
        assignee_user_id: "u1",
        assignee_user_ids: ["u1", "u2"],
        assignees: [{ user_id: "u1", completed_at: doneAt }, { user_id: "u2", completed_at: null }],
      }],
    });
  });

  it("paginates the issue list while preserving the server's total", async () => {
    fetchMock
      .mockResolvedValueOnce(Response.json({ todos: [rawTodo], total: 2, has_more: true }))
      .mockResolvedValueOnce(Response.json({ todos: [{ ...rawTodo, id: "todo-2" }], total: 2, has_more: false }));
    const qc = new QueryClient();
    const observer = new InfiniteQueryObserver(qc, issueTodosOptions("ws-1", "MUL-123"));
    const unsubscribe = observer.subscribe(() => {});
    try {
      await vi.waitFor(() => expect(observer.getCurrentResult().hasNextPage).toBe(true));
      const result = await observer.fetchNextPage();
      expect(result.hasNextPage).toBe(false);
      expect(result.data?.pages.map(({ total }) => total)).toEqual([2, 2]);
      const filters = "linked_issue_id=MUL-123&status=all";
      expect(fetchMock).toHaveBeenNthCalledWith(1, `${todoPath}?${filters}&limit=50&offset=0`, expect.any(Object));
      expect(fetchMock).toHaveBeenNthCalledWith(2, `${todoPath}?${filters}&limit=50&offset=1`, expect.any(Object));
    } finally {
      unsubscribe();
      qc.clear();
    }
  });

  it("synthesizes sign-off rows for a legacy single assignee", async () => {
    fetchMock.mockResolvedValue(Response.json({ ...rawTodo, status: "done", assignee_user_id: "u1", completed_at: doneAt }));
    const result = await api.getTodo(rawTodo.id);
    expect(fetchMock).toHaveBeenCalledWith(`${todoPath}/${rawTodo.id}`, expect.any(Object));
    expect(result.assignee_user_ids).toEqual(["u1"]);
    expect(result.assignees).toMatchObject([{ user_id: "u1", completed_at: doneAt }]);
  });

  it("returns typed fallbacks for malformed list, summary, detail and write bodies", async () => {
    fetchMock
      .mockResolvedValueOnce(Response.json({ todos: [{ id: 3 }] }))
      .mockResolvedValueOnce(Response.json({ my_open: "four" }))
      .mockResolvedValueOnce(Response.json({ id: false }))
      .mockResolvedValueOnce(Response.json({ issue: null }));
    await expect(api.listTodos()).resolves.toEqual(EMPTY_TODO_LIST);
    await expect(api.getTodoSummary()).resolves.toEqual(EMPTY_TODO_SUMMARY);
    await expect(api.getTodo(rawTodo.id)).resolves.toEqual(EMPTY_TODO);
    await expect(api.promoteTodo(rawTodo.id)).resolves.toEqual({ todo: EMPTY_TODO, issue: { id: "", identifier: "", title: "" } });
    expect(fetchMock).toHaveBeenNthCalledWith(2, `${todoPath}/summary`, expect.any(Object));
    expect(fetchMock).toHaveBeenNthCalledWith(4, `${todoPath}/${rawTodo.id}/promote`, expect.objectContaining({ method: "POST", body: "{}" }));
    expect(console.warn).toHaveBeenCalledTimes(4);
  });

  it.each(["list", "summary", "detail"] as const)("forwards abort to the %s request", async (kind) => {
    fetchMock.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
      const signal = init?.signal;
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    const controller = new AbortController();
    const options = { signal: controller.signal };
    const pending = {
      list: () => api.listTodos({}, options),
      summary: () => api.getTodoSummary(options),
      detail: () => api.getTodo(rawTodo.id, options),
    }[kind]();
    const reason = new Error("query canceled");
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
  });
});
