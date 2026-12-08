import { useQueryClient } from "@tanstack/react-query";
import type { TodoItem } from "@multica/core/types";
import { EMPTY_TODO, TodoItemSchema } from "@multica/core/api/todo-schemas";
import { parseWithFallback } from "@/lib/parse-response";
import { useWSSubscriptions } from "@/lib/use-ws-subscriptions";
import {
  dropTodoDetail,
  patchTodoDetail,
  refreshTodos,
  removeTodoFromLists,
} from "./todo-ws-updaters";

export function useTodosRealtime() {
  const qc = useQueryClient();

  useWSSubscriptions((ws, wsId) => {
    const update = (payload: { todo: TodoItem }) => {
      const todo = parseWithFallback(payload?.todo, TodoItemSchema, EMPTY_TODO, {
        endpoint: "WS todo",
      });
      patchTodoDetail(qc, wsId, todo);
      void refreshTodos(qc, wsId, { includeDetails: !todo.id || todo.workspace_id !== wsId });
    };
    return [
      ws.on("todo:created", (payload) => { void update(payload); }),
      ws.on("todo:updated", (payload) => { void update(payload); }),
      ws.on("todo:deleted", (payload) => {
        const todoId = payload?.todo_id;
        if (typeof todoId !== "string" || !todoId) {
          void refreshTodos(qc, wsId);
          return;
        }
        dropTodoDetail(qc, wsId, todoId);
        removeTodoFromLists(qc, wsId, todoId);
        void refreshTodos(qc, wsId, { includeDetails: false });
      }),
      ws.onReconnect(() => { void refreshTodos(qc, wsId); }),
    ];
  }, [qc]);
}
