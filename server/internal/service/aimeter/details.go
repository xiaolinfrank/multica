package aimeter

import (
	"context"
	"encoding/json"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// The response projections are allowlists. In particular, receipt, request
// and evidence digests and raw authentication material never leave the store.
const snapshotJSON = `jsonb_strip_nulls(jsonb_build_object(
 'revision',m.revision,'quality',m.quality,'reason',m.reason,
 'recorded_at',m.recorded_at,'schema_version',m.schema_version,
 'input_tokens',m.input_tokens,'output_tokens',m.output_tokens,'total_tokens',m.total_tokens,
 'cache_read_tokens',m.cache_read_tokens,'cache_write_tokens',m.cache_write_tokens,
 'reasoning_tokens',m.reasoning_tokens,'search_calls',m.search_calls,'result_count',m.result_count,
 'tool_search_calls',m.tool_search_calls,'image_calls',m.image_calls,
 'requested_images',m.requested_images,'generated_images',m.generated_images,
 'returned_images',m.returned_images,'provider_unit',m.provider_unit,'provider_amount',m.provider_amount::text
))`

type Page struct {
	Filter
	Limit        int
	ID, BeforeID pgtype.UUID
	Before       time.Time
	Admin        bool
}

type Entry struct {
	ID             pgtype.UUID       `json:"operation_id"`
	UserID         pgtype.UUID       `json:"user_id"`
	WorkspaceID    pgtype.UUID       `json:"workspace_id"`
	Attribution    string            `json:"attribution"`
	Scene          string            `json:"scene"`
	Service        string            `json:"service_type"`
	Action         string            `json:"action"`
	RequestedModel string            `json:"requested_model"`
	RequestedSpec  json.RawMessage   `json:"requested_spec,omitempty"`
	Model          string            `json:"model"`
	AcceptedAt     time.Time         `json:"accepted_at"`
	FinishedAt     *time.Time        `json:"finished_at"`
	Status         string            `json:"status"`
	Delivery       string            `json:"delivery"`
	StatusCode     *int32            `json:"status_code"`
	Keyed          bool              `json:"keyed"`
	Usage          json.RawMessage   `json:"usage"`
	Attempts       []json.RawMessage `json:"attempts,omitempty"`
	Revisions      []json.RawMessage `json:"revisions,omitempty"`
}

// Entries loads one page of operations or a single scoped operation. A
// caller without platform privileges must supply its authenticated user.
func Entries(ctx context.Context, q db.DBTX, p Page) ([]Entry, error) {
	if (!p.Admin && !p.UserID.Valid) || p.Limit < 1 || p.Limit > 101 {
		return nil, pgx.ErrNoRows
	}
	rows, err := q.Query(ctx, `SELECT o.id,o.user_id,
 CASE WHEN $11::boolean OR EXISTS (
 SELECT 1 FROM member b WHERE b.user_id=o.user_id AND b.workspace_id=o.workspace_id
 AND b.role IN ('admin','owner','member','guest')) THEN o.workspace_id END,
 o.attribution,o.scene,o.service_type,o.action,o.requested_model,o.requested_spec,
 o.model,o.accepted_at,o.finished_at,o.status,o.delivery,o.status_code,o.key_digest IS NOT NULL,
 (SELECT `+snapshotJSON+` FROM ai_gateway_measurement m WHERE m.subject_id=o.id AND m.operation_id=o.id ORDER BY m.revision DESC LIMIT 1)
 FROM ai_gateway_operation o
 WHERE ($1::uuid IS NULL OR o.user_id=$1) AND ($2::uuid IS NULL OR o.workspace_id=$2)
 AND ($3::text='' OR o.scene=$3) AND ($4::text='' OR o.service_type=$4)
 AND ($5::text='' OR coalesce(nullif(o.model,''),o.requested_model)=$5)
 AND (($6::uuid IS NOT NULL AND o.id=$6) OR ($6 IS NULL AND o.accepted_at >= $7 AND o.accepted_at < $8))
 AND ($10::uuid IS NULL OR (o.accepted_at,o.id)<($9,$10))
 ORDER BY o.accepted_at DESC,o.id DESC LIMIT $12`, p.UserID, p.WorkspaceID, p.Scene, p.Service, p.Model, p.ID, p.From, p.To, p.Before, p.BeforeID, p.Admin, p.Limit)
	if err != nil {
		return nil, err
	}
	entries, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (Entry, error) {
		var e Entry
		err := r.Scan(&e.ID, &e.UserID, &e.WorkspaceID, &e.Attribution, &e.Scene, &e.Service, &e.Action, &e.RequestedModel, &e.RequestedSpec, &e.Model, &e.AcceptedAt, &e.FinishedAt, &e.Status, &e.Delivery, &e.StatusCode, &e.Keyed, &e.Usage)
		return e, err
	})
	if err != nil || !p.Admin || !p.ID.Valid || len(entries) == 0 {
		return entries, err
	}
	rows, err = q.Query(ctx, `SELECT jsonb_strip_nulls(jsonb_build_object(
 'attempt_id',a.id,'route_no',a.route_no,'part_no',a.part_no,'try_no',a.try_no,
 'provider',a.provider,'protocol',a.protocol,'routed_model',a.routed_model,'model',a.model,
 'spec',a.spec,'started_at',a.started_at,'finished_at',a.finished_at,'latency_ms',a.latency_ms,
 'selected',coalesce(a.route_no=o.selected_route AND a.status='completed',false),
 'status',a.status,'status_code',a.status_code,'has_receipt',a.receipt_digest IS NOT NULL,
 'usage',(SELECT `+snapshotJSON+` FROM ai_gateway_measurement m
 WHERE m.operation_id=a.operation_id AND m.subject_id=a.id ORDER BY m.revision DESC LIMIT 1)))
 FROM ai_gateway_attempt a JOIN ai_gateway_operation o ON a.operation_id=o.id
 WHERE o.id=$1 ORDER BY a.route_no,a.part_no,a.try_no`, p.ID)
	if err != nil {
		return nil, err
	}
	entries[0].Attempts, err = pgx.CollectRows(rows, pgx.RowTo[json.RawMessage])
	if err != nil {
		return nil, err
	}
	rows, err = q.Query(ctx, `SELECT `+snapshotJSON+` || jsonb_build_object('subject_id',m.subject_id,'operator_id',m.operator_id)
 FROM ai_gateway_measurement m WHERE m.operation_id=$1 ORDER BY m.recorded_at,m.subject_id,m.revision`, p.ID)
	if err != nil {
		return nil, err
	}
	entries[0].Revisions, err = pgx.CollectRows(rows, pgx.RowTo[json.RawMessage])
	return entries, err
}

// ArchivedDays reports unavailable detail intervals, not other users' usage.
func ArchivedDays(ctx context.Context, q db.DBTX, from, to time.Time) ([]string, error) {
	rows, err := q.Query(ctx, `SELECT to_char(utc_day,'YYYY-MM-DD') FROM ai_gateway_usage_day
 WHERE archived_at IS NOT NULL AND utc_day>=($1::timestamptz AT TIME ZONE 'UTC')::date
 AND (utc_day::timestamp AT TIME ZONE 'UTC')<$2::timestamptz ORDER BY utc_day`, from, to)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}
