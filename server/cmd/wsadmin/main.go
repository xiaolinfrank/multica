// Command wsadmin is a small database-backed operations tool for workspace
// state that an operator may need to repair during a deployment: who owns or
// administers a workspace, and whether the workspace is discoverable / has the
// NAS toggle on.
//
// Every mutating command is a dry run unless --apply is passed, so an operator
// can inspect the exact change first. It connects with DATABASE_URL and touches
// only workspace, member, and "user" rows.
package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"strings"
	"text/tabwriter"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

func main() {
	if len(os.Args) < 2 {
		usage()
		os.Exit(2)
	}
	ctx := context.Background()
	var err error
	switch os.Args[1] {
	case "list":
		err = runList(ctx)
	case "set-role":
		err = runSetRole(ctx, os.Args[2:])
	case "set-flags":
		err = runSetFlags(ctx, os.Args[2:])
	case "-h", "--help", "help":
		usage()
		return
	default:
		fmt.Fprintf(os.Stderr, "unknown command %q\n\n", os.Args[1])
		usage()
		os.Exit(2)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "error:", err)
		os.Exit(1)
	}
}

func usage() {
	fmt.Fprint(os.Stderr, `wsadmin — workspace operations against DATABASE_URL

  wsadmin list
  wsadmin set-role --workspace <slug> --email <email> --role <owner|admin|member> [--create-if-missing] [--apply]
  wsadmin set-flags --workspace <slug> [--nas-enabled=true|false] [--discoverable=true|false] [--apply]

Mutating commands are dry runs unless --apply is passed.
`)
}

func connect(ctx context.Context) (*pgxpool.Pool, error) {
	dsn := strings.TrimSpace(os.Getenv("DATABASE_URL"))
	if dsn == "" {
		return nil, fmt.Errorf("DATABASE_URL is required")
	}
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		return nil, fmt.Errorf("connect: %w", err)
	}
	return pool, nil
}

func runList(ctx context.Context) error {
	pool, err := connect(ctx)
	if err != nil {
		return err
	}
	defer pool.Close()

	rows, err := pool.Query(ctx, `
		SELECT w.slug, w.name, w.discoverable,
		       COALESCE(w.settings->>'nas_enabled', 'false') = 'true' AS nas_enabled,
		       (SELECT COUNT(*) FROM member m WHERE m.workspace_id = w.id) AS members,
		       COALESCE((
		         SELECT string_agg(u.email, ', ' ORDER BY u.email)
		         FROM member m JOIN "user" u ON u.id = m.user_id
		         WHERE m.workspace_id = w.id AND m.role IN ('owner', 'admin')
		       ), '') AS managers
		FROM workspace w
		ORDER BY w.slug`)
	if err != nil {
		return err
	}
	defer rows.Close()

	w := tabwriter.NewWriter(os.Stdout, 0, 4, 2, ' ', 0)
	fmt.Fprintln(w, "SLUG\tNAME\tDISCOVERABLE\tNAS\tMEMBERS\tOWNERS/ADMINS")
	for rows.Next() {
		var slug, name, managers string
		var discoverable, nasEnabled bool
		var members int
		if err := rows.Scan(&slug, &name, &discoverable, &nasEnabled, &members, &managers); err != nil {
			return err
		}
		fmt.Fprintf(w, "%s\t%s\t%t\t%t\t%d\t%s\n", slug, name, discoverable, nasEnabled, members, managers)
	}
	return w.Flush()
}

type roleChange struct {
	WorkspaceID string
	Workspace   string
	UserID      string
	Email       string
	CurrentRole string
	NewRole     string
	Existing    bool
}

