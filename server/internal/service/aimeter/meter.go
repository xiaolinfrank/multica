// Package aimeter records typed, content-free usage facts at the managed
// gateway. A logical request may own several independent upstream attempts.
package aimeter

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

type Starter interface {
	Begin(context.Context) (pgx.Tx, error)
}

// Policy is optional. Its methods run inside a short transaction and may only
// write to that transaction. An external billing adapter should enqueue an
// idempotent record there, keyed by operation and revision, rather than do I/O.
// A missing policy leaves legacy daily quota admission unchanged.
type Policy interface {
	Reserve(ctx context.Context, tx pgx.Tx, operationID pgtype.UUID) error
	// Reconcile settles, releases or holds the original reservation using the
	// latest user snapshot. Further revisions apply deltas, never a new charge.
	Reconcile(ctx context.Context, tx pgx.Tx, operationID pgtype.UUID, revision int) error
}

var ErrQuotaExceeded = errors.New("managed usage quota exceeded")

type Store struct {
	db.DBTX
	Tx     Starter
	Policy Policy
}

// ImageSpec contains only validated geometry, never prompts, source assets
// or results. Unknown values remain absent.
type ImageSpec struct {
	Count       *int64 `json:"count,omitempty"`
	Size        string `json:"size,omitempty"`
	Quality     string `json:"quality,omitempty"`
	Format      string `json:"format,omitempty"`
	AspectRatio string `json:"aspect_ratio,omitempty"`
	Resolution  string `json:"resolution,omitempty"`
}

// Values is an absolute snapshot. A nil metric is unreported, not zero.
type Values struct {
	Quality          string `json:"quality"`
	InputTokens      *int64 `json:"input_tokens,omitempty"`
	OutputTokens     *int64 `json:"output_tokens,omitempty"`
	TotalTokens      *int64 `json:"total_tokens,omitempty"`
	CacheReadTokens  *int64 `json:"cache_read_tokens,omitempty"`
	CacheWriteTokens *int64 `json:"cache_write_tokens,omitempty"`
	ReasoningTokens  *int64 `json:"reasoning_tokens,omitempty"`
	SearchCalls      *int64 `json:"search_calls,omitempty"`
	ResultCount      *int64 `json:"result_count,omitempty"`
	ToolSearchCalls  *int64 `json:"tool_search_calls,omitempty"`
	ImageCalls       *int64 `json:"image_calls,omitempty"`
	RequestedImages  *int64 `json:"requested_images,omitempty"`
	GeneratedImages  *int64 `json:"generated_images,omitempty"`
	ReturnedImages   *int64 `json:"returned_images,omitempty"`
	ProviderUnit     string `json:"provider_unit,omitempty"`
	ProviderAmount   string `json:"provider_amount,omitempty"`
}

func Count(n int) *int64 { v := int64(n); return &v }

type Request struct {
	UserID, WorkspaceID                        pgtype.UUID
	TaskID                                     string
	Attribution, Scene, Service, Action, Model string
	Spec                                       *ImageSpec
	AcceptedAt                                 time.Time
	Strict                                     bool
	Key, Payload                               []byte
	PreviousKey, PreviousPayload               []byte
}

type Receipt struct {
	ID       pgtype.UUID
	Status   string
	Conflict bool
}

type Operation struct {
	ID     pgtype.UUID
	store  Store
	strict bool
}

type Route struct {
	Number, Part              int
	Provider, Protocol, Model string
	Spec                      *ImageSpec
}

type Result struct {
	Status, Model string
	Code          int
	Values        Values
	// Only a digest of a provider-issued opaque identifier may be stored.
	ReceiptDigest []byte
}

type Outcome struct {
	Result
	Delivery      string
	SelectedRoute int
	LegacyID      pgtype.UUID
}

var ErrMembership = errors.New("workspace membership no longer valid")

