package aimeter

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

type Filter struct {
	UserID, WorkspaceID   pgtype.UUID
	Scene, Service, Model string
	From, To              time.Time
}

type SummaryQuery struct {
	Filter
	Scope   string
	Grain   string
	GroupBy []string
}

// Bucket reports outcome counts and known usage. PendingCount tracks
// unresolved outcomes or measurements and can overlap a delivery count.
type Bucket struct {
	PeriodStart      *time.Time `json:"period_start,omitempty"`
	UserID           *string    `json:"user_id,omitempty"`
	WorkspaceID      *string    `json:"workspace_id,omitempty"`
	Attribution      *string    `json:"attribution,omitempty"`
	Scene            *string    `json:"scene,omitempty"`
	ServiceType      *string    `json:"service_type,omitempty"`
	Action           *string    `json:"action,omitempty"`
	Model            *string    `json:"model,omitempty"`
	Provider         *string    `json:"provider,omitempty"`
	ProviderUnit     *string    `json:"provider_unit,omitempty"`
	RequestCount     int64      `json:"request_count"`
	CompletedCount   int64      `json:"completed_count"`
	FailedCount      int64      `json:"failed_count"`
	InterruptedCount int64      `json:"interrupted_count"`
	PendingCount     int64      `json:"pending_count"`
	InputTokens      *int64     `json:"input_tokens"`
	OutputTokens     *int64     `json:"output_tokens"`
	TotalTokens      *int64     `json:"total_tokens"`
	CacheReadTokens  *int64     `json:"cache_read_tokens"`
	CacheWriteTokens *int64     `json:"cache_write_tokens"`
	ReasoningTokens  *int64     `json:"reasoning_tokens"`
	SearchCalls      *int64     `json:"search_calls"`
	ResultCount      *int64     `json:"result_count"`
	ToolSearchCalls  *int64     `json:"tool_search_calls"`
	ImageCalls       *int64     `json:"image_calls"`
	RequestedImages  *int64     `json:"requested_images"`
	GeneratedImages  *int64     `json:"generated_images"`
	ReturnedImages   *int64     `json:"returned_images"`
	ProviderAmount   *string    `json:"provider_amount,omitempty"`
}

// ErrArchivedRange indicates that the archive is needed to answer the query.
var ErrArchivedRange = errors.New("metering range requires archived details")