func runSetRole(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("set-role", flag.ExitOnError)
	workspace := fs.String("workspace", "", "workspace slug")
	email := fs.String("email", "", "user email")
	role := fs.String("role", "", "owner, admin, or member")
	createIfMissing := fs.Bool("create-if-missing", false, "create the member row when the user has none")
	apply := fs.Bool("apply", false, "apply the change (default is a dry run)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	*role = strings.ToLower(strings.TrimSpace(*role))
	if *role != "owner" && *role != "admin" && *role != "member" {
		return fmt.Errorf("--role must be owner, admin, or member")
	}
	*workspace = strings.TrimSpace(*workspace)
	*email = strings.ToLower(strings.TrimSpace(*email))
	if *workspace == "" || *email == "" {
		return fmt.Errorf("--workspace and --email are required")
	}

	pool, err := connect(ctx)
	if err != nil {
		return err
	}
	defer pool.Close()

	change := roleChange{Workspace: *workspace, Email: *email, NewRole: *role}
	err = pool.QueryRow(ctx, `SELECT id FROM workspace WHERE slug = $1`, *workspace).Scan(&change.WorkspaceID)
	if err != nil {
		if err == pgx.ErrNoRows {
			return fmt.Errorf("workspace %q not found", *workspace)
		}
		return err
	}
	err = pool.QueryRow(ctx, `SELECT id FROM "user" WHERE LOWER(email) = $1`, *email).Scan(&change.UserID)
	if err != nil {
		if err == pgx.ErrNoRows {
			return fmt.Errorf("user %q not found", *email)
		}
		return err
	}

	err = pool.QueryRow(ctx, `
		SELECT role FROM member WHERE workspace_id = $1 AND user_id = $2
	`, change.WorkspaceID, change.UserID).Scan(&change.CurrentRole)
	switch {
	case err == nil:
		change.Existing = true
	case err == pgx.ErrNoRows:
		if !*createIfMissing {
			return fmt.Errorf("user %q is not a member of %q; pass --create-if-missing to add them", *email, *workspace)
		}
	default:
		return err
	}

	if change.Existing && change.CurrentRole == "owner" && change.NewRole != "owner" {
		var owners int
		if err := pool.QueryRow(ctx, `
			SELECT COUNT(*) FROM member WHERE workspace_id = $1 AND role = 'owner'
		`, change.WorkspaceID).Scan(&owners); err != nil {
			return err
		}
		if owners <= 1 {
			return fmt.Errorf("refusing to remove the last owner of %q", *workspace)
		}
	}

	action := "update"
	if !change.Existing {
		action = "create"
	}
	fmt.Printf("%s member: workspace=%s user=%s (%s) role %q -> %q\n",
		action, change.Workspace, change.UserID, change.Email, change.CurrentRole, change.NewRole)
	if !*apply {
		fmt.Println("dry run: pass --apply to write")
		return nil
	}

	tx, err := pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if change.Existing {
		if _, err := tx.Exec(ctx, `UPDATE member SET role = $2 WHERE workspace_id = $1 AND user_id = $3`,
			change.WorkspaceID, change.NewRole, change.UserID); err != nil {
			return err
		}
	} else {
		if _, err := tx.Exec(ctx, `INSERT INTO member (workspace_id, user_id, role) VALUES ($1, $2, $3)`,
			change.WorkspaceID, change.UserID, change.NewRole); err != nil {
			return err
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}
	fmt.Println("applied")
	return nil
}

func runSetFlags(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("set-flags", flag.ExitOnError)
	workspace := fs.String("workspace", "", "workspace slug")
	nasEnabled := fs.String("nas-enabled", "", "true or false")
	discoverable := fs.String("discoverable", "", "true or false")
	apply := fs.Bool("apply", false, "apply the change (default is a dry run)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	*workspace = strings.TrimSpace(*workspace)
	if *workspace == "" {
		return fmt.Errorf("--workspace is required")
	}
	if strings.TrimSpace(*nasEnabled) == "" && strings.TrimSpace(*discoverable) == "" {
		return fmt.Errorf("pass --nas-enabled and/or --discoverable")
	}
	nas, nasSet, err := optionalBool("--nas-enabled", *nasEnabled)
	if err != nil {
		return err
	}
	disc, discSet, err := optionalBool("--discoverable", *discoverable)
	if err != nil {
		return err
	}

	pool, err := connect(ctx)
	if err != nil {
		return err
	}
	defer pool.Close()

	var workspaceID string
	err = pool.QueryRow(ctx, `SELECT id FROM workspace WHERE slug = $1`, *workspace).Scan(&workspaceID)
	if err != nil {
		if err == pgx.ErrNoRows {
			return fmt.Errorf("workspace %q not found", *workspace)
		}
		return err
	}

	fmt.Printf("workspace %s:", *workspace)
	if nasSet {
		fmt.Printf(" nas_enabled=%t", nas)
	}
	if discSet {
		fmt.Printf(" discoverable=%t", disc)
	}
	fmt.Println()
	if !*apply {
		fmt.Println("dry run: pass --apply to write")
		return nil
	}

	tx, err := pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if discSet {
		if _, err := tx.Exec(ctx, `UPDATE workspace SET discoverable = $2, updated_at = now() WHERE id = $1`,
			workspaceID, disc); err != nil {
			return err
		}
	}
	if nasSet {
		// Merge, so the rest of the settings JSONB is preserved.
		if _, err := tx.Exec(ctx, `
			UPDATE workspace
			SET settings = COALESCE(settings, '{}'::jsonb) || jsonb_build_object('nas_enabled', $2::boolean),
			    updated_at = now()
			WHERE id = $1`, workspaceID, nas); err != nil {
			return err
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}
	fmt.Println("applied")
	return nil
}

func optionalBool(name, raw string) (value bool, set bool, err error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "":
		return false, false, nil
	case "true":
		return true, true, nil
	case "false":
		return false, true, nil
	default:
		return false, false, fmt.Errorf("%s must be true or false", name)
	}
}
