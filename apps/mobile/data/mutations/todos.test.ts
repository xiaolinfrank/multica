// @vitest-environment node
import { EMPTY_TODO, EMPTY_TODO_LIST } from "@multica/core/api/todo-schemas";
import type { ListTodosResponse, TodoItem } from "@multica/core/types";
import { InfiniteQueryObserver, QueryClient, QueryObserver, type InfiniteData } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/data/api";
import { issueKeys } from "@/data/queries/issue-keys";
import { todoKeys, todoListOptions } from "@/data/queries/todos";
import { dropTodoDetail, patchTodoDetail, removeTodoFromLists } from "@/data/realtime/todo-ws-updaters";
import { useCompleteTodo, useCreateTodo, useDeleteTodo, usePromoteTodo, useReopenTodo, useUpdateTodo } from "./todos";

const state = vi.hoisted(() => ({
  qc: undefined as unknown as QueryClient,
  unmount: () => {},
}));
vi.mock("@tanstack/react-query", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-query")>();
  return {
    ...actual,
    useQueryClient: () => state.qc,
    useMutation: (options: ConstructorParameters<typeof actual.MutationObserver>[1]) => {
      const observer = new actual.MutationObserver(state.qc, options);
      state.unmount = observer.subscribe(() => {});
      return { mutateAsync: (variables: unknown) => observer.mutate(variables) };
    },
  };
});
vi.mock("@/data/api", () => ({
  api: { listTodos: vi.fn(), createTodo: vi.fn(), deleteTodo: vi.fn(), updateTodo: vi.fn(), promoteTodo: vi.fn(), completeTodo: vi.fn(), reopenTodo: vi.fn() },
}));
vi.mock("@/data/workspace-store", () => ({
  useWorkspaceStore: (select: (state: { currentWorkspaceId: string }) => unknown) =>
    select({ currentWorkspaceId: "ws-1" }),
}));
vi.mock("@/data/auth-store", () => ({ useAuthStore: { getState: () => ({ user: { id: "viewer" } }) } }));

const wsId = "ws-1";
const todoId = "todo-1";
const listKey = todoKeys.list(wsId, { view: "my" });
const detailKey = todoKeys.detail(wsId, todoId);
const issueKey = todoKeys.byIssue(wsId, "issue-1");
const summaryKey = todoKeys.summary(wsId);
const otherWorkspaceKey = todoKeys.detail("ws-2", todoId);
const otherTodo = { ...EMPTY_TODO, id: "todo-2", workspace_id: wsId, title: "Before" };
const open: TodoItem = {
  ...EMPTY_TODO,
  id: todoId,
  workspace_id: wsId,
  assignee_user_id: "viewer",
  assignee_user_ids: ["viewer", "teammate"],
  assignees: [
    { user_id: "viewer", completed_at: null, completed_by_id: null, completed_by_type: null },
    { user_id: "teammate", completed_at: "2026-12-08T02:00:00Z", completed_by_id: "teammate", completed_by_type: "member" },
  ],
};
const done: TodoItem = {
  ...open,
  status: "done",
  completed_at: "2026-12-08T03:00:00Z",
  completed_by_id: "viewer",
  completed_by_type: "member",
  assignees: open.assignees.map((assignee) => ({ ...assignee, completed_at: assignee.completed_at ?? "2026-12-08T03:00:00Z" })),
};

