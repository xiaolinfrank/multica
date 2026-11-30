import { useMutation, useQueryClient, type InfiniteData, type QueryKey } from "@tanstack/react-query";
import { api } from "../api";
import { issueKeys } from "../issues/queries";
import { useCurrentWorkspace } from "../paths/hooks";
import type {
  CreateTodoRequest,
  ListTodosResponse,
  PromoteTodoRequest,
  ReorderTodosRequest,
  TodoItem,
  UpdateTodoRequest,
} from "../types";
import { todoIssuePrefix, todoKeys } from "./queries";

interface CacheSnapshot {
  key: QueryKey;
  data: unknown;
}

/** Every cache entry whose rows a todo mutation may have to patch. */
function collectTodoCaches(qc: ReturnType<typeof useQueryClient>, wsId: string): CacheSnapshot[] {
  const queries = [
    ...qc.getQueryCache().findAll({ queryKey: todoKeys.lists(wsId) }),
    ...qc.getQueryCache().findAll({ queryKey: todoIssuePrefix(wsId) }),
  ];
  return queries.map((query) => ({ key: query.queryKey, data: query.state.data }));
}

function patchResponse(data: ListTodosResponse, updated: TodoItem): ListTodosResponse {
  return {
    ...data,
    todos: data.todos.map((todo) => (todo.id === updated.id ? updated : todo)),
  };
}

/**
 * Write one canonical row into every list and per-issue cache. Filters that no
 * longer match a row are left to the settle invalidation: dropping the row
 * optimistically would make a mis-predicted status filter hide the todo until
 * the refetch, while a stale row that is about to disappear is visible only
 * for one round-trip.
 */
function applyTodoPatch(qc: ReturnType<typeof useQueryClient>, wsId: string, updated: TodoItem) {
  if (!updated.id) return;
  qc.setQueriesData<InfiniteData<ListTodosResponse>>(
    { queryKey: todoKeys.lists(wsId) },
    (old) => old
      ? { ...old, pages: old.pages.map((page) => patchResponse(page, updated)) }
      : old,
  );
  qc.setQueriesData<ListTodosResponse>(
    { queryKey: todoIssuePrefix(wsId) },
    (old) => (old ? patchResponse(old, updated) : old),
  );
}

function removeTodoFromCaches(qc: ReturnType<typeof useQueryClient>, wsId: string, todoId: string) {
  qc.setQueriesData<InfiniteData<ListTodosResponse>>(
    { queryKey: todoKeys.lists(wsId) },
    (old) => old
      ? {
        ...old,
        pages: old.pages.map((page) => ({
          ...page,
          todos: page.todos.filter((todo) => todo.id !== todoId),
          total: Math.max(0, page.total - 1),
        })),
      }
      : old,
  );
  qc.setQueriesData<ListTodosResponse>(
    { queryKey: todoIssuePrefix(wsId) },
    (old) => old
      ? { ...old, todos: old.todos.filter((todo) => todo.id !== todoId), total: Math.max(0, old.total - 1) }
      : old,
  );
}

export function useCreateTodo() {
  const qc = useQueryClient();
  const wsId = useCurrentWorkspace()?.id ?? "";
  return useMutation({
    mutationFn: (data: CreateTodoRequest) => api.createTodo(data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: todoKeys.all(wsId) });
    },
  });
}

export function useUpdateTodo() {
  const qc = useQueryClient();
  const wsId = useCurrentWorkspace()?.id ?? "";
  return useMutation({
    mutationFn: ({ id, ...data }: { id: string } & UpdateTodoRequest) => api.updateTodo(id, data),
    onSuccess: (todo) => {
      applyTodoPatch(qc, wsId, todo);
      qc.invalidateQueries({ queryKey: todoKeys.all(wsId) });
    },
  });
}

/**
 * Complete/reopen. The checkbox is the one interaction that must feel instant,
 * so the new status lands in every cached list and rolls back as one snapshot
 * if the server refuses (for example an agent token, which the backend answers
 * with 403).
 */
function useTodoStatusMutation(options: {
  mutationFn: (id: string) => Promise<TodoItem>;
  optimisticStatus: TodoItem["status"];
}) {
  const qc = useQueryClient();
  const wsId = useCurrentWorkspace()?.id ?? "";
  return useMutation({
    mutationFn: (todo: TodoItem) => options.mutationFn(todo.id),
    onMutate: async (todo) => {
      await Promise.all([
        qc.cancelQueries({ queryKey: todoKeys.lists(wsId) }),
        qc.cancelQueries({ queryKey: todoIssuePrefix(wsId) }),
      ]);
      const snapshots = collectTodoCaches(qc, wsId);
      const now = new Date().toISOString();
      applyTodoPatch(qc, wsId, options.optimisticStatus === "open"
        ? { ...todo, status: "open", completed_at: null, completed_by_type: null, completed_by_id: null }
        : { ...todo, status: options.optimisticStatus, completed_at: now, completed_by_type: "member", completed_by_id: "" });
      return { snapshots };
    },
    onError: (_error, _todo, context) => {
      context?.snapshots.forEach(({ key, data }) => qc.setQueryData(key, data));
    },
    onSuccess: (todo) => {
      applyTodoPatch(qc, wsId, todo);
    },
    onSettled: () => {
      qc.invalidateQueries({ queryKey: todoKeys.all(wsId) });
    },
  });
}

export function useCompleteTodo() {
  return useTodoStatusMutation({ mutationFn: (id) => api.completeTodo(id), optimisticStatus: "done" });
}

export function useReopenTodo() {
  return useTodoStatusMutation({ mutationFn: (id) => api.reopenTodo(id), optimisticStatus: "open" });
}

export function useReorderTodos() {
  const qc = useQueryClient();
  const wsId = useCurrentWorkspace()?.id ?? "";
  return useMutation({
    mutationFn: (items: ReorderTodosRequest["items"]) => api.reorderTodos(items),
    onSettled: () => {
      qc.invalidateQueries({ queryKey: todoKeys.all(wsId) });
    },
  });
}

/**
 * Promote a todo into a real issue. Nothing is optimistic: the caller navigates
 * with the issue the server returns, so the row and the destination must both
 * be the server's answer.
 */
export function usePromoteTodo() {
  const qc = useQueryClient();
  const wsId = useCurrentWorkspace()?.id ?? "";
  return useMutation({
    mutationFn: ({ id, data }: { id: string; data?: PromoteTodoRequest }) => api.promoteTodo(id, data ?? {}),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: todoKeys.all(wsId) });
      qc.invalidateQueries({ queryKey: issueKeys.list(wsId) });
      qc.invalidateQueries({ queryKey: issueKeys.flatAll(wsId) });
    },
  });
}

export function useDeleteTodo() {
  const qc = useQueryClient();
  const wsId = useCurrentWorkspace()?.id ?? "";
  return useMutation({
    mutationFn: (todo: TodoItem) => api.deleteTodo(todo.id),
    onSuccess: (_result, todo) => {
      removeTodoFromCaches(qc, wsId, todo.id);
      qc.invalidateQueries({ queryKey: todoKeys.all(wsId) });
    },
  });
}
