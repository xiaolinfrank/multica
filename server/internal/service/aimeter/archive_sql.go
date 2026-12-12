package aimeter

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
)

// Version 1 explicitly allowlists the columns in the content-free schema.
// New database columns are excluded until an archive format is defined for them.
var archiveTables = [...]struct {
	name, columns, key, revision, predicate string
}{
	{"ai_gateway_operation", `id,user_id,workspace_id,attribution,scene,service_type,action,requested_model,requested_spec,
		key_digest,payload_digest,accepted_at,finished_at,status,delivery,status_code,selected_route,model,legacy_log_id`,
		"id", "0", "accepted_at >= $1 AND accepted_at < $2"},
	{"ai_gateway_attempt", `id,operation_id,route_no,part_no,try_no,provider,protocol,routed_model,spec,started_at,
		finished_at,status,status_code,model,latency_ms,receipt_digest`, "id", "0", "operation_id IN (SELECT id FROM day_ops)"},
	{"ai_gateway_measurement", `operation_id,subject_id,revision,evidence_key,quality,reason,recorded_at,operator_id,schema_version,
		input_tokens,output_tokens,total_tokens,cache_read_tokens,cache_write_tokens,reasoning_tokens,search_calls,result_count,
		tool_search_calls,image_calls,requested_images,generated_images,returned_images,provider_unit,provider_amount`,
		"subject_id", "revision", "operation_id IN (SELECT id FROM day_ops)"},
	{"ai_gateway_usage_log", `id,user_id,service_type,model,prompt_tokens,completion_tokens,total_tokens,search_count,status_code,
		latency_ms,created_at,audio_ms,text_chars`, "id", "0", `created_at >= $1 AND created_at < $2
		AND service_type IN ('llm','embedding','search','image')`},
}

func archiveSchema(replay bool) string {
	if replay {
		return "pg_temp."
	}
	return "public."
}

func archiveDayOps(schema string) string {
	return `WITH day_ops AS MATERIALIZED (
		SELECT id, status, delivery, legacy_log_id FROM ` + schema + `ai_gateway_operation
		WHERE accepted_at >= $1::timestamptz AND accepted_at < $2::timestamptz
	) `
}

func archiveRowsSQL(replay bool) string {
	schema := archiveSchema(replay)
	var queries []string
	for kind, table := range archiveTables {
		queries = append(queries, `SELECT `+string(rune('0'+kind))+` AS kind, row.`+table.key+` AS key, `+table.revision+` AS revision,
			to_jsonb(row)::text COLLATE "C" AS payload FROM (SELECT `+table.columns+` FROM `+schema+table.name+` WHERE `+table.predicate+`) row`)
	}
	return archiveDayOps(schema) + strings.Join(queries, " UNION ALL ")
}

func archiveScan(ctx context.Context, tx pgx.Tx, day time.Time, replay bool, out *archiveOutput) (ArchiveStats, error) {
	stats := ArchiveStats{Day: day.Format(time.DateOnly)}
	digest := newArchiveHash()
	write := func(line []byte) error {
		if err := digest.add(line); err != nil {
			return err
		}
		if out != nil {
			if _, err := out.gzip.Write(line); err != nil {
				return errors.New("could not write metering archive")
			}
		}
		return nil
	}
	if err := write(archiveHeader(stats.Day)); err != nil {
		return ArchiveStats{}, err
	}
	query := `SELECT kind, CASE WHEN octet_length(payload) < $3::integer THEN payload END
		FROM (` + archiveRowsSQL(replay) + `) rows ORDER BY kind, key, revision`
	rows, err := tx.Query(ctx, query, pgx.QueryExecModeExec, day, day.AddDate(0, 0, 1), archiveMaxLine-5)
	if err != nil {
		return ArchiveStats{}, archiveDBError("scan detail", err)
	}
	defer rows.Close()
	var line []byte
	for rows.Next() {
		var kind int
		var payload []byte
		if err := rows.Scan(&kind, &payload); err != nil {
			return ArchiveStats{}, archiveDBError("decode detail", err)
		}
		if kind < 0 || kind >= len(archiveTables) || len(payload) == 0 {
			return ArchiveStats{}, errors.New("metering archive row exceeds format bounds")
		}
		line = append(line[:0], '[', byte('0'+kind), ',')
		line = append(line, payload...)
		line = append(line, ']', '\n')
		if err := write(line); err != nil {
			return ArchiveStats{}, err
		}
		stats.Counts.add(kind)
	}
	stats.Digest = digest.digest()
	return stats, archiveDBError("read detail", rows.Err())
}

