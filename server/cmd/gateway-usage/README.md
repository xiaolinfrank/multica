# Managed gateway usage

The gateway keeps one operation per admitted request and one attempt per outbound provider call. An image fanout or failover can create several attempts. Numeric measurements are absolute revisions attached to the operation or to an attempt. These two scopes have independent totals. The legacy daily quota log remains separate, including speech recognition and synthesis. Charging is disabled.

## Server configuration

Apply the normal server migrations before enabling the gateway. Set `AI_GATEWAY_METERING_MODE` alongside `AI_GATEWAY_ENABLED`.

| Mode | Effect |
| --- | --- |
| `off` | Skip the new ledger and hide the personal usage tab. Legacy quota handling continues. |
| `observe` (default) | Record requests and attempts without a new admission dependency. An unavailable ledger can leave gaps. Clients receive no idempotency capability. |
| `enabled` | Require durable admission before dispatch. Advertise idempotency to compatible callers and require `AI_GATEWAY_METERING_SECRET` with at least 32 bytes. |

Use the same independent, high-entropy secret on every replica. For a rolling rotation, distribute the next secret in `AI_GATEWAY_METERING_PREVIOUS_SECRET` on all replicas first, then exchange current and previous. Keep the previous secret for at least the advertised retry window. To stop accepting new keyed requests during rollback, return to `observe` **with the key configured**. Previously registered requests still return their original status, and new keyed requests receive a temporary error. Only disable protection after callers stop sending keys.

Set `supportsStreamUsage` to `true` on an individual Chat Completions entry in `AI_GATEWAY_LLM_MODELS_JSON` only for compatible upstreams. When metering is active, the gateway then requests a streaming usage snapshot if the caller did not specify an option. Other protocols and explicit caller choices are preserved. Missing or disputed measurements stay unconfirmed. A successful HTTP status alone does not prove delivery.

## Request identity

- Use an authenticated human session or device PAT. Machine credentials remain ineligible. Pass a new opaque `Idempotency-Key` per model or tool invocation before the first attempt. Reuse the same key, scope and payload on transport retries. Without a stable key the gateway cannot identify a new HTTP call as a retry.
- Read `X-BayClaw-Operation-ID` from the response. Duplicate requests receive `409 operation_in_progress` or `409 operation_finished` and the existing ID. A mismatched payload or scope receives `409 idempotency_conflict`. Do not automatically repeat the operation with a different key. The ledger cannot replay response content.
- Without an explicit scope, usage stays personal. With only `X-Workspace-ID` (UUID), the gateway verifies membership and records a declared workspace with an unknown scene. It never infers scope from a foreground tab or default workspace.
- For a verified run send both `X-Workspace-ID` and `X-BayClaw-Task-ID` (run UUID). The gateway checks membership, task visibility and participation, then derives the scene from the run. Local OpenClaw tasks pass these IDs through the managed provider and compatible search and image plugins. Standalone sessions and resident gateways without per-request context retain personal attribution.
- Alternatively a human participant can request a short-lived token with `POST /api/tasks/{taskId}/ai-usage-context` in the task's workspace. Send the returned `usage_context` as `X-BayClaw-Usage-Context` without a task header. Neither method grants access or changes the authenticated user's quota. A retry must retain the same run, even within one workspace.
- The ledger stores numeric evidence, route and model identifiers, bounded image specifications and opaque digests. It stores no prompts, model responses, search queries, results or images.

## Read and reconcile

Personal reads at `/api/ai/usage/me` and operator reads at `/api/admin/ai-gateway/usage` keep their original response schemas. The following GET paths are relative to either base.

| Path | Result |
| --- | --- |
| `/summary` | UTC aggregates. `grain` accepts `day`, `month` or `total`. Use `group_by=service_type,model` for model breakdowns. Only a gateway operator can select `scope=upstream`. |
| `/operations` | Newest first, `limit` from 1 to 100. Reuse `next_cursor` with the same filters. Check `archived_days` before interpreting empty results. |
| `/operations/{operationId}` | Latest user snapshot. Only operator reads include attempt details and evidence history. |

Use `from` (inclusive) and `to` (exclusive), either UTC date or RFC 3339, with a maximum interval of 365 days. Filters include `service_type`, `model`, `scene` and `workspace_id`. Workspace owners and admins can query `GET /api/workspaces/{id}/ai-usage/summary` for members of that workspace. User and workspace scopes never expose provider receipts. Complete days and months use verified projections when available. Archived partial days require restoration. Direct model tokens exclude tokens spent inside managed search and image calls. Count an image request once and inspect its requested and returned image counts separately.

A gateway operator can submit verified numeric evidence to `POST /api/admin/ai-gateway/usage/operations/{operationId}/corrections`. Supply a stable, opaque evidence ID, the subject (operation or attempt) ID and its current revision. The following example corrects the token count on one provider attempt.

```json
{
  "subject_id": "00000000-0000-4000-8000-000000000001",
  "expected_revision": 1,
  "evidence_id": "sample-receipt-2",
  "usage": { "quality": "reported", "input_tokens": 120, "output_tokens": 45, "total_tokens": 165 }
}
```

Send the complete replacement snapshot. Repeated proof is idempotent. Conflicting evidence or a stale revision requires reviewing the latest record. For an abandoned writer with no initial snapshot, start at revision zero. An unknown outcome also needs `resolve_status`. A user operation can only be resolved as failed or interrupted. A recovered provider receipt does not turn an interrupted response into successful user delivery.

## Maintenance

The built-in hourly job closes abandoned writers without sending another upstream request, refreshes closed UTC days and their months, and reports the previous seven complete days' operation count. A daily average of 10,000 triggers a partition review signal only. Day and month summaries are retained independently of online detail.

Run the following from `server/` with `DATABASE_URL` set explicitly. Choose a private, persistent directory (mode 0700) and a closed UTC day older than 180 full days. Keep the archive independently backed up. Use only a trusted directory supporting atomic hard links and directory sync.

```sh
go run ./cmd/gateway-usage -day "$DAY" rollup
go run ./cmd/gateway-usage -day "$DAY" -dir "$ARCHIVE_DIR" export
```

Export writes a content-addressed, versioned gzip file after a restore rehearsal and projection comparison. Scheduled removal is off by default. Once the export is durable and a removal has been explicitly authorized, run the following to reverify and remove exactly that day's matching data.

```sh
go run ./cmd/gateway-usage -day "$DAY" -dir "$ARCHIVE_DIR" -remove-verified-detail prune
```

Work oldest first. A day with unresolved evidence remains online. Concurrent writers, a corrupt file, changed records, a cross-day reference or a mismatched projection prevent removal. Legacy speech and task analytics remain untouched. For a correction to archived evidence, restore the day and any required newer legacy references first, submit the correction, then produce a new verified export.

```sh
go run ./cmd/gateway-usage -day "$DAY" -dir "$ARCHIVE_DIR" restore
```

To opt into automatic retention, first rehearse export and restore, compare legacy reports, and provision the same persistent private directory on all eligible replicas. Set `AI_GATEWAY_METERING_ARCHIVE_DIR` to its absolute path and explicitly enable `AI_GATEWAY_METERING_PRUNE_VERIFIED=true`. The hourly job then processes at most one eligible day. It skips dirty or pending projections, exports a day, and separately reopens and validates the file before removing online detail. The directory setting alone never enables removal. Days containing only pre-migration logs remain manual. Disable scheduled removal during manual recovery or a historical correction.

Restoration refuses to revive references to deleted workspaces. The day is marked dirty and falls back to live measurements until refreshed. Archive retention and access should follow the operator's existing storage policy.
