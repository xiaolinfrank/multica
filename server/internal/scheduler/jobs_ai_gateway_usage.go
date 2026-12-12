package scheduler

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/multica-ai/multica/server/internal/service/aimeter"
)

// GatewayUsageJob reconciles metadata and refreshes rollups. Online removal
// is disabled unless an operator explicitly enables verified retention.
func GatewayUsageJob(pool *pgxpool.Pool, verifiedDir string) JobSpec {
	return JobSpec{
		Name: "rollup_ai_gateway_usage", Cadence: time.Hour, ScheduleDelay: 5 * time.Minute,
		CatchUpMode: CatchUpLatestOnly, CatchUpWindow: 24 * time.Hour,
		RunTimeout: 5 * time.Minute, StaleTimeout: 10 * time.Minute, HeartbeatInterval: 30 * time.Second,
		MaxAttempts: 3, RetryBackoff: []time.Duration{time.Minute, 5 * time.Minute, 15 * time.Minute},
		Scopes: StaticScopes(ScopeGlobal),
		Handler: func(ctx context.Context, in HandlerInput) (HandlerResult, error) {
			var now time.Time
			if err := pool.QueryRow(ctx, "SELECT now()").Scan(&now); err != nil {
				return HandlerResult{}, err
			}
			s := aimeter.Store{DBTX: pool, Tx: pool}
			stats, err := s.Maintain(ctx, now)
			if err != nil {
				return HandlerResult{}, err
			}
			if in.Heartbeat != nil {
				if err := in.Heartbeat(ctx); err != nil {
					return HandlerResult{}, err
				}
			}
			archived, err := s.ArchiveNext(ctx, verifiedDir, now)
			if err != nil {
				return HandlerResult{}, err
			}
			result := map[string]any{
				"stale": stats.Stale, "requests_7d": stats.Requests7d, "review_partitioning": stats.ReviewPartitioning,
			}
			if archived != nil {
				result["archived_day"] = archived.Day
			}
			return HandlerResult{RowsAffected: int64(stats.Days), Result: result}, nil
		},
	}
}
