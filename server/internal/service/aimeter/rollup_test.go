package aimeter

import (
	"context"
	"encoding/binary"
	"errors"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
)

func rollupFixture(t *testing.T) (context.Context, pgx.Tx, time.Time, pgtype.UUID, pgtype.UUID) {
	t.Helper()
	dsn := os.Getenv("DATABASE_URL")
	if dsn == "" {
		t.Skip("DATABASE_URL not set")
	}
	config, err := pgx.ParseConfig(dsn)
	if err != nil || config.Database != "multica_test" {
		t.Fatal("rollup fixture requires the isolated multica_test database")
	}
	ctx := context.Background()
	conn, err := pgx.ConnectConfig(ctx, config)
	if err != nil {
		t.Fatal("could not connect to the isolated test database")
	}
	t.Cleanup(func() { _ = conn.Close(ctx) })
	tx, err := conn.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = tx.Rollback(ctx) })
	rollupExec(t, ctx, tx, `SET LOCAL TIME ZONE 'Pacific/Kiritimati'`)
	var user, workspace pgtype.UUID
	if err := tx.QueryRow(ctx, `SELECT gen_random_uuid(), gen_random_uuid()`).Scan(&user, &workspace); err != nil {
		t.Fatal(err)
	}
	month := time.Date(1950, 1, 1, 0, 0, 0, 0, time.UTC).AddDate(0, int(binary.BigEndian.Uint16(user.Bytes[:2]))%720, 0)
	return ctx, tx, month, user, workspace
}

func rollupExec(t *testing.T, ctx context.Context, tx pgx.Tx, query string, args ...any) {
	t.Helper()
	if _, err := tx.Exec(ctx, query, args...); err != nil {
		t.Fatal(err)
	}
}

