"use client";

import { useEffect, useState } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { AnimatePresence, motion } from "motion/react";
import { useReducedMotion } from "@multica/core/appearance";
import {
  managedUsageOperationsOptions,
  managedUsageRange,
  managedUsageSummaryOptions,
  type ManagedUsageDays,
  type ManagedUsageOperation,
  type ManagedUsageSummaryRow,
} from "@multica/core/dashboard";
import { workspaceListOptions } from "@multica/core/workspace/queries";
import { Button } from "@multica/ui/components/ui/button";
import { NumberFlow } from "@multica/ui/components/ui/number-flow";
import { Skeleton } from "@multica/ui/components/ui/skeleton";
import { UI_EASE_OUT, UI_MOTION_DURATION } from "@multica/ui/lib/motion";
import { useT } from "../../i18n";
import { KpiCard } from "../../runtimes/components/shared";

export function useManagedUsage(accountId: string, days: ManagedUsageDays, active: boolean) {
  const [, setUtcDay] = useState("");
  const range = managedUsageRange(days);
  const { to } = range;
  useEffect(() => {
    if (!active) return;
    const timer = window.setTimeout(
      () => setUtcDay(managedUsageRange(1).to),
      Math.max(0, Date.parse(to) - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [active, to]);

  const summary = useQuery(managedUsageSummaryOptions(accountId, range, active));
  const operations = useInfiniteQuery(managedUsageOperationsOptions(accountId, range, active));
  return { range, summary, operations };
}

type CountField = {
  [K in keyof ManagedUsageSummaryRow]: ManagedUsageSummaryRow[K] extends number | null ? K : never;
}[keyof ManagedUsageSummaryRow];

function sumKnown(rows: ManagedUsageSummaryRow[], field: CountField) {
  let total = 0;
  for (const row of rows) {
    const value = row[field];
    if (value === null) return null;
    total += value;
  }
  return Number.isSafeInteger(total) ? total : null;
}

function UsageSummary({ rows }: { rows: ManagedUsageSummaryRow[] }) {
  const { t, i18n } = useT("usage");
  const locales = i18n.resolvedLanguage ?? i18n.language;
  const numbers = new Intl.NumberFormat(locales);
  const unknown = t(($) => $.managed.labels.unknown);
  const number = (value: number | null) => value === null ? unknown : numbers.format(value);
  const counter = (value: number | null) => value === null ? (
    <span className="text-body font-medium text-muted-foreground">{unknown}</span>
  ) : (
    <NumberFlow value={value} locales={locales} aria-label={number(value)} />
  );
  const tokenRows = rows.filter((row) => row.serviceType === "llm" || row.serviceType === "embedding");
  // Embeddings have no generated output. Never let their absent output hide
  // the known output of unrelated language model calls.
  const outputRows = tokenRows.filter((row) => row.serviceType === "llm");
  const searchRows = rows.filter((row) => row.serviceType === "search");
  const imageRows = rows.filter((row) => row.serviceType === "image");
  const hasUnknownService = rows.some((row) => row.serviceType === "unknown");
  const usage = (group: ManagedUsageSummaryRow[], field: CountField) =>
    hasUnknownService ? null : sumKnown(group, field);

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-1 rounded-lg border bg-card @sm:grid-cols-2 @4xl:grid-cols-4">
        <KpiCard
          label={t(($) => $.managed.labels.total_tokens)}
          value={counter(usage(tokenRows, "totalTokens"))}
          hint={t(($) => $.kpi.tokens_hint, {
            input: number(usage(tokenRows, "inputTokens")),
            output: number(usage(outputRows, "outputTokens")),
          })}
        />
        <KpiCard
          label={t(($) => $.managed.labels.successful_search_calls)}
          value={counter(usage(searchRows, "searchCalls"))}
        />
        <KpiCard
          label={t(($) => $.managed.labels.image_calls)}
          value={counter(usage(imageRows, "imageCalls"))}
        />
        <KpiCard
          label={t(($) => $.managed.labels.returned_images)}
          value={counter(usage(imageRows, "returnedImages"))}
        />
      </div>
      <dl className="flex flex-wrap gap-x-5 gap-y-1 text-caption tabular-nums">
        {([
          ["failed", "failedCount"],
          ["interrupted", "interruptedCount"],
          ["pending", "pendingCount"],
        ] as const).map(([status, field]) => (
          <div key={field} className="flex items-baseline gap-1.5">
            <dt className="text-muted-foreground">{t(($) => $.managed.status[status])}</dt>
            <dd>{number(sumKnown(rows, field))}</dd>
          </div>
        ))}
      </dl>
      {rows.some((row) => row.pendingCount !== null && row.pendingCount > 0) ? (
        <p className="text-caption text-muted-foreground">{t(($) => $.managed.labels.pending_note)}</p>
      ) : null}
    </div>
  );
}

function operationStatus(operation: ManagedUsageOperation) {
  if (operation.status === "failed") return "failed";
  if (operation.status === "interrupted" || operation.delivery === "interrupted") return "interrupted";
  if (operation.status === "completed" && operation.delivery === "complete") return "completed";
  if (operation.status === "in_progress") return "in_progress";
  return "unknown";
}

function RequestDetails({ operation, workspaceName }: { operation: ManagedUsageOperation; workspaceName?: string }) {
  const { t, i18n } = useT("usage");
  const locales = i18n.resolvedLanguage ?? i18n.language;
  const status = operationStatus(operation);
  const usage = operation.usage;
  const countedImages = operation.serviceType === "image" && usage?.quality === "partial" &&
    usage.returnedImages !== null && usage.returnedImages > 0;
  const confirmed = status === "completed" &&
    (usage?.quality === "reported" || usage?.quality === "derived" || countedImages) ? usage : null;
  const awaitingUsage = status === "completed" && (!usage || ["missing", "partial", "conflict"].includes(usage.quality));
  const service = t(($) => $.managed.service[operation.serviceType]);
  const { attribution, scene } = operation;
  const workspace = (attribution === "verified" || attribution === "declared") && workspaceName;
  const scope = workspace
    ? t(($) => $.managed.attribution[attribution], { name: workspace })
    : attribution === "personal" && !operation.workspaceId
      ? t(($) => $.managed.attribution.personal)
      : attribution !== "unknown" ? t(($) => $.managed.attribution.unavailable) : null;
  const numbers = new Intl.NumberFormat(locales);
  const timestamp = new Intl.DateTimeFormat(locales, {
    year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
    timeZone: "UTC", timeZoneName: "short",
  });
  const unknown = t(($) => $.managed.labels.unknown);
  const metrics = {
    llm: [
      ["total_tokens", confirmed?.totalTokens],
      ["input_tokens", confirmed?.inputTokens],
      ["output_tokens", confirmed?.outputTokens],
      ["cache_read", confirmed?.cacheReadTokens],
      ["cache_write", confirmed?.cacheWriteTokens],
      ["reasoning", confirmed?.reasoningTokens],
    ],
    embedding: [
      ["total_tokens", confirmed?.totalTokens],
      ["input_tokens", confirmed?.inputTokens],
    ],
    search: [
      ["successful_search_calls", confirmed?.searchCalls],
      ["results", confirmed?.resultCount],
    ],
    image: [
      ["image_calls", confirmed?.imageCalls],
      ["requested_images", usage?.requestedImages],
      ["returned_images", confirmed?.returnedImages],
    ],
    unknown: [],
  } as const;

  const visibleMetrics = metrics[operation.serviceType].filter(([, value]) => value != null);
  const tone = status === "failed" ? "text-destructive" : status === "interrupted" ? "text-warning" : "text-muted-foreground";

  return (
    <>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="font-medium wrap-anywhere">{operation.model ?? service}</span>
        {operation.model ? <span className="text-caption text-muted-foreground">{service}</span> : null}
        <span className={`text-caption ${tone}`}>{t(($) => $.managed.status[status])}</span>
        {awaitingUsage ? (
          <span className="text-caption text-warning">{t(($) => $.managed.status.pending)}</span>
        ) : null}
        {scope ? (
          <span className="min-w-0 text-caption text-muted-foreground wrap-anywhere">
            {scope}
            {workspace && attribution === "verified" && scene !== "unknown" ? ` · ${t(($) => $.managed.scene[scene])}` : null}
          </span>
        ) : null}
        {operation.acceptedAt ? (
          <time dateTime={operation.acceptedAt} className="text-caption tabular-nums text-muted-foreground @xl:ml-auto">
            {timestamp.format(new Date(operation.acceptedAt))}
          </time>
        ) : <span className="text-caption text-muted-foreground">{t(($) => $.managed.labels.unknown_time)}</span>}
      </div>
      <dl className="mt-1 flex flex-wrap items-baseline gap-x-4 gap-y-1 text-caption">
        {visibleMetrics.map(([label, value]) => (
          <div key={label} className="flex items-baseline gap-1.5">
            <dt className="text-muted-foreground">{t(($) => $.managed.labels[label])}</dt>
            <dd className="tabular-nums">{value == null ? unknown : numbers.format(value)}</dd>
          </div>
        ))}
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 text-micro text-muted-foreground @xl:ml-auto">
          <dt>{t(($) => $.managed.labels.operation_id)}</dt>
          <dd className="font-mono break-all select-text">{operation.operationId}</dd>
        </div>
      </dl>
    </>
  );
}

export function ManagedUsageTab({ summary, operations }: ReturnType<typeof useManagedUsage>) {
  const { t } = useT("usage");
  const reducedMotion = useReducedMotion();
  // The shell already loads memberships. Never resolve a hidden ID from the current route.
  const { data: workspaces } = useQuery({ ...workspaceListOptions(), enabled: false });
  const workspaceNames = new Map(workspaces?.map((ws) => [ws.id, ws.name]));
  const pages = operations.data?.pages ?? [];
  const itemsById = new Map(pages.flatMap((page) => page.items).map((item) => [item.operationId, item]));
  const items = [...itemsById.values()];
  const hasArchivedDays = pages.some((page) => page.archivedDays.length > 0);

  return (
    <div className="space-y-5">
      <p className="text-caption text-muted-foreground">{t(($) => $.managed.labels.scope_note)}</p>
      {summary.isPending ? (
        <Skeleton className="h-28 rounded-lg" role="status" aria-label={t(($) => $.managed.state.loading_summary)} />
      ) : null}
      {summary.isError ? <p role="alert" className="text-caption">{t(($) => $.managed.state.summary_error)}</p> : null}
      {summary.data?.length ? <UsageSummary rows={summary.data} /> : null}
      {summary.data?.length === 0 && !summary.isError ? (
        <p className="text-caption text-muted-foreground">{t(($) => $.managed.state.empty_summary)}</p>
      ) : null}

      <section className="rounded-lg border bg-card">
        <h2 className="px-4 py-3 text-body font-semibold">{t(($) => $.managed.labels.recent_requests)}</h2>
        {operations.isPending ? (
          <Skeleton className="mx-4 mb-4 h-20 rounded-md" role="status" aria-label={t(($) => $.managed.state.loading_requests)} />
        ) : null}
        {operations.isError ? (
          <p role="alert" className="px-4 pb-3 text-caption">{t(($) => $.managed.state.requests_error)}</p>
        ) : null}
        {hasArchivedDays ? (
          <p className="px-4 pb-3 text-caption text-muted-foreground">{t(($) => $.managed.state.archived_requests)}</p>
        ) : null}
        {items.length > 0 ? (
          <ul className="divide-y border-t" aria-label={t(($) => $.managed.labels.recent_requests)}>
            <AnimatePresence initial={false}>
              {items.map((operation) => (
                <motion.li
                  key={operation.operationId}
                  className="px-4 py-3"
                  initial={reducedMotion ? false : { opacity: 0, y: 4 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: reducedMotion ? 0 : UI_MOTION_DURATION.fast, ease: UI_EASE_OUT }}
                >
                  <RequestDetails
                    operation={operation}
                    workspaceName={operation.workspaceId ? workspaceNames.get(operation.workspaceId) : undefined}
                  />
                </motion.li>
              ))}
            </AnimatePresence>
          </ul>
        ) : null}
        {operations.isSuccess && items.length === 0 && !hasArchivedDays ? (
          <p className="px-4 pb-3 text-caption text-muted-foreground">{t(($) => $.managed.state.empty_requests)}</p>
        ) : null}
        {operations.hasNextPage ? (
          <div className="border-t px-4 py-3">
            <Button
              variant="outline"
              size="sm"
              disabled={operations.isFetching}
              onClick={() => { void operations.fetchNextPage(); }}
            >
              {operations.isFetchingNextPage ? t(($) => $.managed.state.loading_requests) : t(($) => $.managed.labels.load_more)}
            </Button>
          </div>
        ) : null}
      </section>
    </div>
  );
}