// Summary applies the caller's authorized filters. Empty identity filters are
// appropriate only when the caller has platform-wide access.
func Summary(ctx context.Context, q db.DBTX, req SummaryQuery) ([]Bucket, error) {
	if req.From.IsZero() || req.To.IsZero() || !req.From.Before(req.To) || req.To.Sub(req.From) > 365*24*time.Hour {
		return nil, errors.New("metering range must be positive and at most 365 days")
	}
	if req.Scope != "user" && req.Scope != "upstream" {
		return nil, errors.New("unsupported metering scope")
	}
	if req.Service != "" && req.Service != "llm" && req.Service != "embedding" && req.Service != "search" && req.Service != "image" {
		return nil, errors.New("unsupported metering service")
	}

	period := "NULL::date"
	switch req.Grain {
	case "day":
		period = "period_start"
	case "month":
		period = "date_trunc('month', period_start::timestamp)::date"
	case "total":
	default:
		return nil, errors.New("unsupported metering grain")
	}

	group := make(map[string]bool, len(req.GroupBy))
	for _, column := range req.GroupBy {
		switch column {
		case "user_id", "workspace_id", "attribution", "scene", "service_type", "action", "model":
		case "provider":
			if req.Scope != "upstream" {
				return nil, errors.New("provider grouping requires upstream scope")
			}
		default:
			return nil, errors.New("unsupported metering group")
		}
		group[column] = true
	}

	// Only known column names and expressions enter the query text.
	dimensions := []string{period + " AS period_start"}
	for _, column := range []string{"user_id", "workspace_id", "attribution", "scene", "service_type", "action", "model"} {
		expr := "NULL::text"
		if group[column] {
			expr = column + "::text"
		}
		dimensions = append(dimensions, expr+" AS "+column)
	}
	provider, unit, amount := "NULL::text", "NULL::text", "NULL::numeric"
	if req.Scope == "upstream" {
		// Provider amounts always retain their supplier and unit.
		provider = "CASE WHEN provider_unit IS NOT NULL THEN provider END"
		if group["provider"] {
			provider = "provider"
		}
		unit, amount = "provider_unit", "provider_amount"
	}
	dimensions = append(dimensions, provider+" AS provider", unit+" AS provider_unit")

	query := summaryCoverageSQL + liveUsageSQL(`
	AND NOT (SELECT needs_archive FROM archive_check)
	AND EXISTS (SELECT 1 FROM coverage c WHERE c.utc_day = (o.accepted_at AT TIME ZONE 'UTC')::date AND c.grain IS NULL)`) + `,
	usage AS (
		SELECT ` + rollupColumns + ` FROM live_usage
		UNION ALL
		SELECT ` + rollupColumns + `
		FROM (SELECT DISTINCT grain, period_start FROM coverage WHERE grain IS NOT NULL) c
		JOIN ai_gateway_usage_rollup r USING (grain, period_start)
		WHERE NOT (SELECT needs_archive FROM archive_check)
		  AND r.scope = $8 AND ($3::uuid IS NULL OR r.user_id = $3)
		  AND ($4::uuid IS NULL OR r.workspace_id = $4) AND ($5::text = '' OR r.scene = $5)
		  AND ($6::text = '' OR r.service_type = $6) AND ($7::text = '' OR r.model = $7)
	), buckets AS (
		SELECT ` + strings.Join(dimensions, ", ") + `,
		       ` + rollupSums(rollupCounts) + `, ` + rollupSums(rollupMetrics) + `,
		       sum(` + amount + `)::text AS provider_amount
		FROM usage
		GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9, 10
	)
	SELECT a.needs_archive, b.request_count IS NOT NULL,
	       b.period_start, b.user_id, b.workspace_id, b.attribution, b.scene,
	       b.service_type, b.action, b.model, b.provider, b.provider_unit,
	       coalesce(b.request_count, 0), coalesce(b.completed_count, 0), coalesce(b.failed_count, 0),
	       coalesce(b.interrupted_count, 0), coalesce(b.pending_count, 0),
	       ` + rollupMetrics + `, b.provider_amount
	FROM archive_check a LEFT JOIN buckets b ON NOT a.needs_archive
	ORDER BY b.period_start, b.user_id, b.workspace_id, b.attribution, b.scene,
	         b.service_type, b.action, b.model, b.provider, b.provider_unit`

	firstDay := req.From.UTC().Truncate(24 * time.Hour)
	tailDay := req.To.UTC().Truncate(24 * time.Hour)
	lastDay := tailDay
	if req.To.Equal(tailDay) {
		lastDay = tailDay.AddDate(0, 0, -1)
	}
	rows, err := q.Query(ctx, query, ceilPostgresTime(req.From), ceilPostgresTime(req.To), req.UserID, req.WorkspaceID,
		req.Scene, req.Service, req.Model, req.Scope, req.Grain,
		pgtype.Date{Time: firstDay, Valid: true}, pgtype.Date{Time: lastDay, Valid: true}, pgtype.Date{Time: tailDay, Valid: true})
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	buckets := make([]Bucket, 0)
	for rows.Next() {
		var b Bucket
		var archived, present bool
		if err := rows.Scan(&archived, &present, &b.PeriodStart, &b.UserID, &b.WorkspaceID, &b.Attribution,
			&b.Scene, &b.ServiceType, &b.Action, &b.Model, &b.Provider, &b.ProviderUnit,
			&b.RequestCount, &b.CompletedCount, &b.FailedCount, &b.InterruptedCount, &b.PendingCount,
			&b.InputTokens, &b.OutputTokens, &b.TotalTokens, &b.CacheReadTokens, &b.CacheWriteTokens, &b.ReasoningTokens,
			&b.SearchCalls, &b.ResultCount, &b.ToolSearchCalls, &b.ImageCalls, &b.RequestedImages, &b.GeneratedImages, &b.ReturnedImages,
			&b.ProviderAmount); err != nil {
			return nil, err
		}
		if archived {
			return nil, ErrArchivedRange
		}
		if present {
			buckets = append(buckets, b)
		}
	}
	return buckets, rows.Err()
}

// PostgreSQL timestamps have microsecond precision. Rounding both bounds up
// preserves the original inclusive lower and exclusive upper comparisons.
func ceilPostgresTime(t time.Time) time.Time {
	return t.Add(time.Microsecond - time.Nanosecond).Truncate(time.Microsecond)
}

// RollupDay refreshes a closed UTC day's projections and its enclosing month
// in the caller's read-committed transaction. The month lock precedes the day
// row lock so subsequent statements see any earlier refresh for the month.
func RollupDay(ctx context.Context, tx pgx.Tx, day time.Time) error {
	day = day.UTC().Truncate(24 * time.Hour)
	date := pgtype.Date{Time: day, Valid: true}
	month := pgtype.Date{Time: day.AddDate(0, 0, 1-day.Day()), Valid: true}
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('ai_gateway_usage_rollup:' || to_char($1::date, 'YYYY-MM'), 0))`, month); err != nil {
		return err
	}
	// Claim the day before reading facts. A concurrent writer that marks usage
	// dirty must either be visible to this refresh or mark the day dirty after it.
	tag, err := tx.Exec(ctx, `INSERT INTO ai_gateway_usage_day (utc_day, rolled_at, dirty)
	VALUES ($1, now(), false)
	ON CONFLICT (utc_day) DO UPDATE SET rolled_at = EXCLUDED.rolled_at, dirty = false
	WHERE ai_gateway_usage_day.archived_at IS NULL`, date)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return fmt.Errorf("refresh %s: %w", day.Format(time.DateOnly), ErrArchivedRange)
	}

	if _, err := tx.Exec(ctx, `DELETE FROM ai_gateway_usage_rollup
	WHERE (grain = 'day' AND period_start = $1) OR (grain = 'month' AND period_start = $2)`, date, month); err != nil {
		return err
	}
	end := day.AddDate(0, 0, 1)
	if _, err := tx.Exec(ctx, rollupLiveDaySQL, day, end, pgtype.UUID{}, pgtype.UUID{}, "", "", "", ""); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, rollupLegacyDaySQL, day, end); err != nil {
		return err
	}
	_, err = tx.Exec(ctx, rollupMonthSQL, month)
	return err
}