// Lookup happens before quota checks so a lost response is still identifiable
// after the first call consumes the last available slot.
func (s Store) Lookup(ctx context.Context, r Request) (*Receipt, error) {
	if len(r.Key) == 0 {
		return nil, nil
	}
	var out Receipt
	var got []byte
	err := s.QueryRow(ctx, `SELECT id,status,payload_digest FROM ai_gateway_operation
 WHERE user_id=$1 AND (key_digest=$2 OR key_digest=$3)
 ORDER BY accepted_at DESC LIMIT 1`, r.UserID, r.Key, r.PreviousKey).Scan(&out.ID, &out.Status, &got)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	out.Conflict = !hmac.Equal(got, r.Payload) && !(len(r.PreviousPayload) > 0 && hmac.Equal(got, r.PreviousPayload))
	return &out, nil
}

// Start claims the unique receipt before any provider call. The workspace row
// lock interlocks with workspace deletion; it ends before network I/O begins.
func (s Store) Start(ctx context.Context, r Request) (*Operation, *Receipt, error) {
	if s.Policy == nil && len(r.PreviousKey) == 0 {
		return s.claim(ctx, r, s.DBTX)
	}
	var op *Operation
	var receipt *Receipt
	err := pgx.BeginFunc(ctx, s.Tx, func(tx pgx.Tx) error {
		if len(r.PreviousKey) > 0 {
			// During a rolling rotation, both versions of the key must name the same
			// critical section even when different replicas have opposite active keys.
			lock := r.Key
			if bytes.Compare(r.PreviousKey, lock) < 0 {
				lock = r.PreviousKey
			}
			if _, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock($1)", int64(binary.BigEndian.Uint64(lock))); err != nil {
				return err
			}
		}
		locked := s
		locked.DBTX = tx
		var err error
		if receipt, err = locked.Lookup(ctx, r); err != nil || receipt != nil {
			return err
		}
		op, receipt, err = s.claim(ctx, r, tx)
		if err != nil || receipt != nil || s.Policy == nil {
			return err
		}
		return s.Policy.Reserve(ctx, tx, op.ID)
	})
	if err != nil {
		return nil, nil, err
	}
	return op, receipt, nil
}

func (s Store) claim(ctx context.Context, r Request, q db.DBTX) (*Operation, *Receipt, error) {
	op := &Operation{store: s, strict: r.Strict}
	err := q.QueryRow(ctx, `WITH allowed AS (
 SELECT w.id FROM workspace w JOIN member m ON m.workspace_id=w.id
 WHERE w.id=$2 AND m.user_id=$1 AND m.role IN ('owner','admin','member','guest') FOR KEY SHARE OF w,m
 )
 INSERT INTO ai_gateway_operation(user_id,workspace_id,attribution,scene,service_type,action,requested_model,requested_spec,key_digest,payload_digest,accepted_at)
 SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11
 WHERE $2::uuid IS NULL OR EXISTS(SELECT 1 FROM allowed)
 ON CONFLICT(user_id,key_digest) WHERE key_digest IS NOT NULL DO NOTHING RETURNING id`,
		r.UserID, r.WorkspaceID, r.Attribution, r.Scene, r.Service, r.Action, r.Model, r.Spec, r.Key, r.Payload, r.AcceptedAt).Scan(&op.ID)
	if errors.Is(err, pgx.ErrNoRows) {
		reader := s
		reader.DBTX = q
		receipt, err := reader.Lookup(ctx, r)
		if err == nil && receipt == nil {
			return nil, nil, ErrMembership
		}
		return nil, receipt, err
	}
	if err != nil {
		return nil, nil, err
	}
	return op, nil, nil
}

type contextKey struct{}

func (op *Operation) Context(ctx context.Context) context.Context {
	if op == nil {
		return ctx
	}
	return context.WithValue(ctx, contextKey{}, op)
}

type Attempt struct {
	op      *Operation
	id      pgtype.UUID
	started time.Time
}

// BeginAttempt is called immediately before the outbound request. A pending
// attempt is not proof of transmission if the process exits before dispatch.
func BeginAttempt(ctx context.Context, r Route) (*Attempt, error) {
	op, _ := ctx.Value(contextKey{}).(*Operation)
	if op == nil {
		return nil, nil
	}
	a := &Attempt{op: op}
	err := op.store.QueryRow(ctx, `INSERT INTO ai_gateway_attempt(operation_id,route_no,part_no,provider,protocol,routed_model,spec)
 VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`, op.ID, r.Number, r.Part, r.Provider, r.Protocol, r.Model, r.Spec).Scan(&a.id)
	if err != nil {
		if op.strict {
			return nil, err
		}
		slog.Warn("ai metering: unable to open attempt", "operation_id", op.ID.String())
		return nil, nil
	}
	a.started = time.Now()
	return a, nil
}

