import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import type { ListTodosParams, ListTodosResponse } from "@multica/core/types";
import { api } from "@/data/api";

const PAGE_SIZE = 50;

function nextOffset(page: ListTodosResponse, _pages: ListTodosResponse[], offset: number) {
  return page.has_more && page.todos.length > 0 ? offset + page.todos.length : undefined;
}

export const todoKeys = {
  all: (wsId: string | null) => ["todos", wsId] as const,
  lists: (wsId: string | null) => [...todoKeys.all(wsId), "list"] as const,
  list: (wsId: string | null, params: ListTodosParams) =>
    [...todoKeys.lists(wsId), params] as const,
  summary: (wsId: string | null) => [...todoKeys.all(wsId), "summary"] as const,
  details: (wsId: string | null) => [...todoKeys.all(wsId), "detail"] as const,
  detail: (wsId: string | null, id: string) => [...todoKeys.details(wsId), id] as const,
  byIssue: (wsId: string | null, issueId: string) =>
    [...todoKeys.lists(wsId), "issue", issueId] as const,
};

export function todoListOptions(wsId: string | null, params: ListTodosParams = {}) {
  return infiniteQueryOptions({
    queryKey: todoKeys.list(wsId, params),
    initialPageParam: params.offset ?? 0,
    queryFn: ({ signal, pageParam }) =>
      api.listTodos({ ...params, limit: PAGE_SIZE, offset: pageParam }, { signal }),
    getNextPageParam: nextOffset,
    enabled: !!wsId,
  });
}

export function todoSummaryOptions(wsId: string | null) {
  return queryOptions({
    queryKey: todoKeys.summary(wsId),
    queryFn: ({ signal }) => api.getTodoSummary({ signal }),
    enabled: !!wsId,
  });
}

export function todoDetailOptions(wsId: string | null, id: string) {
  return queryOptions({
    queryKey: todoKeys.detail(wsId, id),
    queryFn: ({ signal }) => api.getTodo(id, { signal }),
    enabled: !!wsId && !!id,
  });
}

export function issueTodosOptions(wsId: string | null, issueId: string) {
  return infiniteQueryOptions({
    queryKey: todoKeys.byIssue(wsId, issueId),
    initialPageParam: 0,
    queryFn: ({ signal, pageParam }) => api.listTodos({
      linked_issue_id: issueId,
      status: "all",
      limit: PAGE_SIZE,
      offset: pageParam,
    }, { signal }),
    getNextPageParam: nextOffset,
    enabled: !!wsId && !!issueId,
  });
}
