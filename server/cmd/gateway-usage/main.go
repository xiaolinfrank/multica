// Command gateway-usage maintains the metering ledger on an operator-selected
// database. Export, verified removal and restore are separate explicit actions.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/multica-ai/multica/server/internal/service/aimeter"
)

type options struct {
	action    string
	day       time.Time
	directory string
}

func parseOptions(args []string) (options, error) {
	var o options
	flags := flag.NewFlagSet("gateway-usage", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	day := flags.String("day", "", "closed UTC day (YYYY-MM-DD)")
	flags.StringVar(&o.directory, "dir", "", "private archive directory (absolute path)")
	confirm := flags.Bool("remove-verified-detail", false, "remove the exact previously verified online detail")
	if flags.Parse(args) != nil || flags.NArg() != 1 {
		return o, errors.New("usage: gateway-usage -day YYYY-MM-DD [-dir /absolute/path] [-remove-verified-detail] rollup|export|prune|restore")
	}
	o.action = flags.Arg(0)
	switch o.action {
	case "rollup":
		if o.directory != "" {
			return o, errors.New("rollup does not take an archive directory")
		}
	case "export", "prune", "restore":
		if !filepath.IsAbs(o.directory) || filepath.Clean(o.directory) != o.directory {
			return o, errors.New("expected an absolute archive directory")
		}
	default:
		return o, errors.New("unsupported metering action")
	}
	if *confirm != (o.action == "prune") {
		return o, errors.New("prune requires the explicit -remove-verified-detail flag, valid only with prune")
	}
	var err error
	o.day, err = time.Parse(time.DateOnly, *day)
	if err != nil || o.day.IsZero() {
		return o, errors.New("expected a valid UTC date")
	}
	return o, nil
}

func run(ctx context.Context, o options, dsn string, out io.Writer) error {
	if dsn == "" {
		return errors.New("set DATABASE_URL explicitly")
	}
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		return errors.New("invalid database configuration")
	}
	defer pool.Close()
	var now time.Time
	if err = pool.QueryRow(ctx, "SELECT clock_timestamp()").Scan(&now); err != nil {
		return errors.New("cannot connect to metering database")
	}
	store := aimeter.Store{DBTX: pool, Tx: pool}
	var stats aimeter.ArchiveStats
	switch o.action {
	case "rollup":
		err = store.Refresh(ctx, o.day, now)
		stats.Day = o.day.Format(time.DateOnly)
	case "export", "prune":
		stats, err = store.ArchiveDay(ctx, o.directory, o.day, now, o.action == "prune")
	case "restore":
		stats, err = store.RestoreDay(ctx, o.directory, o.day)
	default:
		return errors.New("unsupported metering action")
	}
	if err != nil {
		if errors.Is(err, aimeter.ErrArchivePending) || errors.Is(err, aimeter.ErrArchivedRange) {
			return err
		}
		if o.action == "rollup" {
			return errors.New("rollup failed; check that the UTC day is closed and the migrations are current")
		}
		return err
	}
	if o.action == "rollup" {
		return json.NewEncoder(out).Encode(map[string]string{"day": stats.Day, "action": "rollup"})
	}
	return json.NewEncoder(out).Encode(stats)
}

func main() {
	opts, err := parseOptions(os.Args[1:])
	if err == nil {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Minute)
		err = run(ctx, opts, os.Getenv("DATABASE_URL"), os.Stdout)
		cancel()
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
