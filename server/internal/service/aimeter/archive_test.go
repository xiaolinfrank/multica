package aimeter

import (
	"context"
	"encoding/binary"
	"errors"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
)

type archiveFixture struct {
	t     *testing.T
	ctx   context.Context
	conn  *pgx.Conn
	store Store
	day   time.Time
	user  pgtype.UUID
	op    pgtype.UUID
	dir   string
}

func newArchiveFixture(t *testing.T) archiveFixture {
	t.Helper()
	dsn := os.Getenv("DATABASE_URL")
	if dsn == "" {
		t.Skip("DATABASE_URL not set")
	}
	config, err := pgx.ParseConfig(dsn)
	if err != nil || config.Database != "multica_test" || !archiveTestLocalHost(config.Host) {
		t.Fatal("archive fixtures require local multica_test")
	}
	for _, fallback := range config.Fallbacks {
		if !archiveTestLocalHost(fallback.Host) {
			t.Fatal("archive fixtures require local multica_test")
		}
	}
	ctx := context.Background()
	conn, err := pgx.ConnectConfig(ctx, config)
	if err != nil {
		t.Fatal("could not connect to local multica_test")
	}
	t.Cleanup(func() { _ = conn.Close(ctx) })
	var pg17 bool
	if err := conn.QueryRow(ctx, `SELECT current_setting('server_version_num')::int / 10000 = 17`).Scan(&pg17); err != nil || !pg17 {
		t.Fatal("archive fixtures require PostgreSQL 17")
	}
	f := archiveFixture{t: t, ctx: ctx, conn: conn, store: Store{DBTX: conn, Tx: conn}, dir: t.TempDir()}
	if err := os.Chmod(f.dir, 0o700); err != nil {
		t.Fatal("could not secure fixture archive directory")
	}
	if err := conn.QueryRow(ctx, `SELECT gen_random_uuid(), gen_random_uuid()`).Scan(&f.user, &f.op); err != nil {
		t.Fatal("could not allocate fixture keys")
	}
	first := int(binary.BigEndian.Uint16(f.user.Bytes[:2])) % 120
	for offset := range 120 {
		month := time.Date(1920, time.January, 1, 0, 0, 0, 0, time.UTC).AddDate(0, (first+offset)%120, 0)
		var reserved bool
		if err := conn.QueryRow(ctx, `SELECT pg_try_advisory_lock(hashtextextended('archive_fixture:' || $1, 0))`, month.Format("2006-01")).Scan(&reserved); err != nil {
			t.Fatal("could not reserve a fixture month")
		}
		if !reserved {
			continue
		}
		end := month.AddDate(0, 1, 0)
		var occupied bool
		err := conn.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM ai_gateway_usage_day WHERE utc_day >= $1 AND utc_day < $2)
			OR EXISTS (SELECT 1 FROM ai_gateway_usage_rollup WHERE period_start >= $1 AND period_start < $2)
			OR EXISTS (SELECT 1 FROM ai_gateway_operation WHERE accepted_at >= $3 AND accepted_at < $4)
			OR EXISTS (SELECT 1 FROM ai_gateway_usage_log WHERE created_at >= $3 AND created_at < $4)`,
			archiveDate(month), archiveDate(end), month, end).Scan(&occupied)
		if err != nil {
			t.Fatal("could not check fixture month")
		}
		if !occupied {
			f.day = month.AddDate(0, 0, 11)
			break
		}
		f.exec(`SELECT pg_advisory_unlock(hashtextextended('archive_fixture:' || $1, 0))`, month.Format("2006-01"))
	}
	if f.day.IsZero() {
		t.Fatal("could not find an unused fixture month")
	}
	t.Cleanup(func() {
		f.exec(`DELETE FROM ai_gateway_measurement WHERE operation_id=$1`, f.op)
		f.exec(`DELETE FROM ai_gateway_attempt WHERE operation_id=$1`, f.op)
		f.exec(`DELETE FROM ai_gateway_operation WHERE id=$1`, f.op)
		f.exec(`DELETE FROM ai_gateway_usage_log WHERE user_id=$1`, f.user)
		f.exec(`DELETE FROM ai_gateway_usage_rollup WHERE user_id=$1`, f.user)
		f.exec(`DELETE FROM ai_gateway_usage_day WHERE utc_day=$1`, archiveDate(f.day))
	})
	return f
}

func archiveTestLocalHost(host string) bool {
	return host == "localhost" || host == "127.0.0.1" || host == "::1"
}

func (f archiveFixture) exec(query string, args ...any) {
	f.t.Helper()
	if _, err := f.conn.Exec(f.ctx, query, args...); err != nil {
		f.t.Fatal(archiveDBError("write fixture", err))
	}
}

func (f archiveFixture) count(want int64, query string, args ...any) {
	f.t.Helper()
	var got int64
	if err := f.conn.QueryRow(f.ctx, query, args...).Scan(&got); err != nil {
		f.t.Fatal(archiveDBError("read fixture count", err))
	}
	if got != want {
		f.t.Errorf("got count %d, want %d", got, want)
	}
}

func (f archiveFixture) operation(status, delivery string) {
	f.t.Helper()
	f.exec(`INSERT INTO ai_gateway_operation (id,user_id,attribution,scene,service_type,action,requested_model,accepted_at,status,delivery)
		VALUES ($1,$2,'personal','fixture','llm','chat','fixture',$3,$4,$5)`, f.op, f.user, f.day.Add(time.Microsecond), status, delivery)
}

func (f archiveFixture) snapshot(subject pgtype.UUID, revision int, quality string, tokens *int64) {
	f.t.Helper()
	f.exec(`INSERT INTO ai_gateway_measurement (operation_id,subject_id,revision,evidence_key,quality,reason,total_tokens)
		VALUES ($1,$2,$3,$4,$5,'fixture',$6)`, f.op, subject, revision, []byte{byte(revision)}, quality, tokens)
}

func (f archiveFixture) refresh() {
	f.t.Helper()
	if err := pgx.BeginFunc(f.ctx, f.conn, func(tx pgx.Tx) error { return RollupDay(f.ctx, tx, f.day) }); err != nil {
		f.t.Fatal(archiveDBError("refresh fixture day", err))
	}
}

func (f archiveFixture) archive(prune bool) (ArchiveStats, error) {
	return f.store.ArchiveDay(f.ctx, f.dir, f.day, f.day.AddDate(0, 0, 181), prune)
}

func (f archiveFixture) requireArchive(prune bool) ArchiveStats {
	f.t.Helper()
	stats, err := f.archive(prune)
	if err != nil {
		f.t.Fatal(err)
	}
	return stats
}

func TestArchiveRoundTrip(t *testing.T) {
	f := newArchiveFixture(t)
	f.exec(`SET TIME ZONE 'Pacific/Kiritimati'`)
	f.operation("completed", "complete")
	f.snapshot(f.op, 1, "partial", Count(99))
	f.snapshot(f.op, 2, "reported", Count(7))
	var attempt pgtype.UUID
	if err := f.conn.QueryRow(f.ctx, `INSERT INTO ai_gateway_attempt (operation_id,route_no,part_no,provider,protocol,started_at,status)
		VALUES ($1,1,1,'fixture','fixture',$2,'failed') RETURNING id`, f.op, f.day.AddDate(0, 0, 1)).Scan(&attempt); err != nil {
		t.Fatal(archiveDBError("create fixture attempt", err))
	}
	f.snapshot(attempt, 1, "unavailable", nil)
	f.exec(`INSERT INTO ai_gateway_attempt (operation_id,route_no,part_no,provider,protocol,status)
		VALUES ($1,2,1,'fixture','fixture','not_sent')`, f.op)
	f.exec(`INSERT INTO ai_gateway_usage_log (user_id,service_type,model,status_code,total_tokens,created_at)
		VALUES ($1,'llm','fixture',200,11,$2),($1,'embedding','fixture',200,12,$2),($1,'search','fixture',200,13,$2),
		($1,'image','fixture',200,14,$2),($1,'asr','fixture',200,1,$2),($1,'tts','fixture',200,2,$2),
		($1,'other','fixture',200,3,$2),($1,'llm','fixture',200,4,$3)`, f.user, f.day, f.day.AddDate(0, 0, 1))
	f.exec(`UPDATE ai_gateway_operation SET legacy_log_id=(SELECT id FROM ai_gateway_usage_log
		WHERE user_id=$1 AND service_type='llm' AND created_at=$2) WHERE id=$3`, f.user, f.day, f.op)
	f.refresh()

	stats := f.requireArchive(false)
	if stats.Counts != (ArchiveCounts{Operations: 1, Attempts: 2, Measurements: 3, Legacy: 4}) || len(stats.Digest) != 64 {
		t.Fatalf("unexpected archive stats: %+v", stats)
	}
	if again := f.requireArchive(false); again != stats {
		t.Fatal("repeat export changed the archive")
	}
	f.count(1, `SELECT count(*) FROM ai_gateway_operation WHERE id=$1`, f.op)
	path := archivePath(f.dir, stats)
	info, err := os.Stat(path)
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatal("expected a mode 0600 archive")
	}
	if pruned := f.requireArchive(true); pruned != stats {
		t.Fatal("prune did not use the verified export")
	}
	if again := f.requireArchive(true); again != stats {
		t.Fatal("repeat prune changed the manifest")
	}
	f.count(0, `SELECT count(*) FROM ai_gateway_operation WHERE id=$1`, f.op)
	f.count(0, `SELECT count(*) FROM ai_gateway_attempt WHERE operation_id=$1`, f.op)
	f.count(0, `SELECT count(*) FROM ai_gateway_measurement WHERE operation_id=$1`, f.op)
	f.count(4, `SELECT count(*) FROM ai_gateway_usage_log WHERE user_id=$1
		AND (service_type IN ('asr','tts','other') OR created_at=$2)`, f.user, f.day.AddDate(0, 0, 1))
	f.count(4, `SELECT count(*) FROM ai_gateway_usage_log WHERE user_id=$1`, f.user)
	f.count(100, `SELECT sum(total_tokens)::bigint FROM ai_gateway_usage_rollup WHERE user_id=$1 AND scope='legacy'`, f.user)
	f.count(1, `SELECT count(*) FROM ai_gateway_usage_day WHERE utc_day=$1 AND archived_at IS NOT NULL AND NOT dirty`, archiveDate(f.day))

	original, err := os.ReadFile(path)
	if err != nil {
		t.Fatal("could not read fixture archive")
	}
	if err := os.WriteFile(path, append(append([]byte(nil), original...), 'x'), 0o600); err != nil {
		t.Fatal("could not corrupt fixture archive")
	}
	if _, err := f.store.RestoreDay(f.ctx, f.dir, f.day); !errors.Is(err, errArchiveFile) {
		t.Fatalf("restore of corrupt file returned %v", err)
	}
	f.count(0, `SELECT count(*) FROM ai_gateway_operation WHERE id=$1`, f.op)
	if err := os.WriteFile(path, original, 0o600); err != nil {
		t.Fatal("could not recover fixture archive")
	}
	f.exec(`UPDATE ai_gateway_usage_rollup SET request_count=request_count+1 WHERE user_id=$1 AND grain='day' AND scope='user'`, f.user)
	if _, err := f.store.RestoreDay(f.ctx, f.dir, f.day); err == nil {
		t.Fatal("restore accepted a mismatched day projection")
	}
	f.count(0, `SELECT count(*) FROM ai_gateway_operation WHERE id=$1`, f.op)
	f.exec(`UPDATE ai_gateway_usage_rollup SET request_count=request_count-1 WHERE user_id=$1 AND grain='day' AND scope='user'`, f.user)
	if restored, err := f.store.RestoreDay(f.ctx, f.dir, f.day); err != nil || restored != stats {
		t.Fatalf("restore returned %+v, %v", restored, err)
	}
	f.count(1, `SELECT count(*) FROM ai_gateway_usage_day WHERE utc_day=$1 AND archived_at IS NULL AND dirty`, archiveDate(f.day))
	if _, err := f.store.RestoreDay(f.ctx, f.dir, f.day); err != nil {
		t.Fatal(err)
	}
	f.count(3, `SELECT count(*) FROM ai_gateway_measurement WHERE operation_id=$1`, f.op)
	f.count(8, `SELECT count(*) FROM ai_gateway_usage_log WHERE user_id=$1`, f.user)
	f.snapshot(f.op, 3, "derived", Count(17))
	f.refresh()
	updated := f.requireArchive(false)
	if updated.Digest == stats.Digest || updated.Counts.Measurements != 4 {
		t.Fatal("corrected day did not retain all revisions in a new archive")
	}
	f.requireArchive(true)
	f.count(34, `SELECT sum(total_tokens)::bigint FROM ai_gateway_usage_rollup WHERE user_id=$1 AND scope='user'`, f.user)
	f.count(100, `SELECT sum(total_tokens)::bigint FROM ai_gateway_usage_rollup WHERE user_id=$1 AND scope='legacy'`, f.user)
}

func TestArchiveRetentionBoundary(t *testing.T) {
	f := newArchiveFixture(t)
	f.refresh()
	now := f.day.AddDate(0, 0, 180).Add(23 * time.Hour)
	for _, day := range []time.Time{f.day, now, now.AddDate(0, 0, 1)} {
		if _, err := f.store.ArchiveDay(f.ctx, f.dir, day, now, false); err == nil {
			t.Fatal("archive accepted a retained or open day")
		}
	}
	if _, err := f.store.ArchiveDay(f.ctx, f.dir, f.day, now.Add(time.Hour), false); err != nil {
		t.Fatal(err)
	}
}

func TestArchiveBlockedAndCorruptPrune(t *testing.T) {
	f := newArchiveFixture(t)
	f.operation("in_progress", "not_started")
	assertPending := func() {
		t.Helper()
		if _, err := f.archive(true); !errors.Is(err, ErrArchivePending) {
			t.Fatalf("expected unresolved day, got %v", err)
		}
	}
	assertPending()
	f.exec(`UPDATE ai_gateway_operation SET status='completed', delivery='complete' WHERE id=$1`, f.op)
	assertPending()
	f.snapshot(f.op, 1, "reported", Count(1))
	f.snapshot(f.op, 2, "conflict", Count(2))
	assertPending()
	f.snapshot(f.op, 3, "unavailable", nil)
	f.exec(`INSERT INTO ai_gateway_attempt (operation_id,route_no,part_no,provider,protocol,status)
		VALUES ($1,1,1,'fixture','fixture','unknown')`, f.op)
	assertPending()
	f.exec(`UPDATE ai_gateway_attempt SET status='not_sent' WHERE operation_id=$1`, f.op)
	f.refresh()
	if _, err := f.archive(true); !errors.Is(err, errArchiveFile) {
		t.Fatalf("prune without export returned %v", err)
	}
	stats := f.requireArchive(false)
	f.exec(`UPDATE ai_gateway_usage_rollup SET request_count=request_count+1 WHERE user_id=$1 AND grain='day' AND scope='user'`, f.user)
	if _, err := f.archive(true); err == nil {
		t.Fatal("prune accepted a stale day projection")
	}
	f.refresh()
	if err := os.WriteFile(archivePath(f.dir, stats), []byte("invalid gzip"), 0o600); err != nil {
		t.Fatal("could not corrupt fixture archive")
	}
	for _, prune := range []bool{false, true} {
		if _, err := f.archive(prune); !errors.Is(err, errArchiveFile) {
			t.Fatalf("archive with corrupt prior export returned %v", err)
		}
	}
	f.count(1, `SELECT count(*) FROM ai_gateway_operation WHERE id=$1`, f.op)
	f.count(3, `SELECT count(*) FROM ai_gateway_measurement WHERE operation_id=$1`, f.op)
}

func TestArchiveRestoreRejectsInaccessibleWorkspace(t *testing.T) {
	f := newArchiveFixture(t)
	f.operation("failed", "not_started")
	f.exec(`UPDATE ai_gateway_operation SET workspace_id=gen_random_uuid(), attribution='workspace' WHERE id=$1`, f.op)
	f.snapshot(f.op, 1, "unavailable", nil)
	f.refresh()
	f.requireArchive(false)
	f.requireArchive(true)
	if _, err := f.store.RestoreDay(f.ctx, f.dir, f.day); err == nil {
		t.Fatal("restored a workspace without access")
	}
	f.count(1, `SELECT count(*) FROM ai_gateway_usage_day WHERE utc_day=$1 AND archived_at IS NOT NULL AND NOT dirty`, archiveDate(f.day))
	f.count(0, `SELECT count(*) FROM ai_gateway_operation WHERE id=$1`, f.op)
}

func TestArchivePruneFencesWriters(t *testing.T) {
	f := newArchiveFixture(t)
	f.operation("completed", "complete")
	f.snapshot(f.op, 1, "reported", Count(5))
	f.refresh()
	f.requireArchive(false)

	writer, err := pgx.ConnectConfig(f.ctx, f.conn.Config())
	if err != nil {
		t.Fatal("could not connect fixture writer")
	}
	defer writer.Close(f.ctx)
	tx, err := writer.Begin(f.ctx)
	if err != nil {
		t.Fatal("could not begin fixture writer")
	}
	defer tx.Rollback(f.ctx)
	if err := insertSnapshot(f.ctx, tx, f.op, f.op, 2, Values{Quality: "reported", TotalTokens: Count(5)}, "fixture", nil, pgtype.UUID{}); err != nil {
		t.Fatal(archiveDBError("write concurrent revision", err))
	}
	if _, err := f.archive(true); err == nil || !strings.Contains(err.Error(), "55P03") {
		t.Fatalf("prune with active writer returned %v", err)
	}
	if err := tx.Commit(f.ctx); err != nil {
		t.Fatal(archiveDBError("commit concurrent revision", err))
	}
	f.count(2, `SELECT count(*) FROM ai_gateway_measurement WHERE operation_id=$1`, f.op)
	if _, err := f.archive(true); !errors.Is(err, errArchiveFile) {
		t.Fatalf("prune with superseded export returned %v", err)
	}
	f.requireArchive(false)
	f.requireArchive(true)
}

func TestArchivePruneProtectsCrossDayLegacyReference(t *testing.T) {
	f := newArchiveFixture(t)
	f.operation("completed", "complete")
	f.snapshot(f.op, 1, "reported", Count(5))
	f.exec(`INSERT INTO ai_gateway_usage_log (user_id,service_type,status_code,total_tokens,created_at)
		VALUES ($1,'llm',200,5,$2)`, f.user, f.day)
	f.exec(`UPDATE ai_gateway_operation SET accepted_at=$2,
		legacy_log_id=(SELECT id FROM ai_gateway_usage_log WHERE user_id=$1) WHERE id=$3`, f.user, f.day.Add(-time.Minute), f.op)
	f.refresh()
	f.requireArchive(false)
	if _, err := f.archive(true); err == nil || !strings.Contains(err.Error(), "incoming cross-day references") {
		t.Fatalf("prune of a referenced legacy row returned %v", err)
	}
	f.count(1, `SELECT count(*) FROM ai_gateway_usage_log WHERE user_id=$1`, f.user)
	f.count(1, `SELECT count(*) FROM ai_gateway_operation WHERE id=$1`, f.op)
}

func TestArchiveVerifiedVersionMustMatchBeforeRemoval(t *testing.T) {
	f := newArchiveFixture(t)
	f.operation("completed", "complete")
	f.snapshot(f.op, 1, "reported", Count(3))
	f.refresh()
	earlier := f.requireArchive(false)
	f.snapshot(f.op, 2, "reported", Count(4))
	f.refresh()
	current := f.requireArchive(false)
	if current.Digest == earlier.Digest {
		t.Fatal("expected distinct contents")
	}
	if _, err := f.store.archiveDay(f.ctx, f.dir, f.day, f.day.AddDate(0, 0, 181), true, &earlier); err == nil {
		t.Fatal("removed a day with a different export receipt")
	}
	f.count(1, "SELECT count(*) FROM ai_gateway_operation WHERE id=$1", f.op)
}
