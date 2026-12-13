import { z } from "zod";

const count = z.number().int().nonnegative().nullable().catch(null);
const text = z.string().trim().min(1).nullable().catch(null);
const timestamp = z.iso.datetime({ offset: true }).nullable().catch(null);
const serviceType = z.enum(["llm", "embedding", "search", "image", "unknown"]).catch("unknown");

const metricFields = {
  input_tokens: count,
  output_tokens: count,
  total_tokens: count,
  cache_read_tokens: count,
  cache_write_tokens: count,
  reasoning_tokens: count,
  search_calls: count,
  result_count: count,
  image_calls: count,
  requested_images: count,
  returned_images: count,
};

const metrics = (row: { [K in keyof typeof metricFields]: number | null }) => ({
  inputTokens: row.input_tokens,
  outputTokens: row.output_tokens,
  totalTokens: row.total_tokens,
  cacheReadTokens: row.cache_read_tokens,
  cacheWriteTokens: row.cache_write_tokens,
  reasoningTokens: row.reasoning_tokens,
  searchCalls: row.search_calls,
  resultCount: row.result_count,
  imageCalls: row.image_calls,
  requestedImages: row.requested_images,
  returnedImages: row.returned_images,
});

const summaryRow = z.object({
  ...metricFields,
  service_type: serviceType,
  request_count: count,
  completed_count: count,
  failed_count: count,
  interrupted_count: count,
  pending_count: count,
}).transform((row) => ({
  ...metrics(row),
  serviceType: row.service_type,
  requestCount: row.request_count,
  completedCount: row.completed_count,
  failedCount: row.failed_count,
  interruptedCount: row.interrupted_count,
  pendingCount: row.pending_count,
}));

const snapshot = z.object({
  ...metricFields,
  quality: z.enum(["reported", "derived", "partial", "missing", "conflict", "unavailable", "unknown"]).catch("unknown"),
  revision: count,
}).transform((row) => ({ ...metrics(row), quality: row.quality, revision: row.revision }));

const operation = z.object({
  operation_id: z.uuid(),
  user_id: z.uuid(),
  workspace_id: z.uuid().nullable().catch(null),
  attribution: z.enum(["personal", "declared", "verified", "detached", "unknown"]).catch("unknown"),
  scene: z.enum(["chat", "issue_run", "automation", "star_chat", "settings_test", "direct", "unknown"]).catch("unknown"),
  service_type: serviceType,
  model: text,
  requested_model: text,
  accepted_at: timestamp,
  status: z.enum(["in_progress", "completed", "failed", "interrupted", "unknown"]).catch("unknown"),
  delivery: z.enum(["not_started", "complete", "interrupted", "unknown"]).catch("unknown"),
  usage: snapshot.nullable().catch(null),
}).transform((row) => ({
  operationId: row.operation_id,
  userId: row.user_id,
  workspaceId: row.workspace_id,
  attribution: row.attribution,
  scene: row.scene,
  serviceType: row.service_type,
  model: row.model ?? row.requested_model,
  acceptedAt: row.accepted_at,
  status: row.status,
  delivery: row.delivery,
  usage: row.usage,
}));

export const ManagedUsageSummarySchema = z.object({
  version: z.literal(1),
  scope: z.literal("user"),
  grain: z.literal("total"),
  rows: z.array(summaryRow),
}).transform(({ rows }) => rows);

export const ManagedUsageOperationsSchema = z.object({
  version: z.literal(1),
  items: z.array(operation),
  next_cursor: z.string().min(1).nullable().catch(null),
  archived_days: z.array(z.iso.date()).catch([]),
}).transform((page) => ({
  items: page.items,
  nextCursor: page.next_cursor,
  archivedDays: page.archived_days,
}));

export type ManagedUsageSummaryRow = z.infer<typeof summaryRow>;
export type ManagedUsageOperation = z.infer<typeof operation>;
export type ManagedUsageOperationsPage = z.infer<typeof ManagedUsageOperationsSchema>;
