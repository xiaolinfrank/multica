package aimeter

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
)

// ErrArchivePending indicates that a whole UTC day must remain online until
// its operations, attempts, and latest evidence are resolved.
var ErrArchivePending = errors.New("metering day has unresolved facts")

type ArchiveCounts struct {
	Operations   int64 `json:"operations"`
	Attempts     int64 `json:"attempts"`
	Measurements int64 `json:"measurements"`
	Legacy       int64 `json:"legacy"`
}

func (c *ArchiveCounts) add(kind int) {
	switch kind {
	case 0:
		c.Operations++
	case 1:
		c.Attempts++
	case 2:
		c.Measurements++
	case 3:
		c.Legacy++
	}
}

type ArchiveStats struct {
	Day    string        `json:"day"`
	Digest string        `json:"digest,omitempty"`
	Counts ArchiveCounts `json:"counts"`
}

// ArchiveDay exports a materialized, closed UTC day outside the live retention
// window. Pruning requires the prior export of the same version of the day.
func (s Store) ArchiveDay(ctx context.Context, dir string, day, now time.Time, prune bool) (ArchiveStats, error) {
	return s.archiveDay(ctx, dir, day, now, prune, nil)
}

func (s Store) archiveDay(ctx context.Context, dir string, day, now time.Time, prune bool, expected *ArchiveStats) (ArchiveStats, error) {
	day = day.UTC().Truncate(24 * time.Hour)
	if !archiveValidDay(day) || now.IsZero() || !day.Before(now.UTC().Truncate(24*time.Hour).AddDate(0, 0, -OnlineDays)) {
		return ArchiveStats{}, errors.New("metering day is outside the archive eligibility window")
	}
	if err := archiveDirectory(dir, !prune); err != nil {
		return ArchiveStats{}, err
	}

	// Capture one MVCC snapshot of all the detail tables. Only the month lock
	// is held while streaming an export. Verification and publication run after
	// this transaction ends, so file I/O holds no destructive write fence.
	var stats ArchiveStats
	var archived bool
	var file *archiveOutput
	defer func() {
		if file != nil {
			file.remove()
		}
	}()
	err := s.archiveTx(ctx, func(tx pgx.Tx) error {
		if err := archiveLockMonth(ctx, tx, day); err != nil {
			return err
		}
		state, err := archiveReadState(ctx, tx, day)
		if err != nil {
			return err
		}
		if state.archived {
			if state.dirty {
				return errors.New("archived metering day is marked dirty")
			}
			archived, stats = true, state.stats
			return nil
		}
		// Check pending facts even on a day that has yet to be materialized.
		if err := archiveCheckPending(ctx, tx, day, false); err != nil {
			return err
		}
		if !state.exists || state.dirty {
			return errors.New("metering day requires a clean rollup")
		}
		if !prune {
			file, err = archiveCreate(dir)
			if err != nil {
				return err
			}
		}
		stats, err = archiveScan(ctx, tx, day, false, file)
		return err
	})
	if err != nil {
		return ArchiveStats{}, err
	}
	if expected != nil && stats != *expected {
		return ArchiveStats{}, errors.New("metering archive version changed between checks")
	}
	path := archivePath(dir, stats)
	if archived {
		if err := archiveVerify(path, stats); err != nil {
			return ArchiveStats{}, err
		}
		return stats, nil
	}
	if file != nil {
		if err := file.finish(); err != nil {
			return ArchiveStats{}, err
		}
		path = file.name
	}
	err = s.archiveTx(ctx, func(tx pgx.Tx) error {
		if err := archiveReplay(ctx, tx, day, path, stats); err != nil {
			return err
		}
		if prune {
			if err := archiveSyncDirectory(dir); err != nil {
				return err
			}
		}
		if err := archiveLockMonth(ctx, tx, day); err != nil {
			return err
		}
		if prune {
			if err := archiveFence(ctx, tx, day); err != nil {
				return err
			}
		}
		state, err := archiveReadState(ctx, tx, day)
		if err != nil {
			return err
		}
		if state.archived && !state.dirty && state.stats == stats {
			return nil
		}
		if !state.exists || state.archived || state.dirty {
			return errors.New("metering day changed during archive verification")
		}
		if err := archiveCheckPending(ctx, tx, day, false); err != nil {
			return err
		}
		if err := archiveCompareDetail(ctx, tx, day); err != nil {
			return err
		}
		if err := archiveCompareProjection(ctx, tx, day); err != nil {
			return err
		}
		if prune {
			return archivePrune(ctx, tx, day, now, stats)
		}
		return nil
	})
	if err != nil {
		return ArchiveStats{}, err
	}
	if file != nil {
		if err := file.publish(dir, stats); err != nil {
			return ArchiveStats{}, err
		}
	}
	return stats, nil
}

