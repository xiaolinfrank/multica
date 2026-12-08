import type { InfiniteData, QueryClient, QueryFilters } from "@tanstack/react-query";
import type { ListTodosResponse, TodoItem } from "@multica/core/types";
import { EMPTY_TODO } from "@multica/core/api/todo-schemas";
import { todoKeys } from "@/data/queries/todos";

export async function refreshTodos(
  qc: QueryClient,
  wsId: string | null,
  { includeDetails = true }: { includeDetails?: boolean } = {},
) {
  const filters: QueryFilters = { queryKey: todoKeys.all(wsId) };
  if (!includeDetails) {
    const detailSegment = todoKeys.details(wsId)[2];
    filters.predicate = ({ queryKey }) => queryKey[2] !== detailSegment;
  }
  // Invalidate alone can reuse an in-flight first read that predates the event.
  await qc.cancelQueries(filters);
  await qc.invalidateQueries(filters);
}

export function patchTodoDetail(qc: QueryClient, wsId: string | null, todo: TodoItem) {
  if (!todo.id || todo.workspace_id !== wsId) return;
  const queryKey = todoKeys.detail(wsId, todo.id);
  // Query cancellation starts synchronously. Keep the write in the same turn
  // so a following removal event cannot be overtaken by this patch.
  void qc.cancelQueries({ queryKey, exact: true });
  qc.setQueryData(queryKey, todo);
}

export function dropTodoDetail(qc: QueryClient, wsId: string | null, todoId: string) {
  const queryKey = todoKeys.detail(wsId, todoId);
  const filter = { queryKey, exact: true };
  const query = qc.getQueryCache().find(filter);
  if (query?.getObserversCount()) {
    // Removing an observed query does not notify the observer. Publish the
    // existing unavailable sentinel so mounted screens stop showing the row.
    void qc.cancelQueries(filter);
    qc.setQueryData(queryKey, EMPTY_TODO);
  } else {
    qc.removeQueries(filter);
  }
}

export function removeTodoFromLists(qc: QueryClient, wsId: string | null, todoId: string) {
  const lists = { queryKey: todoKeys.lists(wsId) };
  void qc.cancelQueries(lists);
  // A workspace-to-private transition also emits a removal. Drop the row
  // immediately and let the server recalculate filter membership and totals.
  const withoutTodo = (page: ListTodosResponse): ListTodosResponse => ({
    ...page,
    todos: page.todos.filter((todo) => todo.id !== todoId),
  });
  qc.setQueriesData<InfiniteData<ListTodosResponse>>(lists, (data) =>
    data && { ...data, pages: data.pages.map(withoutTodo) },
  );
}
