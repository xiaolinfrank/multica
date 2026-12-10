package main

import (
	"context"
	"errors"
	"math/rand/v2"
	"slices"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
)

func TestTodoUnifiedMigrationsBackfillAndRollback(t *testing.T) {
	const fields = "9192_todo_unified_fields"
	const numberIndex = "9193_todo_item_workspace_number_uidx"
	const indexName = "idx_todo_item_workspace_number"

	base := openTestPool(t)
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	schema := createScratchSchema(t, ctx, base, "todo_unified_")
	pool := openTestPoolWithSearchPath(t, schema)
	lockKey := int64(rand.Uint64()&0x7fffffffffffffff) | 1
	migrate := func(direction string, versions ...string) {
		t.Helper()
		if err := runMigrations(ctx, pool, runOptions{
			Direction:             direction,
			Files:                 realMigrationFiles(t, versions, direction),
			SchemaMigrationsTable: schema + ".schema_migrations",
			AdvisoryLockKey:       lockKey,
			Hooks:                 hooksForDirection(direction),
			Conditions:            conditionsForDirection(direction),
		}); err != nil {
			t.Fatalf("migrate %s %v: %v", direction, versions, err)
		}
	}
	migrate("up", "9168_todo_item")

	// Model a partially populated schema with counters ahead of existing numbers.
	if _, err := pool.Exec(ctx, `
		ALTER TABLE todo_item ADD COLUMN number INTEGER NOT NULL DEFAULT 0;
		CREATE TABLE todo_workspace_counter (workspace_id UUID PRIMARY KEY, next_number INTEGER NOT NULL DEFAULT 0);
		INSERT INTO todo_workspace_counter (workspace_id, next_number) VALUES
			(md5('workspace-a')::uuid, 20), (md5('workspace-c')::uuid, 30);
		INSERT INTO todo_item (id, workspace_id, title, assignee_user_id, creator_type, creator_id, created_at, deleted_at, number)
		SELECT ('00000000-0000-0000-0000-0000000000' || suffix)::uuid, md5(workspace)::uuid, title,
		       md5('member')::uuid, 'member', md5('member')::uuid, created_at::timestamptz, deleted_at::timestamptz, number
		FROM (VALUES
			('04', 'workspace-a', 'Later tied row', '2026-01-02', NULL, 0),
			('02', 'workspace-a', 'Earlier tied row', '2026-01-02', NULL, 0),
			('03', 'workspace-a', 'Oldest and deleted', '2026-01-01', '2026-01-02', 0),
			('01', 'workspace-a', 'Existing number', '2026-01-03', NULL, 7),
			('05', 'workspace-b', 'Fresh counter', '2026-01-02', NULL, 0),
			('06', 'workspace-b', 'Second fresh todo', '2026-01-03', NULL, 0),
			('07', 'workspace-c', 'Counter already ahead', '2026-01-02', NULL, 9)
		) AS fixture(suffix, workspace, title, created_at, deleted_at, number);
	`); err != nil {
		t.Fatalf("seed legacy todos and counters: %v", err)
	}

	migrate("up", fields, numberIndex)
	var numbers []int32
	if err := pool.QueryRow(ctx, `SELECT array_agg(number ORDER BY id) FROM todo_item`).Scan(&numbers); err != nil {
		t.Fatal(err)
	}
	if want := []int32{7, 22, 21, 23, 1, 2, 9}; !slices.Equal(numbers, want) {
		t.Fatalf("todo numbers in ID order = %v, want %v", numbers, want)
	}
	var counters []int32
	if err := pool.QueryRow(ctx, `
		SELECT ARRAY[
			(SELECT next_number FROM todo_workspace_counter WHERE workspace_id = md5('workspace-a')::uuid),
			(SELECT next_number FROM todo_workspace_counter WHERE workspace_id = md5('workspace-b')::uuid),
			(SELECT next_number FROM todo_workspace_counter WHERE workspace_id = md5('workspace-c')::uuid)
		]
	`).Scan(&counters); err != nil {
		t.Fatal(err)
	}
	if want := []int32{23, 2, 30}; !slices.Equal(counters, want) {
		t.Fatalf("workspace counters = %v, want %v", counters, want)
	}

	assertIndexValidity(t, pool, schema, indexName, true)
	_, err := pool.Exec(ctx, `UPDATE todo_item SET number = 21 WHERE title = 'Existing number'`)
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) || pgErr.Code != "23505" || pgErr.ConstraintName != indexName {
		t.Fatalf("reuse of a deleted todo's number: got %v, want unique violation from %s", err, indexName)
	}
	if _, err := pool.Exec(ctx, `UPDATE todo_item SET number = 21 WHERE title = 'Fresh counter'`); err != nil {
		t.Fatalf("reuse of number in another workspace: %v", err)
	}
	if _, err := pool.Exec(ctx, `UPDATE todo_item SET number = 0 WHERE workspace_id = md5('workspace-b')::uuid`); err != nil {
		t.Fatalf("multiple zero numbers in one workspace: %v", err)
	}

	migrate("down", numberIndex)
	assertIndexExists(t, pool, schema, indexName, false)
	assertMigrationVersionRecorded(t, ctx, pool, schema, numberIndex, false)
	migrate("down", fields)
	assertMigrationVersionRecorded(t, ctx, pool, schema, fields, false)
	var counterExists bool
	if err := pool.QueryRow(ctx, `SELECT to_regclass($1) IS NOT NULL`, schema+".todo_workspace_counter").Scan(&counterExists); err != nil || counterExists {
		t.Fatalf("counter table after rollback exists=%v: %v", counterExists, err)
	}
	var addedColumns int
	if err := pool.QueryRow(ctx, `
		SELECT count(*) FROM information_schema.columns
		WHERE table_schema = $1 AND table_name = 'todo_item'
		  AND column_name IN ('number', 'due_time', 'remind_at', 'recurrence', 'subtasks', 'tags')
	`, schema).Scan(&addedColumns); err != nil || addedColumns != 0 {
		t.Fatalf("unified columns after rollback = %d, want 0: %v", addedColumns, err)
	}
	var titles []string
	if err := pool.QueryRow(ctx, `SELECT array_agg(title ORDER BY id) FROM todo_item`).Scan(&titles); err != nil {
		t.Fatal(err)
	}
	if want := []string{"Existing number", "Earlier tied row", "Oldest and deleted", "Later tied row", "Fresh counter", "Second fresh todo", "Counter already ahead"}; !slices.Equal(titles, want) {
		t.Fatalf("legacy todos after rollback = %v, want %v", titles, want)
	}
}
