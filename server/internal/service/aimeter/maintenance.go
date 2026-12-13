package aimeter

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
)

const (
	OnlineDays                   = 180
	PartitionReviewDailyRequests = 10_000
)

// An operation can start just before midnight and finish after the day has
// been rolled up. Invalidate that day in the same transaction as its facts;
// unmaterialized current-day reads always use live facts.
func invalidateDay(ctx context.Context, tx pgx.Tx, operationID pgtype.UUID) error {
	_, err := tx.Exec(ctx, `INSERT INTO ai_gateway_usage_day(utc_day,dirty)
 SELECT (accepted_at AT TIME ZONE 'UTC')::date,true FROM ai_gateway_operation
 WHERE id=$1 AND accepted_at < date_trunc('day',clock_timestamp(),'UTC')
 ON CONFLICT(utc_day) DO UPDATE SET dirty=true
 WHERE NOT ai_gateway_usage_day.dirty AND ai_gateway_usage_day.archived_at IS NULL`, operationID)
	return err
}

type MaintenanceStats struct {
	Stale              int64 `json:"stale"`
	Days               int   `json:"days"`
	Requests7d         int64 `json:"requests_7d"`
	ReviewPartitioning bool  `json:"review_partitioning"`
}

func (s Store) Refresh(ctx context.Context, day, now time.Time) error {
	if !day.Before(now.UTC().Truncate(24*time.Hour)) || day.IsZero() {
		return errors.New("only closed UTC days can be projected")
	}
	return pgx.BeginFunc(ctx, s.Tx, func(tx pgx.Tx) error { return RollupDay(ctx, tx, day) })
}

// Recover abandons stale writers, never their evidence or idempotency keys.
// Unknown outcomes need reconciliation, not another provider invocation.
func (s Store) Recover(ctx context.Context, now time.Time) (int64, error) {
	if now.IsZero() {
		return 0, errors.New("missing recovery timestamp")
	}
	var n int64
	err := pgx.BeginFunc(ctx, s.Tx, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `WITH orphaned AS (
 SELECT o.id FROM ai_gateway_operation o
 WHERE o.accepted_at<$1 AND (o.status='in_progress' OR EXISTS(
  SELECT 1 FROM ai_gateway_attempt a WHERE a.operation_id=o.id AND a.status='pending' AND a.started_at<$1))
 ORDER BY o.accepted_at LIMIT 200 FOR UPDATE OF o SKIP LOCKED
 ), abandoned AS (
 UPDATE ai_gateway_operation o SET status='unknown',delivery='unknown',finished_at=now()
 FROM orphaned r WHERE o.id=r.id AND o.status='in_progress' RETURNING o.id
 ), attempts AS (
 UPDATE ai_gateway_attempt a SET status='unknown',finished_at=now()
 FROM orphaned r WHERE a.operation_id=r.id AND a.status='pending' AND a.started_at<$1 RETURNING a.operation_id
 )
 SELECT id FROM abandoned UNION SELECT operation_id FROM attempts`, now.Add(-30*time.Minute))
		if err != nil {
			return err
		}
		ids, err := pgx.CollectRows(rows, pgx.RowTo[pgtype.UUID])
		if err != nil {
			return err
		}
		for _, id := range ids {
			if err := invalidateDay(ctx, tx, id); err != nil {
				return err
			}
		}
		n = int64(len(ids))
		return nil
	})
	return n, err
}

func reviewPartitioning(weekly int64) bool { return weekly >= 7*PartitionReviewDailyRequests }

// Maintain repairs a bounded number of closed days per run. Readiness for
// partitioning is advisory only, based on seven complete days including zeros.
func (s Store) Maintain(ctx context.Context, now time.Time) (MaintenanceStats, error) {
	var stats MaintenanceStats
	today := now.UTC().Truncate(24 * time.Hour)
	var err error
	stats.Stale, err = s.Recover(ctx, now)
	if err != nil {
		return stats, err
	}
	err = s.QueryRow(ctx, `SELECT count(*) FROM ai_gateway_operation
 WHERE accepted_at >= $1 AND accepted_at < $2`, today.AddDate(0, 0, -7), today).Scan(&stats.Requests7d)
	if err != nil {
		return stats, err
	}
	stats.ReviewPartitioning = reviewPartitioning(stats.Requests7d)
	rows, err := s.Query(ctx, `WITH first_day AS (
 SELECT least((SELECT min(accepted_at) FROM ai_gateway_operation),
   (SELECT min(created_at) FROM ai_gateway_usage_log WHERE service_type IN ('llm','embedding','search','image')),
   (SELECT min(utc_day)::timestamp AT TIME ZONE 'UTC' FROM ai_gateway_usage_day WHERE dirty)) AS instant
 ), days AS (
 SELECT $1::date - i AS d FROM first_day,generate_series(1,$1::date-(instant AT TIME ZONE 'UTC')::date) i
 )
 SELECT days.d FROM days LEFT JOIN ai_gateway_usage_day u ON u.utc_day=days.d
 WHERE u.utc_day IS NULL OR (u.dirty AND u.archived_at IS NULL)
 ORDER BY coalesce(u.dirty,false) DESC, days.d DESC LIMIT 8`, pgtype.Date{Time: today, Valid: true})
	if err != nil {
		return stats, err
	}
	days, err := pgx.CollectRows(rows, pgx.RowTo[pgtype.Date])
	if err != nil {
		return stats, err
	}
	for _, d := range days {
		if err = s.Refresh(ctx, d.Time, now); err != nil && !errors.Is(err, ErrArchivedRange) {
			return stats, err
		}
		stats.Days++
	}
	return stats, nil
}

// ArchiveNext is opt-in. Process at most one populated day per run, never
// create a missing destination (for instance after a backup volume unmounts),
// and do not automatically migrate history that predates the new ledger.
func (s Store) ArchiveNext(ctx context.Context, dir string, now time.Time) (*ArchiveStats, error) {
	if dir == "" {
		return nil, nil
	}
	if err := archiveDirectory(dir, false); err != nil {
		return nil, err
	}
	day, err := s.retentionCandidate(ctx, now)
	if err != nil || day.IsZero() {
		return nil, err
	}
	exported, err := s.ArchiveDay(ctx, dir, day, now, false)
	if err != nil {
		return nil, err
	}
	// ArchiveDay reopens and verifies the exact file against fresh online
	// data before removal, independently of the first verification.
	pruned, err := s.archiveDay(ctx, dir, day, now, true, &exported)
	if err != nil {
		return nil, err
	}
	return &pruned, nil
}

func (s Store) retentionCandidate(ctx context.Context, now time.Time) (time.Time, error) {
	cutoff := archiveDate(now.UTC().Truncate(24*time.Hour).AddDate(0, 0, -OnlineDays))
	var day pgtype.Date
	err := s.QueryRow(ctx, `SELECT d.utc_day FROM ai_gateway_usage_day d
 WHERE d.utc_day<$1 AND NOT d.dirty AND d.archived_at IS NULL
 AND EXISTS (SELECT 1 FROM ai_gateway_usage_rollup r
    WHERE r.grain='day' AND r.period_start=d.utc_day AND r.scope='user')
 AND NOT EXISTS (SELECT 1 FROM ai_gateway_usage_rollup r
    WHERE r.grain='day' AND r.period_start=d.utc_day AND r.pending_count>0)
 ORDER BY d.utc_day LIMIT 1`, cutoff).Scan(&day)
	if errors.Is(err, pgx.ErrNoRows) {
		return time.Time{}, nil
	}
	if err != nil {
		return time.Time{}, err
	}
	return day.Time, nil
}