func rollupOperation(t *testing.T, ctx context.Context, tx pgx.Tx, user, workspace pgtype.UUID, at time.Time, status, delivery, model string) pgtype.UUID {
	t.Helper()
	var id pgtype.UUID
	if err := tx.QueryRow(ctx, `INSERT INTO ai_gateway_operation
	(user_id, workspace_id, attribution, scene, service_type, action, requested_model, accepted_at, status, delivery, model)
	VALUES ($1, $2, 'workspace', 'fixture', 'llm', 'chat', 'requested', $3, $4, $5, $6) RETURNING id`,
		user, workspace, at, status, delivery, model).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

func rollupSnapshot(t *testing.T, ctx context.Context, tx pgx.Tx, operation, subject pgtype.UUID, revision int, quality string, total *int64, unit, amount string) {
	t.Helper()
	if err := insertSnapshot(ctx, tx, operation, subject, revision, Values{
		Quality: quality, TotalTokens: total, ProviderUnit: unit, ProviderAmount: amount,
	}, "fixture", []byte{byte(revision)}, pgtype.UUID{}); err != nil {
		t.Fatal(err)
	}
}

func rollupSummary(t *testing.T, ctx context.Context, tx pgx.Tx, req SummaryQuery) []Bucket {
	t.Helper()
	buckets, err := Summary(ctx, tx, req)
	if err != nil {
		t.Fatal(err)
	}
	return buckets
}

func rollupRefresh(t *testing.T, ctx context.Context, tx pgx.Tx, day time.Time) {
	t.Helper()
	if err := RollupDay(ctx, tx, day); err != nil {
		t.Fatal(err)
	}
}

func TestRollupProjections(t *testing.T) {
	ctx, tx, day, user, workspace := rollupFixture(t)
	end := day.AddDate(0, 0, 1)
	first := rollupOperation(t, ctx, tx, user, workspace, day, "completed", "complete", "actual")
	rollupSnapshot(t, ctx, tx, first, first, 1, "reported", Count(50), "credit", "92")
	rollupSnapshot(t, ctx, tx, first, first, 2, "reported", Count(8), "credit", "99")
	rollupSnapshot(t, ctx, tx, first, first, 3, "reported", Count(8), "credit", "99")
	zero := rollupOperation(t, ctx, tx, user, workspace, end.Add(-time.Minute), "completed", "complete", "zero")
	rollupSnapshot(t, ctx, tx, zero, zero, 1, "derived", Count(0), "", "")
	conflict := rollupOperation(t, ctx, tx, user, workspace, day, "completed", "complete", "")
	rollupSnapshot(t, ctx, tx, conflict, conflict, 1, "reported", Count(20), "", "")
	rollupSnapshot(t, ctx, tx, conflict, conflict, 2, "conflict", Count(21), "", "")
	partial := rollupOperation(t, ctx, tx, user, workspace, day, "completed", "complete", "")
	rollupSnapshot(t, ctx, tx, partial, partial, 1, "partial", Count(9), "", "")
	rollupOperation(t, ctx, tx, user, workspace, day, "failed", "not_started", "actual")
	interrupted := rollupOperation(t, ctx, tx, user, workspace, day, "completed", "interrupted", "actual")
	rollupSnapshot(t, ctx, tx, interrupted, interrupted, 1, "reported", Count(200), "", "")
	outOfRange := rollupOperation(t, ctx, tx, user, workspace, end, "completed", "complete", "actual")
	rollupSnapshot(t, ctx, tx, outOfRange, outOfRange, 1, "reported", Count(1000), "", "")
	rollupExec(t, ctx, tx, `INSERT INTO ai_gateway_operation
	(user_id, workspace_id, attribution, scene, service_type, action, accepted_at)
	VALUES (gen_random_uuid(), $1, 'workspace', 'fixture', 'llm', 'chat', $2),
	       ($3, gen_random_uuid(), 'workspace', 'fixture', 'llm', 'chat', $2),
	       ($3, NULL, 'personal', 'fixture', 'llm', 'chat', $2)`, workspace, day, user)

	for i, attempt := range []struct {
		provider, status, quality, unit, amount string
		tokens                                  int
	}{
		{"one", "failed", "partial", "credit", "12345678901234567890.000000000001", 3},
		{"one", "completed", "reported", "credit", "0.000000000009", 4},
		{"one", "interrupted", "reported", "image", "0", 5},
		{"two", "completed", "reported", "credit", "0.6", 6},
		{"one", "unknown", "missing", "", "", 0},
		{"one", "not_sent", "reported", "credit", "50", 50},
		{"one", "pending", "reported", "credit", "60", 60},
	} {
		var id pgtype.UUID
		if err := tx.QueryRow(ctx, `INSERT INTO ai_gateway_attempt
		(operation_id, route_no, part_no, provider, protocol, routed_model, started_at, status)
		VALUES ($1, $2, 1, $3, 'fixture', 'routed', $4, $5) RETURNING id`,
			first, i+1, attempt.provider, end, attempt.status).Scan(&id); err != nil {
			t.Fatal(err)
		}
		rollupSnapshot(t, ctx, tx, first, id, 1, attempt.quality, Count(attempt.tokens), attempt.unit, attempt.amount)
		// A snapshot bearing the same subject but a different operation cannot be used.
		rollupSnapshot(t, ctx, tx, zero, id, 2, "reported", Count(1000), "", "")
	}

	filter := Filter{UserID: user, WorkspaceID: workspace, From: day, To: end}
	for _, materialized := range []bool{false, true} {
		if materialized {
			rollupRefresh(t, ctx, tx, day)
			rollupRefresh(t, ctx, tx, day)
		}
		req := SummaryQuery{Filter: filter, Scope: "user", Grain: "day", GroupBy: []string{"user_id", "workspace_id", "scene", "model", "service_type"}}
		buckets := rollupSummary(t, ctx, tx, req)
		if len(buckets) != 3 {
			t.Fatalf("materialized=%t: got %d user buckets, want 3", materialized, len(buckets))
		}
		for _, b := range buckets {
			if b.PeriodStart == nil || *b.PeriodStart != day || b.UserID == nil || *b.UserID != user.String() ||
				b.WorkspaceID == nil || *b.WorkspaceID != workspace.String() || b.Scene == nil || *b.Scene != "fixture" ||
				b.ServiceType == nil || *b.ServiceType != "llm" || b.Action != nil || b.Provider != nil ||
				b.ProviderUnit != nil || b.ProviderAmount != nil || b.InputTokens != nil || b.Model == nil {
				t.Fatalf("unexpected user dimensions or metrics: %+v", b)
			}
			switch *b.Model {
			case "actual":
				if b.RequestCount != 3 || b.CompletedCount != 1 || b.FailedCount != 1 || b.InterruptedCount != 1 ||
					b.PendingCount != 1 || b.TotalTokens == nil || *b.TotalTokens != 8 {
					t.Fatalf("unexpected actual-model totals: %+v", b)
				}
			case "requested":
				if b.RequestCount != 2 || b.CompletedCount != 2 || b.PendingCount != 2 || b.TotalTokens != nil {
					t.Fatalf("unexpected unknown totals: %+v", b)
				}
			case "zero":
				if b.RequestCount != 1 || b.PendingCount != 0 || b.TotalTokens == nil || *b.TotalTokens != 0 {
					t.Fatalf("unexpected zero totals: %+v", b)
				}
			default:
				t.Fatalf("unexpected model %q", *b.Model)
			}
		}
		userOnly, workspaceOnly := req, req
		userOnly.WorkspaceID, workspaceOnly.UserID = pgtype.UUID{}, pgtype.UUID{}
		userOnly.Grain, workspaceOnly.Grain = "total", "total"
		userOnly.GroupBy, workspaceOnly.GroupBy = nil, nil
		if got := rollupSummary(t, ctx, tx, userOnly); len(got) != 1 || got[0].RequestCount != 8 {
			t.Fatalf("unexpected user-only totals: %+v", got)
		}
		if got := rollupSummary(t, ctx, tx, workspaceOnly); len(got) != 1 || got[0].RequestCount != 7 {
			t.Fatalf("unexpected workspace-only totals: %+v", got)
		}

		req.Scope, req.Grain, req.GroupBy = "upstream", "total", nil
		req.Scene, req.Service, req.Model = "fixture", "llm", "routed"
		buckets = rollupSummary(t, ctx, tx, req)
		if len(buckets) != 4 {
			t.Fatalf("materialized=%t: got %d upstream buckets, want 4", materialized, len(buckets))
		}
		credit := buckets[0]
		if credit.Provider == nil || *credit.Provider != "one" || credit.ProviderUnit == nil || *credit.ProviderUnit != "credit" ||
			credit.ProviderAmount == nil || *credit.ProviderAmount != "12345678901234567890.000000000010" ||
			credit.RequestCount != 2 || credit.FailedCount != 1 || credit.CompletedCount != 1 || credit.PendingCount != 1 ||
			credit.TotalTokens == nil || *credit.TotalTokens != 4 || credit.PeriodStart != nil || credit.Model != nil {
			t.Fatalf("unexpected supplier credit totals: %+v", credit)
		}
		image, otherCredit, unknown := buckets[1], buckets[2], buckets[3]
		if image.ProviderUnit == nil || *image.ProviderUnit != "image" || image.ProviderAmount == nil || *image.ProviderAmount != "0" ||
			image.InterruptedCount != 1 || otherCredit.Provider == nil || *otherCredit.Provider != "two" ||
			otherCredit.ProviderAmount == nil || *otherCredit.ProviderAmount != "0.6" ||
			unknown.ProviderUnit != nil || unknown.ProviderAmount != nil || unknown.TotalTokens != nil || unknown.PendingCount != 1 {
			t.Fatalf("unexpected remaining supplier totals: %+v", buckets[1:])
		}
		req.GroupBy = []string{"provider"}
		buckets = rollupSummary(t, ctx, tx, req)
		if len(buckets) != 4 || buckets[2].Provider == nil || *buckets[2].Provider != "one" || buckets[2].ProviderUnit != nil {
			t.Fatalf("unexpected explicit provider grouping: %+v", buckets)
		}
	}
}

func TestRollupCoverage(t *testing.T) {
	ctx, tx, month, user, workspace := rollupFixture(t)
	monthEnd := month.AddDate(0, 1, 0)
	day2 := month.AddDate(0, 0, 1)
	first := rollupOperation(t, ctx, tx, user, workspace, month.Add(12*time.Hour), "completed", "complete", "fixture")
	second := rollupOperation(t, ctx, tx, user, workspace, day2.Add(time.Hour), "completed", "complete", "fixture")
	rollupSnapshot(t, ctx, tx, first, first, 1, "reported", Count(4), "", "")
	rollupSnapshot(t, ctx, tx, second, second, 1, "reported", Count(9), "", "")
	for _, service := range []string{"llm", "embedding", "search", "image", "asr", "tts"} {
		rollupExec(t, ctx, tx, `INSERT INTO ai_gateway_usage_log
		(user_id, service_type, model, prompt_tokens, completion_tokens, total_tokens, search_count, status_code, created_at)
		VALUES ($1, $2, 'fixture', 11, 2, 13, 3, 200, $3), ($1, $2, 'fixture', 4, 1, 5, 2, 200, $4)`,
			user, service, month.Add(12*time.Hour), month.Add(23*time.Hour))
	}
	rollupRefresh(t, ctx, tx, month)
	for day := day2.AddDate(0, 0, 1); day.Before(monthEnd); day = day.AddDate(0, 0, 1) {
		rollupExec(t, ctx, tx, `INSERT INTO ai_gateway_usage_day (utc_day) VALUES ($1)`, pgtype.Date{Time: day, Valid: true})
	}

	var services, requests, input, output, total, calls int64
	var last time.Time
	if err := tx.QueryRow(ctx, `SELECT count(*), sum(request_count)::bigint, sum(input_tokens)::bigint,
	       sum(output_tokens)::bigint, sum(total_tokens)::bigint, sum(search_calls)::bigint, max(last_used_at)
	FROM ai_gateway_usage_rollup WHERE grain = 'day' AND scope = 'legacy' AND period_start = $1 AND user_id = $2`,
		pgtype.Date{Time: month, Valid: true}, user).Scan(&services, &requests, &input, &output, &total, &calls, &last); err != nil {
		t.Fatal(err)
	}
	if services != 4 || requests != 8 || input != 60 || output != 12 || total != 72 || calls != 20 || !last.Equal(month.Add(23*time.Hour)) {
		t.Fatalf("unexpected legacy projection: %d %d %d %d %d %d %v", services, requests, input, output, total, calls, last)
	}

	monthDate := pgtype.Date{Time: month, Valid: true}
	rollupExec(t, ctx, tx, `UPDATE ai_gateway_usage_day SET archived_at = now(), archive_digest = '\x01', archive_counts = '{}' WHERE utc_day = $1`, monthDate)
	rollupExec(t, ctx, tx, `DELETE FROM ai_gateway_measurement WHERE operation_id = $1`, first)
	rollupExec(t, ctx, tx, `DELETE FROM ai_gateway_operation WHERE id = $1`, first)
	rollupExec(t, ctx, tx, `DELETE FROM ai_gateway_usage_log WHERE user_id = $1 AND service_type IN ('llm','embedding','search','image')`, user)
	if err := RollupDay(ctx, tx, month); !errors.Is(err, ErrArchivedRange) {
		t.Fatalf("archived refresh error = %v", err)
	}

	req := SummaryQuery{Filter: Filter{UserID: user, WorkspaceID: workspace, From: month, To: monthEnd}, Scope: "user", Grain: "month"}
	check := func(req SummaryQuery, wantRequests, wantTokens int64, wantPeriod time.Time) {
		t.Helper()
		buckets := rollupSummary(t, ctx, tx, req)
		if len(buckets) != 1 || buckets[0].RequestCount != wantRequests || buckets[0].TotalTokens == nil || *buckets[0].TotalTokens != wantTokens ||
			(buckets[0].PeriodStart == nil && !wantPeriod.IsZero()) || (buckets[0].PeriodStart != nil && *buckets[0].PeriodStart != wantPeriod) {
			t.Fatalf("unexpected %s coverage: %+v", req.Grain, buckets)
		}
	}
	check(req, 2, 13, month) // Clean archived day plus an uncovered live day.
	rollupRefresh(t, ctx, tx, day2)
	rollupRefresh(t, ctx, tx, day2)
	check(req, 2, 13, month) // Whole complete month, including the archived day.
	if err := tx.QueryRow(ctx, `SELECT request_count, total_tokens FROM ai_gateway_usage_rollup
	WHERE grain = 'month' AND scope = 'user' AND period_start = $1 AND user_id = $2`, monthDate, user).Scan(&requests, &total); err != nil {
		t.Fatal(err)
	}
	if requests != 2 || total != 13 {
		t.Fatalf("persisted monthly requests and tokens = %d, %d", requests, total)
	}

	rollupSnapshot(t, ctx, tx, second, second, 2, "reported", Count(12), "", "")
	rollupExec(t, ctx, tx, `UPDATE ai_gateway_usage_day SET dirty = true WHERE utc_day = $1`, pgtype.Date{Time: day2, Valid: true})
	check(req, 2, 16, month) // Stale month and dirty day fall back to live facts.
	rollupRefresh(t, ctx, tx, day2)
	check(req, 2, 16, month)
	adjacent := rollupOperation(t, ctx, tx, user, workspace, monthEnd, "completed", "complete", "fixture")
	rollupSnapshot(t, ctx, tx, adjacent, adjacent, 1, "reported", Count(7), "", "")
	acrossMonths := req
	acrossMonths.Grain, acrossMonths.To = "total", monthEnd.Add(time.Hour)
	check(acrossMonths, 3, 23, time.Time{})

	dayReq := req
	dayReq.Grain = "day"
	days := rollupSummary(t, ctx, tx, dayReq)
	if len(days) != 2 || days[0].PeriodStart == nil || *days[0].PeriodStart != month || days[1].PeriodStart == nil || *days[1].PeriodStart != day2 {
		t.Fatalf("unexpected day buckets: %+v", days)
	}

	partial := req
	partial.Grain, partial.From, partial.To = "total", day2.Add(time.Hour), day2.Add(2*time.Hour)
	check(partial, 1, 12, time.Time{})
	partial.From, partial.To = day2, day2.Add(time.Hour)
	if buckets := rollupSummary(t, ctx, tx, partial); len(buckets) != 0 {
		t.Fatalf("exclusive upper edge returned buckets: %+v", buckets)
	}
	partial.To = partial.To.Add(time.Nanosecond)
	check(partial, 1, 12, time.Time{})
	partial.From, partial.To = partial.To, partial.To.Add(time.Hour)
	if buckets := rollupSummary(t, ctx, tx, partial); len(buckets) != 0 {
		t.Fatalf("fractional lower edge returned buckets: %+v", buckets)
	}
	partial.From = month.Add(time.Hour)
	if _, err := Summary(ctx, tx, partial); !errors.Is(err, ErrArchivedRange) {
		t.Fatalf("partial archived query error = %v", err)
	}
	partial.From, partial.To = month, day2.Add(-time.Nanosecond)
	if _, err := Summary(ctx, tx, partial); !errors.Is(err, ErrArchivedRange) {
		t.Fatalf("fractional archived query error = %v", err)
	}
}

func TestRollupValidation(t *testing.T) {
	from := time.Date(2000, 1, 1, 0, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		scope, grain, group, service string
		to                           time.Time
	}{
		{"legacy", "day", "model", "llm", from.Add(time.Hour)},
		{"upstream", "hour", "model", "llm", from.Add(time.Hour)},
		{"upstream", "day", "provider_unit", "llm", from.Add(time.Hour)},
		{"user", "day", "provider", "llm", from.Add(time.Hour)},
		{"user", "day", "model", "asr", from.Add(time.Hour)},
		{"user", "day", "model", "llm", from},
		{"user", "day", "model", "llm", from.Add(365*24*time.Hour + time.Second)},
	} {
		_, err := Summary(context.Background(), nil, SummaryQuery{
			Filter: Filter{From: from, To: tc.to, Service: tc.service}, Scope: tc.scope, Grain: tc.grain, GroupBy: []string{tc.group},
		})
		if err == nil {
			t.Fatalf("accepted unsupported summary request: %+v", tc)
		}
	}
}
