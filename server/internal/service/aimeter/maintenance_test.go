package aimeter

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
)

// Maintenance intentionally scans all users. Shadow its inputs on this
// transaction's connection so unrelated fixtures can never be changed.
func maintenanceFixture(t *testing.T) (context.Context, pgx.Tx, Store, time.Time, pgtype.UUID) {
	t.Helper()
	ctx, tx, _, user, _ := rollupFixture(t)
	for _, table := range []string{"ai_gateway_operation", "ai_gateway_attempt", "ai_gateway_measurement", "ai_gateway_usage_log", "ai_gateway_usage_rollup", "ai_gateway_usage_day"} {
		rollupExec(t, ctx, tx, "CREATE TEMP TABLE "+table+" (LIKE public."+table+" INCLUDING ALL) ON COMMIT DROP")
	}
	return ctx, tx, Store{DBTX: tx, Tx: tx}, time.Date(2024, 3, 1, 0, 0, 0, 0, time.UTC), user
}

func TestMeteringMaintenanceRecoveryAndPartitionReview(t *testing.T) {
	if reviewPartitioning(69999) || !reviewPartitioning(70000) {
		t.Fatal("partition review must use seven complete UTC days")
	}
	ctx, tx, s, today, user := maintenanceFixture(t)
	at := today.Add(-time.Hour)
	req := Request{UserID: user, Service: "llm", Action: "responses", Scene: "unknown", Attribution: "personal", AcceptedAt: at, Strict: true}
	if err := req.BindKey("retry", "example-usage-secret-with-32-bytes", "", "application/json", []byte(`{"model":"example"}`)); err != nil {
		t.Fatal(err)
	}
	op, _, err := s.Start(ctx, req)
	if err != nil {
		t.Fatal(err)
	}
	// A fresh provider dispatch cannot have existed before the day being tested.
	rollupExec(t, ctx, tx, `INSERT INTO ai_gateway_attempt(operation_id,route_no,part_no,provider,protocol,started_at)
 VALUES ($1,1,0,'demo','llm',$2)`, op.ID, at)
	stats, err := s.Maintain(ctx, today)
	if err != nil || stats.Stale != 1 || stats.Days != 1 || stats.Requests7d != 1 || stats.ReviewPartitioning {
		t.Fatalf("first maintenance run: %+v %v", stats, err)
	}
	prior, err := s.Lookup(ctx, req)
	if err != nil || prior == nil || prior.ID != op.ID || prior.Status != "unknown" {
		t.Fatalf("expected retained unknown receipt, got %#v (%v)", prior, err)
	}
	var status string
	if err = tx.QueryRow(ctx, "SELECT status FROM ai_gateway_attempt WHERE operation_id=$1", op.ID).Scan(&status); err != nil || status != "unknown" {
		t.Fatalf("attempt: %s %v", status, err)
	}
	stats, err = s.Maintain(ctx, today)
	if err != nil || stats.Stale != 0 || stats.Days != 0 {
		t.Fatalf("maintenance not idempotent: %+v %v", stats, err)
	}
	if err = s.Refresh(ctx, today, today); err == nil {
		t.Fatal("rolled up an open day")
	}
}

func TestMeteringLateEvidenceKeepsDeliveryAndRefreshesOriginalDay(t *testing.T) {
	ctx, tx, s, today, user := maintenanceFixture(t)
	day := today.Add(-24 * time.Hour)
	id := rollupOperation(t, ctx, tx, user, pgtype.UUID{}, day, "interrupted", "interrupted", "a")
	rollupSnapshot(t, ctx, tx, id, id, 1, "unavailable", nil, "", "")
	var attempt pgtype.UUID
	if err := tx.QueryRow(ctx, `INSERT INTO ai_gateway_attempt(operation_id,route_no,part_no,provider,protocol,status)
 VALUES ($1,1,0,'provider','chat','interrupted') RETURNING id`, id).Scan(&attempt); err != nil {
		t.Fatal(err)
	}
	rollupSnapshot(t, ctx, tx, id, attempt, 1, "partial", Count(127), "", "")
	rollupRefresh(t, ctx, tx, day)
	q := SummaryQuery{Filter: Filter{UserID: user, From: day, To: today}, Scope: "upstream", Grain: "month"}
	pendingQuery := q
	pendingQuery.Scope = "user"
	if userRows := rollupSummary(t, ctx, tx, pendingQuery); len(userRows) != 1 || userRows[0].PendingCount != 1 || userRows[0].TotalTokens != nil {
		t.Fatalf("interruption without final evidence must remain pending: %+v", userRows)
	}
	before := rollupSummary(t, ctx, tx, q)
	if len(before) != 1 || before[0].TotalTokens != nil || before[0].PendingCount != 1 {
		t.Fatalf("provisional usage in total: %#v", before)
	}
	c := Correction{OperationID: id, SubjectID: attempt, OperatorID: user, Expected: 1, EvidenceID: "late-receipt", Values: Values{Quality: "reported", InputTokens: Count(120), OutputTokens: Count(45), TotalTokens: Count(165)}}
	for range 2 {
		n, err := s.Correct(ctx, c)
		if err != nil || n != 2 {
			t.Fatalf("revision %d: %v", n, err)
		}
	}
	after := rollupSummary(t, ctx, tx, q)
	if len(after) != 1 || after[0].RequestCount != 1 || after[0].PendingCount != 0 || after[0].TotalTokens == nil || *after[0].TotalTokens != 165 {
		t.Fatalf("bad corrected totals: %+v", after)
	}
	q.Scope = "user"
	own := rollupSummary(t, ctx, tx, q)
	if len(own) != 1 || own[0].InterruptedCount != 1 || own[0].CompletedCount != 0 || own[0].PendingCount != 0 || own[0].TotalTokens != nil {
		t.Errorf("changed user delivery: %+v", own)
	}
	c.Values.TotalTokens = Count(200)
	if _, err := s.Correct(ctx, c); !errors.Is(err, ErrInvalidEvidence) {
		t.Errorf("inconsistent totals accepted: %v", err)
	}
	c.Values.InputTokens = Count(155)
	if _, err := s.Correct(ctx, c); !errors.Is(err, ErrRevision) {
		t.Errorf("same proof, different values: %v", err)
	}
	c.EvidenceID = "different-proof"
	if _, err := s.Correct(ctx, c); !errors.Is(err, ErrRevision) {
		t.Errorf("stale revision accepted: %v", err)
	}
	c.SubjectID = id
	if _, err := s.Correct(ctx, c); !errors.Is(err, ErrInvalidEvidence) {
		t.Errorf("interrupted delivery promoted: %v", err)
	}
}