func ReceiptDigest(id string) []byte {
	if id == "" || len(id) > 256 {
		return nil
	}
	sum := sha256.Sum256([]byte(id))
	return sum[:]
}

func (a *Attempt) Finish(r Result) {
	if a == nil {
		return
	}
	elapsed := time.Since(a.started).Milliseconds()
	a.op.record(func(ctx context.Context, tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `UPDATE ai_gateway_attempt SET finished_at=now(),status=$2,status_code=NULLIF($3,0),model=$4,latency_ms=$5,receipt_digest=$6
 WHERE id=$1 AND status='pending'`, a.id, r.Status, r.Code, r.Model, elapsed, r.ReceiptDigest)
		if err != nil || tag.RowsAffected() == 0 {
			return err
		}
		if err := insertSnapshot(ctx, tx, a.op.ID, a.id, 1, r.Values, "gateway", nil, pgtype.UUID{}); err != nil {
			return err
		}
		return invalidateDay(ctx, tx, a.op.ID)
	})
}

func (op *Operation) Finish(r Outcome) {
	if op == nil {
		return
	}
	op.record(func(ctx context.Context, tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `UPDATE ai_gateway_operation SET finished_at=now(),status=$2,delivery=$3,status_code=NULLIF($4,0),
 selected_route=NULLIF($5,0),model=$6,legacy_log_id=$7 WHERE id=$1 AND status='in_progress'`,
			op.ID, r.Status, r.Delivery, r.Code, r.SelectedRoute, r.Model, r.LegacyID)
		if err != nil || tag.RowsAffected() == 0 {
			return err
		}
		if err := insertSnapshot(ctx, tx, op.ID, op.ID, 1, r.Values, "gateway", nil, pgtype.UUID{}); err != nil {
			return err
		}
		if op.store.Policy != nil {
			if err := op.store.Policy.Reconcile(ctx, tx, op.ID, 1); err != nil {
				return err
			}
		}
		return invalidateDay(ctx, tx, op.ID)
	})
}

// Detach final writes from a cancelled client. Both updates are conditional,
// so retrying an ambiguous commit cannot create a second measurement.
func (op *Operation) record(write func(context.Context, pgx.Tx) error) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for i := 0; i < 2 && ctx.Err() == nil; i++ {
		if err := pgx.BeginFunc(ctx, op.store.Tx, func(tx pgx.Tx) error { return write(ctx, tx) }); err == nil {
			return
		}
	}
	slog.Warn("ai metering: finalization pending reconciliation", "operation_id", op.ID.String())
}

func insertSnapshot(ctx context.Context, tx pgx.Tx, opID, subjectID pgtype.UUID, revision int, v Values, reason string, proof []byte, operator pgtype.UUID) error {
	if v.Quality == "" {
		v.Quality = "missing"
	}
	if proof == nil {
		proof = []byte("gateway")
	}
	_, err := tx.Exec(ctx, `INSERT INTO ai_gateway_measurement
 (operation_id,subject_id,revision,evidence_key,quality,reason,operator_id,
 input_tokens,output_tokens,total_tokens,cache_read_tokens,cache_write_tokens,reasoning_tokens,
 search_calls,result_count,tool_search_calls,image_calls,requested_images,generated_images,returned_images,provider_unit,provider_amount)
 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,NULLIF($21,''),NULLIF($22,'')::numeric)`,
		opID, subjectID, revision, proof, v.Quality, reason, operator, v.InputTokens, v.OutputTokens, v.TotalTokens, v.CacheReadTokens, v.CacheWriteTokens,
		v.ReasoningTokens, v.SearchCalls, v.ResultCount, v.ToolSearchCalls, v.ImageCalls, v.RequestedImages, v.GeneratedImages, v.ReturnedImages, v.ProviderUnit, v.ProviderAmount)
	return err
}
