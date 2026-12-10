import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import { api } from "../api";
import type { ListTodosParams, ListTodosResponse } from "../types";

/**
 * Team todo query surface.
 *
 * The page list is offset-paginated and infinite: the server bounds every read
 * (default 50, ceiling 200), and "load more" appends a page instead of raising
 * a limit the server would refuse.
 */
export const todoKeys = {
  all: (wsId: string) => ["todos", wsId] as const,
  lists: (wsId: string) => [...todoKeys.all(wsId), "list"] as const,
  list: (wsId: string, params: ListTodosParams) => [...todoKeys.lists(wsId), normalizeTodoParams(params)] as const,
  summary: (wsId: string) => [...todoKeys.all(wsId), "summary"] as const,
  details: (wsId: string) => [...todoKeys.all(wsId), "detail"] as const,
  detail: (wsId: string, id: string) => [...todoKeys.details(wsId), id] as const,
  byIssue: (wsId: string, issueId: string) => [...todoKeys.all(wsId), "issue", issueId] as const,
};

/** The issue linkage prefix, shared by cache patch/rollback helpers. */
export const todoIssuePrefix = (wsId: string) => [...todoKeys.all(wsId), "issue"] as const;

/**
 * Drop empty values and sort keys so an unset tag shares the unfiltered
 * cache entry. Non-empty tags distinguish the filtered lists.
 */
export function normalizeTodoParams(params: ListTodosParams): Record<string, string | number> {
  const normalized: Record<string, string | number> = {};
  for (const key of Object.keys(params).sort()) {
    const value = params[key as keyof ListTodosParams];
    if (value === undefined || value === null || value === "") continue;
    normalized[key] = value as string | number;
  }
  return normalized;
}

export function todoListOptions(wsId: string, params: ListTodosParams) {
  return infiniteQueryOptions({
    queryKey: todoKeys.list(wsId, params),
    initialPageParam: 0,
    queryFn: ({ pageParam }) => api.listTodos({ ...params, offset: pageParam }),
    getNextPageParam: (last: ListTodosResponse, pages: ListTodosResponse[]) =>
      last.has_more ? pages.reduce((count, page) => count + page.todos.length, 0) : undefined,
    enabled: !!wsId,
  });
}

export function todoSummaryOptions(wsId: string) {
  return queryOptions({
    queryKey: todoKeys.summary(wsId),
    queryFn: () => api.getTodoSummary(),
    enabled: !!wsId,
  });
}

export function todoDetailOptions(wsId: string, id: string) {
  return queryOptions({
    queryKey: todoKeys.detail(wsId, id),
    queryFn: () => api.getTodo(id),
    enabled: !!wsId && !!id,
  });
}

/**
 * Todos linked to one issue, read once per issue so every comment card on the
 * timeline filters the same single response (no per-comment fetch).
 */
export function issueTodosOptions(wsId: string, issueId: string) {
  return queryOptions({
    queryKey: todoKeys.byIssue(wsId, issueId),
    queryFn: () => api.listTodos({ linked_issue_id: issueId, status: "all", limit: 200 }),
    select: (data: ListTodosResponse) => data.todos,
    enabled: !!wsId && !!issueId,
  });
}
