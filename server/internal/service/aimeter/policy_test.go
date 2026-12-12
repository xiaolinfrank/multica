package aimeter

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
)

type testUsagePolicy struct{ deny bool }

func (p testUsagePolicy) Reserve(ctx context.Context, tx pgx.Tx, id pgtype.UUID) error {
	if _, err := tx.Exec(ctx, "INSERT INTO policy_events VALUES ($1,0)", id); err != nil {
		return err
	}
	if p.deny {
		return ErrQuotaExceeded
	}
	return nil
}

func (p testUsagePolicy) Reconcile(ctx context.Context, tx pgx.Tx, id pgtype.UUID, rev int) error {
	tag, err := tx.Exec(ctx, `INSERT INTO policy_events
 SELECT operation_id,revision FROM ai_gateway_measurement WHERE subject_id=$1 AND revision=$2`, id, rev)
	if err == nil && tag.RowsAffected() != 1 {
		return errors.New("measurement not visible in the transaction")
	}
	return err
}

func TestMeteringPolicyAtomicity(t *testing.T) {
	ctx, tx, s, _, user := maintenanceFixture(t)
	rollupExec(t, ctx, tx, "CREATE TEMP TABLE policy_events (op uuid,rev integer,PRIMARY KEY(op,rev)) ON COMMIT DROP")
	key := "test-signing-key-1111111111111111111"
	rotated := "test-signing-key-2222222222222222222"
	req := Request{UserID: user, Service: "llm", Action: "responses", Scene: "direct", Attribution: "personal", AcceptedAt: time.Now(), Strict: true}
	sign := func(primary, secondary string) {
		t.Helper()
		if err := req.BindKey("one-request", primary, secondary, "application/json", []byte(`{"input":"test"}`)); err != nil {
			t.Fatal(err)
		}
	}
	sign(key, rotated)
	s.Policy = testUsagePolicy{deny: true}
	if op, _, err := s.Start(ctx, req); !errors.Is(err, ErrQuotaExceeded) || op != nil {
		t.Fatalf("denied: %v %v", op, err)
	}
	if rc, err := s.Lookup(ctx, req); err != nil || rc != nil {
		t.Fatalf("denied receipt survived: %v %v", rc, err)
	}
	s.Policy = testUsagePolicy{}
	op, _, err := s.Start(ctx, req)
	if err != nil || op == nil {
		t.Fatalf("first claim: %v", err)
	}
	r := Outcome{Result: Result{Model: "model", Code: 200, Status: "completed", Values: Values{Quality: "reported", TotalTokens: Count(20)}}, Delivery: "complete", SelectedRoute: 1}
	op.Finish(r)
	op.Finish(r)
	sign(rotated, key)
	if repeat, rc, err := s.Start(ctx, req); err != nil || repeat != nil || rc == nil || rc.ID != op.ID || rc.Conflict {
		t.Fatalf("invalid rotation replay: %v %v", rc, err)
	}
	c := Correction{OperationID: op.ID, SubjectID: op.ID, OperatorID: user, Expected: 1, EvidenceID: "receipt", Values: Values{Quality: "reported", TotalTokens: Count(12)}}
	for range 2 {
		if _, err = s.Correct(ctx, c); err != nil {
			t.Fatal(err)
		}
	}
	var n int
	if err = tx.QueryRow(ctx, "SELECT count(*) FROM policy_events").Scan(&n); err != nil || n != 3 {
		t.Fatalf("reserve/settlement/adjustment got %d %v", n, err)
	}
}
