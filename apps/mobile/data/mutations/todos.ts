import { useMutation, useQueryClient, type InfiniteData, type QueryClient, type QueryKey } from "@tanstack/react-query";
import type {
  CreateTodoRequest,
  ListTodosResponse,
  PromoteTodoRequest,
  TodoCompletionOptions,
  TodoItem,
  UpdateTodoRequest,
} from "@multica/core/types";
import { api } from "@/data/api";
import { useAuthStore } from "@/data/auth-store";
import { issueKeys } from "@/data/queries/issue-keys";
import { todoKeys } from "@/data/queries/todos";
import { dropTodoDetail, patchTodoDetail, refreshTodos, removeTodoFromLists } from "@/data/realtime/todo-ws-updaters";
import { useWorkspaceStore } from "@/data/workspace-store";

type CompletionInput = { id: string; options?: TodoCompletionOptions };
type TodoCache = TodoItem | InfiniteData<ListTodosResponse>;

function useTodoMutationScope(action: string) {
  const qc = useQueryClient();
  const wsId = useWorkspaceStore((state) => state.currentWorkspaceId);
  return { qc, wsId, mutationKey: [...todoKeys.all(wsId), "mutation", action] as const };
}

export function useCreateTodo() {
  const { qc, wsId, mutationKey } = useTodoMutationScope("create");
  return useMutation({
    mutationKey,
    mutationFn: (body: CreateTodoRequest) => api.createTodo(body),
    onSuccess: (todo) => {
      patchTodoDetail(qc, wsId, todo);
      void refreshTodos(qc, wsId, { includeDetails: false });
    },
  });
}

export function useUpdateTodo() {
  const { qc, wsId, mutationKey } = useTodoMutationScope("update");
  return useMutation({
    mutationKey,
    mutationFn: ({ id, body }: { id: string; body: UpdateTodoRequest }) => api.updateTodo(id, body),
    onSuccess: (todo) => {
      patchTodoDetail(qc, wsId, todo);
      void refreshTodos(qc, wsId);
    },
  });
}

export function usePromoteTodo() {
  const { qc, wsId, mutationKey } = useTodoMutationScope("promote");
  return useMutation({
    mutationKey,
    mutationFn: ({ id, body }: { id: string; body?: PromoteTodoRequest }) => api.promoteTodo(id, body),
    onSuccess: ({ todo }) => {
      patchTodoDetail(qc, wsId, todo);
      void refreshTodos(qc, wsId);
      void qc.invalidateQueries({ queryKey: issueKeys.all(wsId) });
    },
  });
}

export function useDeleteTodo() {
  const { qc, wsId, mutationKey } = useTodoMutationScope("delete");
  return useMutation({
    mutationKey,
    mutationFn: (id: string) => api.deleteTodo(id),
    onSuccess: (_data, id) => {
      dropTodoDetail(qc, wsId, id);
      removeTodoFromLists(qc, wsId, id);
      void refreshTodos(qc, wsId, { includeDetails: false });
    },
  });
}

function optimisticCompletion(todo: TodoItem, viewerId: string, completing: boolean, options?: TodoCompletionOptions): TodoItem {
  const explicitTarget = options?.assignee_user_id?.trim();
  if (explicitTarget && options?.all) return todo;
  const viewerIsAssignee = todo.assignees.some((assignee) => assignee.user_id === viewerId);
  const target = explicitTarget === "me" ? viewerId : explicitTarget;
  const applyAll = options?.all || (!target && !viewerIsAssignee);
  const now = new Date().toISOString();
  let changed = false;
  const assignees = todo.assignees.map((assignee) => {
    if (!applyAll && assignee.user_id !== (target ?? viewerId)) return assignee;
    if ((assignee.completed_at !== null) === completing) return assignee;
    changed = true;
    return {
      ...assignee,
      completed_at: completing ? now : null,
      completed_by_id: completing ? viewerId : null,
      completed_by_type: completing ? "member" as const : null,
    };
  });
  if (!changed) return todo;
  const allDone = assignees.every((assignee) => assignee.completed_at !== null);
  if (completing && allDone && todo.status !== "done") {
    return { ...todo, assignees, status: "done", completed_at: now, completed_by_id: viewerId, completed_by_type: "member" };
  }
  if (!completing && !allDone && todo.status !== "open") {
    return { ...todo, assignees, status: "open", completed_at: null, completed_by_id: null, completed_by_type: null };
  }
  return { ...todo, assignees };
}

function mapTodoCache(data: TodoCache, map: (todo: TodoItem) => TodoItem): TodoCache {
  const mapPage = (page: ListTodosResponse) => ({ ...page, todos: page.todos.map(map) });
  if ("pages" in data) return { ...data, pages: data.pages.map(mapPage) };
  return map(data);
}

function todoCacheKeys(qc: QueryClient, wsId: string | null, id: string): QueryKey[] {
  return [
    todoKeys.detail(wsId, id),
    ...qc.getQueriesData({ queryKey: todoKeys.lists(wsId) }).map(([key]) => key),
  ];
}

function patchCompletionCaches(
  qc: QueryClient,
  wsId: string | null,
  id: string,
  patch: (todo: TodoItem) => TodoItem,
) {
  const rollbacks: (() => void)[] = [];
  for (const key of todoCacheKeys(qc, wsId, id)) {
    const cached = qc.getQueryData<TodoCache>(key);
    if (!cached) continue;
    const previous: TodoItem[] = [];
    let changed = false;
    const updated = mapTodoCache(cached, (todo) => {
      if (todo.id !== id) return todo;
      previous.push(todo);
      const patched = patch(todo);
      changed ||= patched !== todo;
      return patched;
    });
    if (!changed) continue;
    const applied = qc.setQueryData<TodoCache>(key, updated);
    if (!applied) continue;
    // Keep the identities stored after structural sharing so a rollback only
    // reverts this row, even if a refetch or another write touched the cache.
    const snapshots = new Map<TodoItem, TodoItem>();
    let index = 0;
    mapTodoCache(applied, (todo) => {
      if (todo.id === id) {
        const original = previous[index++];
        if (original && original !== todo) snapshots.set(todo, original);
      }
      return todo;
    });
    rollbacks.push(() => {
      qc.setQueryData<TodoCache>(key, (current) => current &&
        mapTodoCache(current, (todo) => snapshots.get(todo) ?? todo),
      );
    });
  }
  return rollbacks;
}

function useTodoCompletion(completing: boolean) {
  const { qc, wsId, mutationKey } = useTodoMutationScope(completing ? "complete" : "reopen");
  return useMutation({
    mutationKey,
    mutationFn: ({ id, options }: CompletionInput) =>
      completing ? api.completeTodo(id, options) : api.reopenTodo(id, options),
    onMutate: ({ id, options }) => {
      const viewerId = useAuthStore.getState().user?.id;
      if (!viewerId || !wsId) return;
      void qc.cancelQueries({ queryKey: todoKeys.all(wsId) });
      return patchCompletionCaches(qc, wsId, id, (todo) =>
        optimisticCompletion(todo, viewerId, completing, options),
      );
    },
    onError: (_error, _input, rollbacks) => {
      rollbacks?.forEach((rollback) => rollback());
    },
    onSuccess: (todo) => {
      if (!todo.id || todo.workspace_id !== wsId) return;
      patchCompletionCaches(qc, wsId, todo.id, () => todo);
      patchTodoDetail(qc, wsId, todo);
    },
    onSettled: () => { void refreshTodos(qc, wsId); },
  });
}

export function useCompleteTodo() {
  return useTodoCompletion(true);
}

export function useReopenTodo() {
  return useTodoCompletion(false);
}