func TestMeteringCorrectionAfterRestore(t *testing.T) {
	f := newArchiveFixture(t)
	f.operation("completed", "complete")
	f.snapshot(f.op, 1, "reported", Count(600))
	f.refresh()
	first := f.requireArchive(false)
	f.requireArchive(true)
	if _, err := f.store.RestoreDay(f.ctx, f.dir, f.day); err != nil {
		t.Fatal(err)
	}
	c := Correction{OperationID: f.op, SubjectID: f.op, OperatorID: f.user, Expected: 1, EvidenceID: "corrected-receipt", Values: Values{Quality: "reported", TotalTokens: Count(620)}}
	for range 2 {
		if rev, err := f.store.Correct(f.ctx, c); rev != 2 || err != nil {
			t.Fatalf("correct restored: %d %v", rev, err)
		}
	}
	f.count(2, `SELECT count(*) FROM ai_gateway_usage_rollup WHERE scope='user' AND user_id=$1 AND total_tokens=620`, f.user)
	if _, err := f.archive(true); err == nil {
		t.Fatal("verified old version was used to prune corrected facts")
	}
	second := f.requireArchive(false)
	if first.Digest == second.Digest {
		t.Fatal("archive hash did not change")
	}
	f.requireArchive(true)
}

func TestMeteringRetentionCandidate(t *testing.T) {
	ctx, tx, s, today, user := maintenanceFixture(t)
	if stats, err := (Store{}).ArchiveNext(ctx, "", today); err != nil || stats != nil {
		t.Fatal("disabled retention touched storage")
	}
	check := func(want time.Time) {
		t.Helper()
		got, err := s.retentionCandidate(ctx, today)
		if err != nil || !got.Equal(want) {
			t.Fatalf("candidate=%v, expected %v: %v", got, want, err)
		}
	}
	for _, age := range []int{180, 181, 182, 183, 184, 185} {
		day := today.AddDate(0, 0, -age)
		if age == 185 {
			rollupExec(t, ctx, tx, `INSERT INTO ai_gateway_usage_log(user_id,service_type,status_code,created_at) VALUES ($1,'llm',200,$2)`, user, day)
		} else {
			id := rollupOperation(t, ctx, tx, user, pgtype.UUID{}, day, "completed", "complete", "test")
			if age != 182 {
				rollupSnapshot(t, ctx, tx, id, id, 1, "reported", Count(1), "", "")
			}
		}
		rollupRefresh(t, ctx, tx, day)
	}
	check(today.AddDate(0, 0, -184))
	rollupExec(t, ctx, tx, "UPDATE ai_gateway_usage_day SET dirty=true WHERE utc_day=$1", archiveDate(today.AddDate(0, 0, -184)))
	check(today.AddDate(0, 0, -183))
	rollupExec(t, ctx, tx, "UPDATE ai_gateway_usage_day SET archived_at=now(),archive_digest=decode('00','hex') WHERE utc_day=$1", archiveDate(today.AddDate(0, 0, -183)))
	check(today.AddDate(0, 0, -181))
	rollupExec(t, ctx, tx, "UPDATE ai_gateway_usage_day SET dirty=true WHERE utc_day=$1", archiveDate(today.AddDate(0, 0, -181)))
	check(time.Time{})
}