// RestoreDay restores an archived UTC day and makes it eligible for correction
// and re-archive. Repeating a successful restore leaves the online day alone.
func (s Store) RestoreDay(ctx context.Context, dir string, day time.Time) (ArchiveStats, error) {
	day = day.UTC().Truncate(24 * time.Hour)
	if !archiveValidDay(day) {
		return ArchiveStats{}, errors.New("invalid metering archive day")
	}
	var stats ArchiveStats
	err := s.archiveTx(ctx, func(tx pgx.Tx) error {
		state, err := archiveReadState(ctx, tx, day)
		if err != nil {
			return err
		}
		stats = state.stats
		if !state.archived {
			return nil
		}
		if err := archiveDirectory(dir, false); err != nil {
			return err
		}
		if err := archiveReplay(ctx, tx, day, archivePath(dir, stats), stats); err != nil {
			return err
		}
		if err := archiveLockMonth(ctx, tx, day); err != nil {
			return err
		}
		state, err = archiveReadState(ctx, tx, day)
		if err != nil {
			return err
		}
		if !state.archived {
			return nil
		}
		if state.stats != stats || state.dirty {
			return errors.New("metering day changed during restore verification")
		}
		if err := archiveLockWorkspaces(ctx, tx); err != nil {
			return err
		}
		if err := archiveFence(ctx, tx, day); err != nil {
			return err
		}
		state, err = archiveReadState(ctx, tx, day)
		if err != nil {
			return err
		}
		if !state.archived || state.stats != stats || state.dirty {
			return errors.New("metering day changed during restore verification")
		}
		if err := archiveCompareProjection(ctx, tx, day); err != nil {
			return err
		}
		return archiveRestore(ctx, tx, day)
	})
	if err != nil {
		return ArchiveStats{}, err
	}
	return stats, nil
}

func archiveValidDay(day time.Time) bool {
	return !day.IsZero() && day.Year() >= 1 && day.Year() <= 9999
}

func archiveDate(day time.Time) pgtype.Date { return pgtype.Date{Time: day, Valid: true} }

func (s Store) archiveTx(ctx context.Context, work func(pgx.Tx) error) error {
	if s.Tx == nil {
		return errors.New("metering archive requires a transaction starter")
	}
	tx, err := s.Tx.Begin(ctx)
	if err != nil {
		return archiveDBError("begin transaction", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, `SET TRANSACTION ISOLATION LEVEL READ COMMITTED`); err != nil {
		return archiveDBError("set archive transaction isolation", err)
	}
	// Canonical row JSON must be independent of the connection's time zone.
	if _, err := tx.Exec(ctx, `SET LOCAL TIME ZONE 'UTC'`); err != nil {
		return archiveDBError("set archive time zone", err)
	}
	if err := work(tx); err != nil {
		return err
	}
	return archiveDBError("commit transaction", tx.Commit(ctx))
}

func archiveDBError(stage string, err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return fmt.Errorf("metering archive %s: %w", stage, err)
	}
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		// Detail and message can contain full rows or identifying values.
		return fmt.Errorf("metering archive %s: SQLSTATE %s", stage, pgErr.Code)
	}
	return fmt.Errorf("metering archive %s failed", stage)
}
