import { useMutation, useQueryClient, type InfiniteData, type QueryKey } from "@tanstack/react-query";
import { api } from "../api";
import { useAuthStore } from "../auth";
import { issueKeys } from "../issues/queries";
import { useCurrentWorkspace } from "../paths/hooks";
import type {
  CreateTodoRequest,
  ListTodosResponse,
  PromoteTodoRequest,
  ReorderTodosRequest,
  TodoAssignee,
  TodoCompletionOptions,
  TodoItem,
  UpdateTodoRequest,
} from "../types";
import { todoIssuePrefix, todoKeys } from "./queries";

export type TodoStatusMutationInput =
  | TodoItem
  | {
      todo: TodoItem;
      assigneeUserId?: string;
      all?: boolean;
    };

function normalizeStatusInput(input: TodoStatusMutationInput): {
  todo: TodoItem;
  assigneeUserId?: string;
  all?: boolean;
} {
  if ("todo" in input) return input;
  return { todo: input };
}

function buildCompletionOptions(input: {
  assigneeUserId?: string;
  all?: boolean;
}): TodoCompletionOptions | undefined {
  if (input.all) return { all: true };
  if (input.assigneeUserId) return { assignee_user_id: input.assigneeUserId };
  return undefined;
}

function resolveAssigneesForOptimisticPatch(todo: TodoItem): TodoAssignee[] {
  if (todo.assignees && todo.assignees.length > 0) {
    return todo.assignees;
  }
  if (todo.assignee_user_id) {
    const isDone = todo.status === "done";
    return [
      {
        user_id: todo.assignee_user_id,
        completed_at: isDone ? (todo.completed_at ?? todo.updated_at ?? "") : null,
        completed_by_type: isDone ? todo.completed_by_type : null,
        completed_by_id: isDone ? todo.completed_by_id : null,
      },
    ];
  }
  return [];
}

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
      if (todo.id) {
        // Match the cached row by ID so a detail opened by its short code gets the new revision too.
        qc.setQueriesData<TodoItem>({ queryKey: todoKeys.details(wsId) }, (cached) =>
          cached?.id === todo.id && cached.revision <= todo.revision ? todo : cached,
        );
      }
      qc.invalidateQueries({ queryKey: todoKeys.all(wsId) });
    },
  });
}

/**
 * Complete/reopen. The checkbox is the one interaction that must feel instant,
 * so the new per-assignee completion and derived status land in every cached
 * list and roll back as one snapshot if the server refuses (for example an
 * agent token, which the backend answers with 403).
 */
function useTodoStatusMutation(options: {
  mutationFn: (id: string, completionOptions?: TodoCompletionOptions) => Promise<TodoItem>;
  optimisticStatus: TodoItem["status"];
}) {
  const qc = useQueryClient();
  const wsId = useCurrentWorkspace()?.id ?? "";
  return useMutation({
    mutationFn: (input: TodoStatusMutationInput) => {
      const { todo, assigneeUserId, all } = normalizeStatusInput(input);
      const completionOptions = buildCompletionOptions({ assigneeUserId, all });
      return completionOptions
        ? options.mutationFn(todo.id, completionOptions)
        : options.mutationFn(todo.id);
    },
    onMutate: async (input) => {
      const { todo, assigneeUserId, all } = normalizeStatusInput(input);
      await Promise.all([
        qc.cancelQueries({ queryKey: todoKeys.lists(wsId) }),
        qc.cancelQueries({ queryKey: todoIssuePrefix(wsId) }),
      ]);
      const snapshots = collectTodoCaches(qc, wsId);
      const now = new Date().toISOString();
      const currentUserId = useAuthStore.getState().user?.id ?? null;
      const baseAssignees = resolveAssigneesForOptimisticPatch(todo);
      const viewerIsAssignee =
        !!currentUserId && baseAssignees.some((assignee) => assignee.user_id === currentUserId);
      const targetAll = Boolean(all) || (!assigneeUserId && !viewerIsAssignee);
      const targetUserId = targetAll ? null : (assigneeUserId ?? currentUserId);
      const completing = options.optimisticStatus !== "open";

      const nextAssignees = baseAssignees.map((assignee) => {
        const matches = targetAll || assignee.user_id === targetUserId;
        if (!matches) return assignee;
        if (completing) {
          return {
            ...assignee,
            completed_at: assignee.completed_at ?? now,
            completed_by_type: "member" as const,
            completed_by_id: currentUserId ?? "",
          };
        }
        return {
          ...assignee,
          completed_at: null,
          completed_by_type: null,
          completed_by_id: null,
        };
      });

      const allDone =
        nextAssignees.length > 0
          ? nextAssignees.every((assignee) => assignee.completed_at !== null)
          : completing;
      const nextStatus: TodoItem["status"] = allDone ? "done" : "open";

      applyTodoPatch(qc, wsId, {
        ...todo,
        assignee_user_ids: nextAssignees.map((assignee) => assignee.user_id),
        assignees: nextAssignees,
        status: nextStatus,
        completed_at: nextStatus === "done" ? (todo.completed_at ?? now) : null,
        completed_by_type: nextStatus === "done" ? (todo.completed_by_type ?? "member") : null,
        completed_by_id: nextStatus === "done" ? (todo.completed_by_id ?? currentUserId ?? "") : null,
      });
      return { snapshots };
    },
    onError: (_error, _input, context) => {
      context?.snapshots.forEach(({ key, data }) => qc.setQueryData(key, data));
    },
    onSuccess: (todo) => {
      applyTodoPatch(qc, wsId, todo);
    },
    onSettled: () => {
      // Await the server-filtered lists and counts, including any recurring
      // successor created by the completion, even if realtime is delayed.
      return qc.invalidateQueries({ queryKey: todoKeys.all(wsId) });
    },
  });
}

export function useCompleteTodo() {
  return useTodoStatusMutation({
    mutationFn: (id, completionOptions) =>
      completionOptions ? api.completeTodo(id, completionOptions) : api.completeTodo(id),
    optimisticStatus: "done",
  });
}

export function useReopenTodo() {
  return useTodoStatusMutation({
    mutationFn: (id, completionOptions) =>
      completionOptions ? api.reopenTodo(id, completionOptions) : api.reopenTodo(id),
    optimisticStatus: "open",
  });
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
