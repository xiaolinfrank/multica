import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import { api } from "../api";
import { useAuthStore } from "../auth";

export type ManagedUsageDays = 1 | 7 | 30;

export function managedUsageRange(days: ManagedUsageDays, now = new Date()) {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const dayMs = 86_400_000;
  const date = (offset: number) => new Date(today + offset * dayMs).toISOString().slice(0, 10);
  return { from: date(1 - days), to: date(1) };
}

type ManagedUsageRange = ReturnType<typeof managedUsageRange>;
const STALE_TIME = 60_000;

export const managedUsageKeys = {
  range: (accountId: string, { from, to }: ManagedUsageRange) =>
    ["managed-usage", accountId, from, to] as const,
};

function requireAccount(accountId: string) {
  const { status, user } = useAuthStore.getState();
  if (status !== "authenticated" || user?.id !== accountId) {
    throw new Error("The account changed while loading managed usage");
  }
}

export function managedUsageSummaryOptions(
  accountId: string,
  range: ManagedUsageRange,
  enabled: boolean,
) {
  return queryOptions({
    queryKey: [...managedUsageKeys.range(accountId, range), "summary"],
    enabled: enabled && accountId.length > 0,
    staleTime: STALE_TIME,
    queryFn: async ({ signal }) => {
      requireAccount(accountId);
      const rows = await api.getManagedUsageSummary(range, signal);
      requireAccount(accountId);
      return rows;
    },
  });
}

export function managedUsageOperationsOptions(
  accountId: string,
  range: ManagedUsageRange,
  enabled: boolean,
) {
  return infiniteQueryOptions({
    queryKey: [...managedUsageKeys.range(accountId, range), "operations"],
    enabled: enabled && accountId.length > 0,
    staleTime: STALE_TIME,
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam, signal }) => {
      requireAccount(accountId);
      const page = await api.getManagedUsageOperations(range, pageParam, signal);
      requireAccount(accountId);
      if (page.items.some((item) => item.userId.toLowerCase() !== accountId.toLowerCase())) {
        throw new Error("Managed usage returned requests for a different account");
      }
      return page;
    },
    getNextPageParam: (page, _pages, _cursor, previousCursors) =>
      previousCursors.includes(page.nextCursor) ? null : page.nextCursor,
  });
}