function seed(todo: TodoItem) {
  const page = { ...EMPTY_TODO_LIST, todos: [todo, otherTodo], total: 30 };
  state.qc.setQueryData(listKey, { pageParams: [0], pages: [page] });
  state.qc.setQueryData(issueKey, { pageParams: [0], pages: [page] });
  state.qc.setQueryData(detailKey, todo);
  state.qc.setQueryData(summaryKey, page.counts);
  state.qc.setQueryData(otherWorkspaceKey, todo);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

beforeEach(() => {
  state.qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
});
afterEach(() => {
  state.qc.clear();
  vi.resetAllMocks();
});

describe("mobile todo mutations", () => {
  it.each([
    { hook: useCompleteTodo, method: "completeTodo", original: open, nextStatus: "done" },
    { hook: useReopenTodo, method: "reopenTodo", original: done, nextStatus: "open" },
  ] as const)("rolls back $method after the caller unmounts", async ({ hook, method, original, nextStatus }) => {
    seed(original);
    const response = deferred<TodoItem>();
    vi.mocked(api[method]).mockReturnValue(response.promise);
    const mutation = hook();
    const options = { assignee_user_id: "viewer" };
    const pending = mutation.mutateAsync({ id: todoId, options });
    const failure = expect(pending).rejects.toThrow("rejected");
    await vi.waitFor(() => expect(api[method]).toHaveBeenCalledWith(todoId, options));
    expect(state.qc.getQueryData(detailKey)).toMatchObject({ status: nextStatus });
    expect(state.qc.getQueryData(listKey)).toMatchObject({ pages: [{ total: 30, todos: [{ status: nextStatus }, otherTodo] }] });
    expect(state.qc.getQueryData(issueKey)).toMatchObject({ pages: [{ todos: [{ status: nextStatus }, otherTodo] }] });
    expect(state.qc.getQueryData(otherWorkspaceKey)).toEqual(original);

    state.unmount();
    const incoming = { ...original, title: "Changed on web", revision: 2 };
    patchTodoDetail(state.qc, wsId, incoming);
    state.qc.setQueryData<InfiniteData<ListTodosResponse>>(issueKey, (current) => current && ({
      ...current,
      pages: current.pages.map((page) => ({ ...page, todos: [page.todos[0], { ...otherTodo, title: "Changed independently" }] })),
    }));
    response.reject(new Error("rejected"));
    await failure;

    expect(state.qc.getQueryData(detailKey)).toEqual(incoming);
    expect(state.qc.getQueryData(listKey)).toMatchObject({ pages: [{ todos: [original, otherTodo] }] });
    expect(state.qc.getQueryData(issueKey)).toMatchObject({ pages: [{ todos: [original, { title: "Changed independently" }] }] });
    expect(state.qc.getQueryState(summaryKey)?.isInvalidated).toBe(true);
  });

  it("does not restore a record removed while optimistic completion is pending", async () => {
    seed(open);
    const detail = new QueryObserver(state.qc, { queryKey: detailKey, staleTime: Infinity, enabled: false });
    const unsubscribe = detail.subscribe(() => {});
    try {
      const response = deferred<TodoItem>();
      vi.mocked(api.completeTodo).mockReturnValue(response.promise);
      const pending = useCompleteTodo().mutateAsync({ id: todoId });
      const failure = expect(pending).rejects.toThrow("access lost");
      await vi.waitFor(() => expect(detail.getCurrentResult().data).toMatchObject({ status: "done" }));
      dropTodoDetail(state.qc, wsId, todoId);
      removeTodoFromLists(state.qc, wsId, todoId);
      response.reject(new Error("access lost"));
      await failure;
      expect(detail.getCurrentResult().data).toEqual(EMPTY_TODO);
      expect(state.qc.getQueryData(issueKey)).toMatchObject({ pages: [{ todos: [otherTodo] }] });
    } finally {
      state.unmount();
      unsubscribe();
    }
  });

  it("signs off only the viewer by default and accepts the server response after unmount", async () => {
    const unsigned = { ...open, assignees: open.assignees.map((row) => ({ ...row, completed_at: null })) };
    seed(unsigned);
    const response = deferred<TodoItem>();
    vi.mocked(api.completeTodo).mockReturnValue(response.promise);
    const mutation = useCompleteTodo();
    const pending = mutation.mutateAsync({ id: todoId });
    await vi.waitFor(() => expect(api.completeTodo).toHaveBeenCalledWith(todoId, undefined));
    expect(state.qc.getQueryData(detailKey)).toMatchObject({
      status: "open",
      assignees: [{ completed_at: expect.any(String) }, { completed_at: null }],
    });
    state.unmount();
    const canonical = { ...unsigned, revision: 2, assignees: [done.assignees[0], unsigned.assignees[1]] };
    response.resolve(canonical);
    await expect(pending).resolves.toEqual(canonical);
    expect(state.qc.getQueryData(detailKey)).toEqual(canonical);
    expect(state.qc.getQueryData(listKey)).toMatchObject({ pages: [{ todos: [canonical, otherTodo] }] });
  });

  it("refreshes the active list to show the next recurring todo without a WebSocket event", async () => {
    const recurring: TodoItem = { ...open, recurrence: "weekly", due_date: "2026-12-08", tags: ["review"] };
    const next = { ...recurring, id: "next-todo", code: "TD-13", due_date: "2026-12-15" };
    seed(recurring);
    vi.mocked(api.completeTodo).mockResolvedValue({ ...done, recurrence: recurring.recurrence });
    vi.mocked(api.listTodos).mockResolvedValue({ ...EMPTY_TODO_LIST, todos: [next, otherTodo], total: 30 });
    const observer = new InfiniteQueryObserver(state.qc, { ...todoListOptions(wsId, { view: "my" }), staleTime: Infinity });
    const unsubscribe = observer.subscribe(() => {});
    try {
      expect(observer.getCurrentResult().data?.pages[0].todos).toEqual([recurring, otherTodo]);
      const mutation = useCompleteTodo();
      state.unmount();
      await mutation.mutateAsync({ id: todoId });
      await vi.waitFor(() => expect(observer.getCurrentResult().data?.pages[0].todos).toEqual([next, otherTodo]));
      expect(api.listTodos).toHaveBeenCalledOnce();
    } finally {
      unsubscribe();
    }
  });

  it("creates and deletes only after the server succeeds, including after unmount", async () => {
    seed(open);
    const creation = deferred<TodoItem>();
    const deletion = deferred<void>();
    vi.mocked(api.createTodo).mockReturnValue(creation.promise);
    vi.mocked(api.deleteTodo).mockReturnValue(deletion.promise);
    const body = { title: "New todo" };
    const created = { ...open, id: "new", title: body.title };
    const createdKey = todoKeys.detail(wsId, created.id);
    const create = useCreateTodo();
    const creating = create.mutateAsync(body);
    await vi.waitFor(() => expect(api.createTodo).toHaveBeenCalledWith(body));
    expect(state.qc.getQueryData(createdKey)).toBeUndefined();
    state.unmount();
    creation.resolve(created);
    await expect(creating).resolves.toEqual(created);
    expect(state.qc.getQueryData(createdKey)).toEqual(created);
    expect(state.qc.getQueryData(listKey)).toMatchObject({ pages: [{ todos: [open, otherTodo] }] });

    const detail = new QueryObserver(state.qc, { queryKey: detailKey, staleTime: Infinity });
    const unsubscribe = detail.subscribe(() => {});
    try {
      const remove = useDeleteTodo();
      const deleting = remove.mutateAsync(todoId);
      await vi.waitFor(() => expect(api.deleteTodo).toHaveBeenCalledWith(todoId));
      expect(detail.getCurrentResult().data).toEqual(open);
      state.unmount();
      deletion.resolve();
      await deleting;
      expect(detail.getCurrentResult().data).toEqual(EMPTY_TODO);
      expect(state.qc.getQueryData(listKey)).toMatchObject({ pages: [{ total: 30, todos: [otherTodo] }] });
      expect(state.qc.getQueryData(otherWorkspaceKey)).toEqual(open);
    } finally {
      unsubscribe();
    }
  });

  it("updates canonical detail and refreshes issues on promotion", async () => {
    seed(open);
    const update = useUpdateTodo();
    const body = { title: "Updated" };
    const updated = { ...open, ...body };
    vi.mocked(api.updateTodo).mockResolvedValue(updated);
    await update.mutateAsync({ id: todoId, body });
    state.unmount();
    expect(api.updateTodo).toHaveBeenCalledWith(todoId, body);
    expect(state.qc.getQueryData(detailKey)).toEqual(updated);

    const issues = issueKeys.list(wsId);
    state.qc.setQueryData(issues, []);
    const promote = usePromoteTodo();
    const promoted = { todo: done, issue: { id: "issue-1", identifier: "MUL-1", title: "Issue" } };
    vi.mocked(api.promoteTodo).mockResolvedValue(promoted);
    await expect(promote.mutateAsync({ id: todoId, body: { mark_done: true } })).resolves.toEqual(promoted);
    state.unmount();
    expect(api.promoteTodo).toHaveBeenCalledWith(todoId, { mark_done: true });
    expect(state.qc.getQueryState(issues)?.isInvalidated).toBe(true);
  });
});