type archiveState struct {
	stats                   ArchiveStats
	exists, archived, dirty bool
}

func archiveReadState(ctx context.Context, tx pgx.Tx, day time.Time) (archiveState, error) {
	state := archiveState{stats: ArchiveStats{Day: day.Format(time.DateOnly)}}
	var digest, counts []byte
	err := tx.QueryRow(ctx, `SELECT archived_at IS NOT NULL, dirty, archive_digest, archive_counts
		FROM public.ai_gateway_usage_day WHERE utc_day=$1`, archiveDate(day)).Scan(&state.archived, &state.dirty, &digest, &counts)
	if errors.Is(err, pgx.ErrNoRows) {
		return state, nil
	}
	if err != nil {
		return state, archiveDBError("read day manifest", err)
	}
	state.exists = true
	if state.archived {
		if len(digest) != 32 || json.Unmarshal(counts, &state.stats.Counts) != nil {
			return state, errors.New("invalid metering archive manifest")
		}
		state.stats.Digest = hex.EncodeToString(digest)
	}
	return state, nil
}

func archiveLockMonth(ctx context.Context, tx pgx.Tx, day time.Time) error {
	month := archiveDate(day.AddDate(0, 0, 1-day.Day()))
	_, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('ai_gateway_usage_rollup:' || to_char($1::date, 'YYYY-MM'), 0))`, month)
	return archiveDBError("lock rollup month", err)
}

func archiveFence(ctx context.Context, tx pgx.Tx, day time.Time) error {
	// The schema has no foreign keys and some writers do not take the month
	// lock. Fence all detail writers and workspace teardown for the final
	// compare-and-mutate phase. NOWAIT avoids waiting behind active requests.
	_, err := tx.Exec(ctx, `LOCK TABLE public.ai_gateway_operation, public.ai_gateway_attempt,
		public.ai_gateway_measurement, public.ai_gateway_usage_log, public.ai_gateway_usage_rollup
		IN SHARE ROW EXCLUSIVE MODE NOWAIT`)
	if err != nil {
		return archiveDBError("fence metering writers", err)
	}
	_, err = tx.Exec(ctx, `SELECT 1 FROM public.ai_gateway_usage_day WHERE utc_day=$1 FOR UPDATE NOWAIT`, archiveDate(day))
	return archiveDBError("lock day manifest", err)
}

func archiveCheckPending(ctx context.Context, tx pgx.Tx, day time.Time, replay bool) error {
	schema := archiveSchema(replay)
	// Probe the indexed attempt table directly for orphaned measurements.
	// Re-scanning the materialized day for each subject is quadratic.
	query := archiveDayOps(schema) + `, attempts AS MATERIALIZED (
		SELECT a.id, a.operation_id, a.status FROM ` + schema + `ai_gateway_attempt a JOIN day_ops o ON o.id=a.operation_id
	), subjects AS (
		SELECT id AS operation_id, id AS subject_id, false AS can_be_absent FROM day_ops
		UNION ALL SELECT operation_id, id, status='not_sent' FROM attempts
	)
	SELECT EXISTS (SELECT 1 FROM day_ops WHERE status IN ('in_progress','unknown') OR delivery='unknown'
		OR (status='completed' AND delivery NOT IN ('complete','interrupted')))
	OR EXISTS (SELECT 1 FROM attempts WHERE status IN ('pending','unknown'))
	OR EXISTS (SELECT 1 FROM subjects s LEFT JOIN LATERAL (
		SELECT quality FROM ` + schema + `ai_gateway_measurement m
		WHERE m.operation_id=s.operation_id AND m.subject_id=s.subject_id ORDER BY revision DESC LIMIT 1
	) latest ON true WHERE CASE WHEN latest.quality IS NULL THEN NOT s.can_be_absent
		ELSE latest.quality NOT IN ('reported','derived','unavailable') END)
	OR EXISTS (SELECT 1 FROM ` + schema + `ai_gateway_measurement m JOIN day_ops o ON o.id=m.operation_id
		WHERE m.subject_id<>o.id AND NOT EXISTS (SELECT 1 FROM ` + schema + `ai_gateway_attempt a WHERE a.id=m.subject_id AND a.operation_id=m.operation_id))`
	var pending bool
	if err := tx.QueryRow(ctx, query, pgx.QueryExecModeExec, day, day.AddDate(0, 0, 1)).Scan(&pending); err != nil {
		return archiveDBError("check pending facts", err)
	}
	if pending {
		return ErrArchivePending
	}
	return nil
}

func archiveReplay(ctx context.Context, tx pgx.Tx, day time.Time, path string, stats ArchiveStats) error {
	in, err := archiveOpen(path, stats)
	if err != nil {
		return err
	}
	defer in.close()
	_, err = tx.Exec(ctx, `CREATE TEMP TABLE archive_input (kind integer NOT NULL, payload jsonb NOT NULL) ON COMMIT DROP`)
	if err != nil {
		return archiveDBError("create archive input", err)
	}
	var readErr error
	_, err = tx.CopyFrom(ctx, pgx.Identifier{"pg_temp", "archive_input"}, []string{"kind", "payload"}, pgx.CopyFromFunc(func() ([]any, error) {
		kind, row, err := in.next()
		if err == io.EOF {
			return nil, nil
		}
		if err != nil {
			readErr = err
			return nil, err
		}
		return []any{kind, row}, nil
	}))
	if readErr != nil {
		return readErr
	}
	if err != nil {
		return archiveDBError("load archive input", err)
	}
	for kind, table := range archiveTables {
		if err := archiveRejectIf(ctx, tx, `SELECT count(*) <> $2::bigint FROM pg_attribute
			WHERE attrelid=$1::regclass AND attnum>0 AND NOT attisdropped`,
			"metering detail schema differs from the archive format", "public."+table.name, strings.Count(table.columns, ",")+1); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `CREATE TEMP TABLE `+table.name+` (LIKE public.`+table.name+` INCLUDING ALL) ON COMMIT DROP`); err != nil {
			return archiveDBError("create replay detail", err)
		}
		if _, err := tx.Exec(ctx, `INSERT INTO pg_temp.`+table.name+` (`+table.columns+`)
			SELECT `+table.columns+` FROM pg_temp.archive_input CROSS JOIN LATERAL
			jsonb_populate_record(NULL::pg_temp.`+table.name+`, payload) WHERE kind=$1`, pgx.QueryExecModeExec, kind); err != nil {
			return archiveDBError("decode replay detail", err)
		}
	}
	replayed, err := archiveScan(ctx, tx, day, true, nil)
	if err != nil {
		return err
	}
	if replayed != stats {
		return errArchiveFile
	}
	if err := archiveCheckPending(ctx, tx, day, true); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `CREATE TEMP TABLE ai_gateway_usage_rollup
		(LIKE public.ai_gateway_usage_rollup INCLUDING ALL) ON COMMIT DROP`); err != nil {
		return archiveDBError("create replay projection", err)
	}
	// Explicit qualification keeps replay isolated even on pooled connections
	// that have previously prepared the live rollup statements.
	qualify := strings.NewReplacer(
		"ai_gateway_usage_rollup", "pg_temp.ai_gateway_usage_rollup",
		"ai_gateway_operation", "pg_temp.ai_gateway_operation",
		"ai_gateway_attempt", "pg_temp.ai_gateway_attempt",
		"ai_gateway_measurement", "pg_temp.ai_gateway_measurement",
		"ai_gateway_usage_log", "pg_temp.ai_gateway_usage_log",
	)
	end := day.AddDate(0, 0, 1)
	if _, err := tx.Exec(ctx, qualify.Replace(rollupLiveDaySQL), pgx.QueryExecModeExec, day, end, pgtype.UUID{}, pgtype.UUID{}, "", "", "", ""); err != nil {
		return archiveDBError("replay usage projection", err)
	}
	_, err = tx.Exec(ctx, qualify.Replace(rollupLegacyDaySQL), pgx.QueryExecModeExec, day, end)
	return archiveDBError("replay legacy projection", err)
}

func archiveCompareProjection(ctx context.Context, tx pgx.Tx, day time.Time) error {
	query := `WITH live AS (SELECT ` + rollupColumns + ` FROM public.ai_gateway_usage_rollup WHERE grain='day' AND period_start=$1),
		replay AS (SELECT ` + rollupColumns + ` FROM pg_temp.ai_gateway_usage_rollup)
		SELECT EXISTS ((SELECT * FROM live EXCEPT ALL SELECT * FROM replay)
		UNION ALL (SELECT * FROM replay EXCEPT ALL SELECT * FROM live))`
	return archiveRejectIf(ctx, tx, query, "archive projection differs from the live day rollup", archiveDate(day))
}

func archiveCompareDetail(ctx context.Context, tx pgx.Tx, day time.Time) error {
	// Compare typed columns, avoiding JSON serialization and large string sorts
	// while the writer fence is held. Replay rows were already checked against
	// the archive checksum and the selected UTC window.
	for _, table := range archiveTables {
		query := archiveDayOps("public.") + `, live AS (
 SELECT ` + table.columns + ` FROM public.` + table.name + ` WHERE ` + table.predicate + `
 ), replay AS (
 SELECT ` + table.columns + ` FROM pg_temp.` + table.name + `
 )
 SELECT EXISTS ((SELECT * FROM live EXCEPT ALL SELECT * FROM replay)
 UNION ALL (SELECT * FROM replay EXCEPT ALL SELECT * FROM live))`
		if err := archiveRejectIf(ctx, tx, query, "metering detail changed during archive verification", day, day.AddDate(0, 0, 1)); err != nil {
			return err
		}
	}
	return nil
}

func archiveRejectIf(ctx context.Context, tx pgx.Tx, query, reason string, args ...any) error {
	var reject bool
	if err := tx.QueryRow(ctx, query, append([]any{pgx.QueryExecModeExec}, args...)...).Scan(&reject); err != nil {
		return archiveDBError("validate archive state", err)
	}
	if reject {
		return errors.New(reason)
	}
	return nil
}

func archiveLockWorkspaces(ctx context.Context, tx pgx.Tx) error {
	query := `WITH subjects AS MATERIALIZED (
		SELECT DISTINCT workspace_id, user_id FROM pg_temp.ai_gateway_operation WHERE workspace_id IS NOT NULL
	), allowed AS MATERIALIZED (
		SELECT s.workspace_id, s.user_id FROM subjects s JOIN public.workspace w ON w.id=s.workspace_id
		JOIN public.member m ON m.workspace_id=w.id AND m.user_id=s.user_id
		WHERE m.role IN ('owner','admin','member','guest')
		ORDER BY s.workspace_id, s.user_id FOR KEY SHARE OF w NOWAIT FOR SHARE OF m NOWAIT
	)
	SELECT EXISTS (SELECT * FROM subjects EXCEPT SELECT * FROM allowed)`
	return archiveRejectIf(ctx, tx, query, "archive contains a workspace without current access")
}

func archivePrune(ctx context.Context, tx pgx.Tx, day, now time.Time, stats ArchiveStats) error {
	if err := archiveCheckLegacyReferences(ctx, tx); err != nil {
		return err
	}
	// Legacy requests can finish on the next UTC day. Keep a legacy row
	// online while an operation outside this archive still references it.
	if err := archiveRejectIf(ctx, tx, `SELECT EXISTS (
		SELECT 1 FROM public.ai_gateway_operation o JOIN pg_temp.ai_gateway_usage_log l ON l.id=o.legacy_log_id
		WHERE o.accepted_at < $1::timestamptz OR o.accepted_at >= $2::timestamptz
	) OR EXISTS (
		SELECT 1 FROM public.ai_gateway_measurement m
		JOIN (SELECT id, id AS operation_id FROM pg_temp.ai_gateway_operation
			UNION ALL SELECT id, operation_id FROM pg_temp.ai_gateway_attempt) s ON s.id=m.subject_id
		WHERE s.operation_id<>m.operation_id
	)`, "archive day has incoming cross-day references", day, day.AddDate(0, 0, 1)); err != nil {
		return err
	}
	// Delete dependent rows first. Use verified keys and require the expected
	// row counts before publishing the manifest in the same transaction.
	for _, item := range []struct {
		kind  int
		count int64
	}{
		{2, stats.Counts.Measurements}, {1, stats.Counts.Attempts}, {0, stats.Counts.Operations}, {3, stats.Counts.Legacy},
	} {
		table := archiveTables[item.kind]
		predicate := "live." + table.key + "=replay." + table.key
		if item.kind == 2 {
			predicate += " AND live.revision=replay.revision"
		}
		tag, err := tx.Exec(ctx, `DELETE FROM public.`+table.name+` live USING pg_temp.`+table.name+` replay WHERE `+predicate, pgx.QueryExecModeExec)
		if err != nil {
			return archiveDBError("prune verified detail", err)
		}
		if tag.RowsAffected() != item.count {
			return errors.New("metering archive prune row count changed")
		}
	}
	digest, _ := hex.DecodeString(stats.Digest) // Generated by archiveScan.
	_, err := tx.Exec(ctx, `UPDATE public.ai_gateway_usage_day SET archived_at=$2, archive_digest=$3, archive_counts=$4, dirty=false
		WHERE utc_day=$1`, archiveDate(day), now.UTC(), digest, stats.Counts)
	return archiveDBError("mark day archived", err)
}

func archiveRestore(ctx context.Context, tx pgx.Tx, day time.Time) error {
	if err := archiveCheckLegacyReferences(ctx, tx); err != nil {
		return err
	}
	if err := archiveRejectIf(ctx, tx, archiveDayOps("public.")+`SELECT EXISTS (SELECT 1 FROM day_ops)
		OR EXISTS (SELECT 1 FROM public.ai_gateway_usage_log WHERE `+archiveTables[3].predicate+`)
		OR EXISTS (SELECT 1 FROM public.ai_gateway_attempt a JOIN pg_temp.ai_gateway_operation o ON o.id=a.operation_id)
		OR EXISTS (SELECT 1 FROM public.ai_gateway_measurement m
			JOIN pg_temp.ai_gateway_operation o ON o.id=m.operation_id OR o.id=m.subject_id)
		OR EXISTS (SELECT 1 FROM public.ai_gateway_measurement m JOIN pg_temp.ai_gateway_attempt a ON a.id=m.subject_id)`,
		"archive restore conflicts with online facts", day, day.AddDate(0, 0, 1)); err != nil {
		return err
	}
	for _, table := range archiveTables {
		if _, err := tx.Exec(ctx, `INSERT INTO public.`+table.name+` (`+table.columns+`) SELECT `+table.columns+
			` FROM pg_temp.`+table.name, pgx.QueryExecModeExec); err != nil {
			return archiveDBError("restore verified detail", err)
		}
	}
	_, err := tx.Exec(ctx, `UPDATE public.ai_gateway_usage_day SET archived_at=NULL, archive_digest=NULL, archive_counts=NULL, dirty=true
		WHERE utc_day=$1`, archiveDate(day))
	return archiveDBError("clear restored day manifest", err)
}

func archiveCheckLegacyReferences(ctx context.Context, tx pgx.Tx) error {
	return archiveRejectIf(ctx, tx, `SELECT EXISTS (SELECT 1 FROM pg_temp.ai_gateway_operation o
		WHERE o.legacy_log_id IS NOT NULL
		AND NOT EXISTS (SELECT 1 FROM pg_temp.ai_gateway_usage_log l WHERE l.id=o.legacy_log_id)
		AND NOT EXISTS (SELECT 1 FROM public.ai_gateway_usage_log l WHERE l.id=o.legacy_log_id))`,
		"archive has a missing legacy reference")
}
