package main

import (
	"context"
	"fmt"
	"net/url"
	"os"
	"strings"
	"text/tabwriter"
	"unicode/utf8"

	"github.com/spf13/cobra"

	"github.com/multica-ai/multica/server/internal/cli"
)

var workspaceCmd = &cobra.Command{
	Use:   "workspace",
	Short: "Work with workspaces",
}

var workspaceListCmd = &cobra.Command{
	Use:   "list",
	Short: "List all workspaces you belong to",
	Long:  "List all workspaces you belong to. In an agent run, only the workspace the run belongs to is listed; the owner's other workspaces are left out.",
	RunE:  runWorkspaceList,
}

var workspaceCreateCmd = &cobra.Command{
	Use:   "create",
	Short: "Create a workspace",
	Long: "Creates a new workspace and adds you as its owner. Both --name and " +
		"--slug are required; the slug is permanent (lowercase letters, digits, " +
		"and hyphens) and cannot be changed after creation.\n\n" +
		"Creating a workspace does NOT change the current default workspace for " +
		"this profile — run 'multica workspace switch <slug>' afterward if you " +
		"want subsequent commands to target the new workspace.",
	Example: "  multica workspace create --name \"Support Team\" --slug support-team --issue-prefix SUP",
	Args:    cobra.NoArgs,
	RunE:    runWorkspaceCreate,
}

var workspaceGetCmd = &cobra.Command{
	Use:   "get [workspace-id|slug|prefix]",
	Short: "Get workspace details",
	Long: "Prints the full details of a workspace. The argument accepts a full " +
		"UUID, a slug, or a short UUID prefix (≥4 hex chars) as shown in " +
		"'workspace list'. If omitted, the current default workspace is used.",
	Args: cobra.MaximumNArgs(1),
	RunE: runWorkspaceGet,
}

var workspaceMemberCmd = &cobra.Command{
	Use:   "member",
	Short: "Manage workspace members",
}

var workspaceMemberListCmd = &cobra.Command{
	Use:   "list [workspace-id|slug|prefix]",
	Short: "List workspace members",
	Args:  cobra.MaximumNArgs(1),
	RunE:  runWorkspaceMembers,
}

var workspaceMemberInviteCmd = &cobra.Command{
	Use:   "invite <email> [workspace-id|slug|prefix]",
	Short: "Invite a member to a workspace by email",
	Long: "Sends a workspace invitation to an email address. The invitee gets a " +
		"pending invitation they must accept before they join — this does not " +
		"add them instantly. The optional workspace argument accepts a full " +
		"UUID, a slug, or a short UUID prefix (≥4 hex chars) as shown in " +
		"'workspace list'; if omitted the current default workspace is used " +
		"(--workspace-id / MULTICA_WORKSPACE_ID / profile default).\n\n" +
		"Role defaults to 'member'; pass '--role admin' to invite an admin. " +
		"Owners cannot be invited.",
	Args: cobra.RangeArgs(1, 2),
	RunE: runWorkspaceMemberInvite,
}

var workspaceUpdateCmd = &cobra.Command{
	Use:   "update [workspace-id|slug|prefix]",
	Short: "Update workspace metadata (admin/owner only)",
	Args:  cobra.MaximumNArgs(1),
	RunE:  runWorkspaceUpdate,
}

var workspaceSwitchCmd = &cobra.Command{
	Use:   "switch <workspace-id|slug|prefix>",
	Short: "Set the default workspace for this profile",
	Long: "Sets the default workspace for the current profile after verifying you " +
		"have access to it. Accepts a full UUID, a slug, or a short UUID " +
		"prefix (≥4 hex chars) as shown in 'workspace list'. Subsequent " +
		"commands without --workspace-id or MULTICA_WORKSPACE_ID will target " +
		"this workspace.\n\n" +
		"Resolution priority (highest to lowest): --workspace-id flag, " +
		"MULTICA_WORKSPACE_ID env, profile default (set by this command).\n\n" +
		"For low-level use, 'multica config set workspace_id <id>' writes the " +
		"same setting without verification.",
	Args: exactArgs(1),
	RunE: runWorkspaceSwitch,
}

var workspaceMcpCmd = &cobra.Command{
	Use:   "mcp",
	Short: "Manage the workspace's MCP server library",
	Long: "Manages the workspace's library of MCP servers. A server added here " +
		"is given to NO agent: it reaches an agent only when someone assigns it " +
		"to that agent ('multica agent mcp add'), which also carries a per-agent " +
		"on/off toggle. Same shape as workspace skills.\n\n" +
		"The stored configuration is write-only: reads return the server names " +
		"and transports, never the urls, commands, headers, or env.",
}

var workspaceMcpListCmd = &cobra.Command{
	Use:   "list [workspace-id|slug|prefix]",
	Short: "List the workspace's MCP servers",
	Long: "Lists the workspace MCP library by name and transport. The stored " +
		"configuration itself is write-only and is never returned — to anyone, " +
		"including owners — because MCP entries routinely embed API tokens and a " +
		"session URL is a credential on its own.",
	Args: cobra.MaximumNArgs(1),
	RunE: runWorkspaceMcpList,
}

var workspaceMcpAddCmd = &cobra.Command{
	Use:   "add <server-name> [workspace-id|slug|prefix]",
	Short: "Add an MCP server to the workspace library (admin/owner only)",
	Long: "Adds an MCP server to the workspace library. It is assigned to no " +
		"agent — use 'multica agent mcp add <agent-id> <server-id>' to give it to " +
		"one.\n\n" +
		"The payload is a single server entry, the same object shape that sits " +
		"under a name in \"mcpServers\". Prefer --server-config-file or " +
		"--server-config-stdin: MCP entries routinely carry API tokens, and an " +
		"inline value ends up in shell history and 'ps'.",
	Example: "  multica workspace mcp add linear --server-config-file ./linear.json\n" +
		"  echo '{\"url\":\"https://mcp.example\"}' | multica workspace mcp add example --server-config-stdin",
	Args: cobra.RangeArgs(1, 2),
	RunE: runWorkspaceMcpAdd,
}

var workspaceMcpUpdateCmd = &cobra.Command{
	Use:   "update <server-id> [workspace-id|slug|prefix]",
	Short: "Rename or replace a workspace MCP server (admin/owner only)",
	Long: "Renames a server, replaces its configuration, or both. Agents keep " +
		"their assignment across a rename because assignments key off the server " +
		"id, not its name.",
	Args: cobra.RangeArgs(1, 2),
	RunE: runWorkspaceMcpUpdate,
}

var workspaceMcpRemoveCmd = &cobra.Command{
	Use:   "remove <server-id> [workspace-id|slug|prefix]",
	Short: "Remove an MCP server from the workspace library (admin/owner only)",
	Long: "Removes the server from the library and from every agent it was " +
		"assigned to.",
	Args: cobra.RangeArgs(1, 2),
	RunE: runWorkspaceMcpRemove,
}

var workspaceLeaveCmd = &cobra.Command{
	Use:   "leave [workspace-id|slug|prefix]",
	Short: "Leave a workspace",
	Long: "Removes your own membership. An owner must transfer ownership first " +
		"unless another owner remains.",
	Args: cobra.MaximumNArgs(1),
	RunE: runWorkspaceLeave,
}

var workspaceTransferOwnershipCmd = &cobra.Command{
	Use:   "transfer-ownership <member-id-or-email> [workspace-id|slug|prefix]",
	Short: "Transfer workspace ownership (owner only)",
	Long: "Promotes a non-guest member to owner and demotes you to admin (or " +
		"member with --demote-to). Atomic: the workspace always keeps an owner.",
	Args: cobra.RangeArgs(1, 2),
	RunE: runWorkspaceTransferOwnership,
}

var workspaceMemberRoleCmd = &cobra.Command{
	Use:   "role <member-id-or-email> --role <owner|admin|member> [workspace-id|slug|prefix]",
	Short: "Change a workspace member's role (owner/admin only)",
	Args:  cobra.RangeArgs(1, 2),
	RunE:  runWorkspaceMemberRole,
}

var workspaceMemberRemoveCmd = &cobra.Command{
	Use:   "remove <member-id-or-email> [workspace-id|slug|prefix]",
	Short: "Remove a workspace member (owner/admin only)",
	Args:  cobra.RangeArgs(1, 2),
	RunE:  runWorkspaceMemberRemove,
}

var workspaceJoinRequestsCmd = &cobra.Command{
	Use:   "join-requests",
	Short: "Review requests to join the workspace",
}

var workspaceJoinRequestsListCmd = &cobra.Command{
	Use:   "list [workspace-id|slug|prefix]",
	Short: "List join requests (admin/owner only)",
	Args:  cobra.MaximumNArgs(1),
	RunE:  runWorkspaceJoinRequestsList,
}

var workspaceJoinRequestsApproveCmd = &cobra.Command{
	Use:   "approve <request-id> [workspace-id|slug|prefix]",
	Short: "Approve a join request (admin/owner only)",
	Args:  cobra.RangeArgs(1, 2),
	RunE:  runWorkspaceJoinRequestsApprove,
}

var workspaceJoinRequestsRejectCmd = &cobra.Command{
	Use:   "reject <request-id> [workspace-id|slug|prefix]",
	Short: "Reject a join request (admin/owner only)",
	Args:  cobra.RangeArgs(1, 2),
	RunE:  runWorkspaceJoinRequestsReject,
}

func init() {
	workspaceCmd.AddCommand(workspaceListCmd)
	workspaceCmd.AddCommand(workspaceCreateCmd)
	workspaceCmd.AddCommand(workspaceGetCmd)
	workspaceCmd.AddCommand(workspaceMemberCmd)
	workspaceMemberCmd.AddCommand(workspaceMemberListCmd)
	workspaceMemberCmd.AddCommand(workspaceMemberInviteCmd)
	workspaceMemberCmd.AddCommand(workspaceMemberRoleCmd)
	workspaceMemberCmd.AddCommand(workspaceMemberRemoveCmd)
	workspaceCmd.AddCommand(workspaceUpdateCmd)
	workspaceCmd.AddCommand(workspaceSwitchCmd)
	workspaceCmd.AddCommand(workspaceLeaveCmd)
	workspaceCmd.AddCommand(workspaceTransferOwnershipCmd)
	workspaceCmd.AddCommand(workspaceJoinRequestsCmd)
	workspaceJoinRequestsCmd.AddCommand(workspaceJoinRequestsListCmd)
	workspaceJoinRequestsCmd.AddCommand(workspaceJoinRequestsApproveCmd)
	workspaceJoinRequestsCmd.AddCommand(workspaceJoinRequestsRejectCmd)
	workspaceCmd.AddCommand(workspaceMcpCmd)
	workspaceMcpCmd.AddCommand(workspaceMcpListCmd)
	workspaceMcpCmd.AddCommand(workspaceMcpAddCmd)
	workspaceMcpCmd.AddCommand(workspaceMcpUpdateCmd)
	workspaceMcpCmd.AddCommand(workspaceMcpRemoveCmd)

	workspaceListCmd.Flags().String("output", "table", "Output format: table or json")
	workspaceListCmd.Flags().Bool("full-id", false, "Show full UUIDs in table output")
	workspaceCreateCmd.Flags().String("name", "", "Workspace name")
	workspaceCreateCmd.Flags().String("slug", "", "Workspace slug")
	workspaceCreateCmd.Flags().String("description", "", "Workspace description (preserves literal text. Use --description-stdin for multi-line input)")
	workspaceCreateCmd.Flags().Bool("description-stdin", false, "Read description from stdin (preserves multi-line content verbatim)")
	workspaceCreateCmd.Flags().String("context", "", "Workspace context (preserves literal text. Use --context-stdin for multi-line input)")
	workspaceCreateCmd.Flags().Bool("context-stdin", false, "Read context from stdin (preserves multi-line content verbatim)")
	workspaceCreateCmd.Flags().String("issue-prefix", "", "Issue prefix (uppercased server-side)")
	workspaceCreateCmd.Flags().String("output", "json", "Output format: table or json")
	workspaceGetCmd.Flags().String("output", "json", "Output format: table or json")
	workspaceMemberListCmd.Flags().String("output", "table", "Output format: table or json")
	workspaceMemberInviteCmd.Flags().String("role", "member", "Member role to grant: member or admin (owner is not allowed)")
	workspaceMemberInviteCmd.Flags().String("output", "table", "Output format: table or json")

	workspaceUpdateCmd.Flags().String("name", "", "New workspace name")
	workspaceUpdateCmd.Flags().String("description", "", "New description (preserves literal text. Use --description-stdin for multi-line input)")
	workspaceUpdateCmd.Flags().Bool("description-stdin", false, "Read description from stdin (preserves multi-line content verbatim)")
	workspaceUpdateCmd.Flags().String("context", "", "New workspace context (preserves literal text. Use --context-stdin for multi-line input)")
	workspaceUpdateCmd.Flags().Bool("context-stdin", false, "Read context from stdin (preserves multi-line content verbatim)")
	workspaceUpdateCmd.Flags().String("issue-prefix", "", "New issue prefix (uppercased server-side)")
	workspaceUpdateCmd.Flags().String("discoverable", "", "List the workspace in discovery: true or false")
	workspaceUpdateCmd.Flags().String("nas-enabled", "", "Enable or disable the workspace NAS: true or false (merged into settings)")
	workspaceUpdateCmd.Flags().String("output", "json", "Output format: table or json")

	workspaceTransferOwnershipCmd.Flags().String("demote-to", "admin", "Your role after the transfer: admin or member")
	workspaceMemberRoleCmd.Flags().String("role", "", "New role: owner, admin, or member")
	workspaceJoinRequestsListCmd.Flags().String("status", "pending", "Filter: pending or all")
	workspaceJoinRequestsListCmd.Flags().String("output", "table", "Output format: table or json")
	workspaceJoinRequestsApproveCmd.Flags().String("role", "member", "Role to grant: member or admin")
	workspaceJoinRequestsApproveCmd.Flags().String("note", "", "Optional note recorded with the approval")
	workspaceJoinRequestsRejectCmd.Flags().String("note", "", "Optional note recorded with the rejection")

	workspaceMcpListCmd.Flags().String("output", "json", "Output format: table or json")
	// Same three mutually-exclusive secret-safe channels as `agent update`,
	// resolved by the shared resolveMcpJSONObject so every surface agrees on
	// what a valid payload is.
	workspaceMcpAddCmd.Flags().String("server-config", "", "Server entry as JSON (avoid: lands in shell history)")
	workspaceMcpAddCmd.Flags().Bool("server-config-stdin", false, "Read the server entry JSON from stdin")
	workspaceMcpAddCmd.Flags().String("server-config-file", "", "Read the server entry JSON from a file")
	workspaceMcpAddCmd.Flags().String("output", "json", "Output format: table or json")
	workspaceMcpUpdateCmd.Flags().String("name", "", "New server name")
	workspaceMcpUpdateCmd.Flags().String("server-config", "", "Replacement server entry as JSON (avoid: lands in shell history)")
	workspaceMcpUpdateCmd.Flags().Bool("server-config-stdin", false, "Read the replacement server entry JSON from stdin")
	workspaceMcpUpdateCmd.Flags().String("server-config-file", "", "Read the replacement server entry JSON from a file")
	workspaceMcpUpdateCmd.Flags().String("output", "json", "Output format: table or json")
	workspaceMcpRemoveCmd.Flags().String("output", "json", "Output format: table or json")
}

// workspaceSummary is the subset of fields the CLI needs from /api/workspaces
// to drive list and switch. Keeping it here (instead of using the full
// WorkspaceResponse) avoids a dependency on the handler package.
type workspaceSummary struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Slug string `json:"slug"`
}

// fetchWorkspaces lists all workspaces the authenticated user belongs to. It
// is shared by `list` and `switch` so both see the same access-controlled view
// of workspaces.
func fetchWorkspaces(ctx context.Context, cmd *cobra.Command) ([]workspaceSummary, error) {
	serverURL := resolveServerURL(cmd)
	token := resolveToken(cmd)
	if token == "" {
		return nil, fmt.Errorf("not authenticated: run 'multica login' first%s", daemonPortOnlyContextHint())
	}

	client := cli.NewAPIClient(serverURL, "", token)
	if err := client.SetCACertFile(resolveCACertFile(cmd)); err != nil {
		return nil, err
	}
	var workspaces []workspaceSummary
	if err := client.GetJSON(ctx, "/api/workspaces", &workspaces); err != nil {
		return nil, fmt.Errorf("list workspaces: %w", err)
	}
	return workspaces, nil
}

func runWorkspaceList(cmd *cobra.Command, _ []string) error {
	ctx, cancel := cli.APIContext(context.Background())
	defer cancel()

	workspaces, err := fetchWorkspaces(ctx, cmd)
	if err != nil {
		return err
	}

	output, _ := cmd.Flags().GetString("output")
	if output == "json" {
		return cli.PrintJSON(os.Stdout, workspaces)
	}

	if len(workspaces) == 0 {
		fmt.Fprintln(os.Stderr, "No workspaces found.")
		return nil
	}

	currentID := resolveWorkspaceID(cmd)
	fullID, _ := cmd.Flags().GetBool("full-id")
	w := tabwriter.NewWriter(os.Stdout, 0, 4, 2, ' ', 0)
	fmt.Fprintln(w, "\tID\tNAME\tSLUG")
	for _, ws := range workspaces {
		marker := " "
		if ws.ID == currentID {
			marker = "*"
		}
		fmt.Fprintf(w, "%s\t%s\t%s\t%s\n", marker, displayID(ws.ID, fullID), ws.Name, ws.Slug)
	}
	if err := w.Flush(); err != nil {
		return err
	}
	if currentID != "" {
		fmt.Fprintln(os.Stderr, "\n* = current default workspace (use 'multica workspace switch <id|slug|prefix>' to change)")
	} else {
		fmt.Fprintln(os.Stderr, "\nNo default workspace set. Use 'multica workspace switch <id|slug|prefix>' to pick one.")
	}
	fmt.Fprintln(os.Stderr, "Tip: pass the ID column, SLUG, or full UUID (--full-id) to 'workspace get/update/switch'.")
	return nil
}

func buildWorkspaceCreateBody(cmd *cobra.Command) (map[string]any, error) {
	name, _ := cmd.Flags().GetString("name")
	if strings.TrimSpace(name) == "" {
		return nil, fmt.Errorf("--name is required")
	}

	// The server requires both name and slug (POST /api/workspaces returns 400
	// without them) and the slug is immutable after creation, so it must be
	// chosen explicitly here rather than silently omitted.
	slug, _ := cmd.Flags().GetString("slug")
	if strings.TrimSpace(slug) == "" {
		return nil, fmt.Errorf("--slug is required")
	}

	// A single stdin stream cannot feed two fields: whichever field reads first
	// drains it and the other gets EOF. Reject the ambiguous combination up
	// front instead of surfacing a misleading "content is empty" error.
	descStdin, _ := cmd.Flags().GetBool("description-stdin")
	ctxStdin, _ := cmd.Flags().GetBool("context-stdin")
	if descStdin && ctxStdin {
		return nil, fmt.Errorf("--description-stdin and --context-stdin cannot be combined; a single stdin cannot feed both fields — pass one of them inline")
	}

	body := map[string]any{"name": name, "slug": slug}
	if cmd.Flags().Changed("description") || cmd.Flags().Changed("description-stdin") {
		desc, _, err := resolveTextFlag(cmd, "description")
		if err != nil {
			return nil, err
		}
		body["description"] = desc
	}
	if cmd.Flags().Changed("context") || cmd.Flags().Changed("context-stdin") {
		ctxText, _, err := resolveTextFlag(cmd, "context")
		if err != nil {
			return nil, err
		}
		body["context"] = ctxText
	}
	if cmd.Flags().Changed("issue-prefix") {
		v, _ := cmd.Flags().GetString("issue-prefix")
		if strings.TrimSpace(v) == "" {
			return nil, fmt.Errorf("--issue-prefix cannot be empty; omit it to use the server-generated prefix")
		}
		body["issue_prefix"] = v
	}
	return body, nil
}

func runWorkspaceCreate(cmd *cobra.Command, _ []string) error {
	body, err := buildWorkspaceCreateBody(cmd)
	if err != nil {
		return err
	}

	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}
	client.WorkspaceID = ""

	ctx, cancel := cli.APIContext(context.Background())
	defer cancel()

	var ws map[string]any
	if err := client.PostJSON(ctx, "/api/workspaces", body, &ws); err != nil {
		return fmt.Errorf("create workspace: %w", err)
	}
	return printWorkspace(cmd, ws)
}

// resolveWorkspaceByIDOrSlug looks up a workspace in the caller's accessible
// list by full UUID, slug (case-insensitive), or short UUID prefix (≥4 hex
// chars). The matching order is exact UUID → exact slug → prefix, so a slug
// that happens to be a hex string can never be shadowed by a colliding UUID
// prefix. Returns an error if no workspace matches, which doubles as the
// "access denied / does not exist" check — the server only returns workspaces
// the user is a member of, so a match implies access.
func resolveWorkspaceByIDOrSlug(workspaces []workspaceSummary, target string) (workspaceSummary, error) {
	target = strings.TrimSpace(target)
	if target == "" {
		return workspaceSummary{}, fmt.Errorf("workspace id, slug, or id prefix is required")
	}
	// Slug comparison is case-insensitive (slugs are stored lowercase on the
	// server, but tolerate user-typed uppercase). UUIDs are also case-
	// insensitive in canonical form, so the lowering is safe for both.
	lowered := strings.ToLower(target)
	for _, ws := range workspaces {
		if strings.ToLower(ws.ID) == lowered {
			return ws, nil
		}
	}
	for _, ws := range workspaces {
		if ws.Slug != "" && strings.ToLower(ws.Slug) == lowered {
			return ws, nil
		}
	}

	// Fall back to short UUID prefix matching, so values copied from
	// `workspace list`'s default (truncated) ID column round-trip back into
	// get/update/switch. normalizeUUIDPrefix enforces ≥4 hex chars to avoid
	// surprises from arbitrary substrings.
	if prefix, err := normalizeUUIDPrefix(target); err == nil {
		matches := make([]workspaceSummary, 0, 1)
		for _, ws := range workspaces {
			if strings.HasPrefix(compactUUID(ws.ID), prefix) {
				matches = append(matches, ws)
			}
		}
		switch len(matches) {
		case 0:
			// fall through to the not-found error below
		case 1:
			return matches[0], nil
		default:
			return workspaceSummary{}, ambiguousWorkspacePrefixError(target, matches)
		}
	}

	return workspaceSummary{}, fmt.Errorf("workspace %q not found or you do not have access; run 'multica workspace list' to see options", target)
}

func ambiguousWorkspacePrefixError(input string, matches []workspaceSummary) error {
	parts := make([]string, 0, len(matches))
	for _, m := range matches {
		label := m.Name
		if m.Slug != "" {
			label = fmt.Sprintf("%s (%s)", m.Name, m.Slug)
		}
		parts = append(parts, fmt.Sprintf("  %s  %s", m.ID, label))
	}
	return fmt.Errorf("ambiguous workspace id prefix %q; matches:\n%s\nUse more characters, the slug, or the full UUID", input, strings.Join(parts, "\n"))
}

// resolveWorkspaceRef fetches the caller's workspaces and resolves the input
// (UUID, slug, or short UUID prefix) to a workspaceSummary. Shared by
// `workspace get`, `workspace update`, `workspace member list`, and
// `workspace switch` so all four accept the same identifiers users see in
// `workspace list`.
func resolveWorkspaceRef(ctx context.Context, cmd *cobra.Command, input string) (workspaceSummary, error) {
	target := strings.TrimSpace(input)
	if target == "" {
		return workspaceSummary{}, fmt.Errorf("workspace id, slug, or id prefix is required")
	}
	workspaces, err := fetchWorkspaces(ctx, cmd)
	if err != nil {
		return workspaceSummary{}, err
	}
	return resolveWorkspaceByIDOrSlug(workspaces, target)
}

func runWorkspaceSwitch(cmd *cobra.Command, args []string) error {
	if err := requireHumanLocalCommand("workspace switch"); err != nil {
		return err
	}
	ctx, cancel := cli.APIContext(context.Background())
	defer cancel()

	ws, err := resolveWorkspaceRef(ctx, cmd, args[0])
	if err != nil {
		return err
	}

	profile := resolveProfile(cmd)
	cfg, err := cli.LoadCLIConfigForProfile(profile)
	if err != nil {
		return err
	}
	cfg.WorkspaceID = ws.ID
	if err := cli.SaveCLIConfigForProfile(cfg, profile); err != nil {
		return err
	}

	fmt.Fprintf(os.Stdout, "Switched to workspace: %s (%s)\n", ws.Name, ws.ID)
	return nil
}

// resolveWorkspaceArg returns the canonical UUID for a workspace command that
// takes an optional `[workspace-id]` arg. When the arg is supplied it is
// resolved against the caller's workspace list (UUID, slug, or short prefix);
// when omitted it falls back to the standard --workspace-id / env / profile
// resolution chain — the caller is responsible for guarding against the empty
// case. A full UUID is forwarded as-is to avoid an extra /api/workspaces
// round trip; access control is enforced by the downstream endpoint.
func resolveWorkspaceArg(cmd *cobra.Command, args []string) (string, error) {
	if len(args) > 0 {
		trimmed := strings.TrimSpace(args[0])
		if uuidRegexp.MatchString(trimmed) {
			return trimmed, nil
		}
		ctx, cancel := cli.APIContext(context.Background())
		defer cancel()
		ws, err := resolveWorkspaceRef(ctx, cmd, trimmed)
		if err != nil {
			return "", err
		}
		return ws.ID, nil
	}
	return resolveWorkspaceID(cmd), nil
}

func runWorkspaceGet(cmd *cobra.Command, args []string) error {
	wsID, err := resolveWorkspaceArg(cmd, args)
	if err != nil {
		return err
	}
	if wsID == "" {
		return fmt.Errorf("workspace ID is required: pass an id/slug/prefix as argument or set MULTICA_WORKSPACE_ID")
	}

	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}

	ctx, cancel := cli.APIContext(context.Background())
	defer cancel()

	var ws map[string]any
	if err := client.GetJSON(ctx, "/api/workspaces/"+wsID, &ws); err != nil {
		return fmt.Errorf("get workspace: %w", err)
	}

	return printWorkspace(cmd, ws)
}

func printWorkspace(cmd *cobra.Command, ws map[string]any) error {
	output, _ := cmd.Flags().GetString("output")
	if output == "table" {
		desc := strVal(ws, "description")
		if utf8.RuneCountInString(desc) > 60 {
			runes := []rune(desc)
			desc = string(runes[:57]) + "..."
		}
		wsContext := strVal(ws, "context")
		if utf8.RuneCountInString(wsContext) > 60 {
			runes := []rune(wsContext)
			wsContext = string(runes[:57]) + "..."
		}
		headers := []string{"ID", "NAME", "SLUG", "DESCRIPTION", "CONTEXT"}
		rows := [][]string{{
			strVal(ws, "id"),
			strVal(ws, "name"),
			strVal(ws, "slug"),
			desc,
			wsContext,
		}}
		cli.PrintTable(os.Stdout, headers, rows)
		return nil
	}

	return cli.PrintJSON(os.Stdout, ws)
}

// buildWorkspaceUpdateBody assembles the PATCH payload from the flags the
// caller actually set, mirroring server/internal/handler/workspace.go's
// UpdateWorkspaceRequest. Only fields whose flag is Changed() are emitted, so
// the caller cannot accidentally clobber a field they did not pass.
func buildWorkspaceUpdateBody(cmd *cobra.Command) (map[string]any, error) {
	body := map[string]any{}
	if cmd.Flags().Changed("name") {
		v, _ := cmd.Flags().GetString("name")
		body["name"] = v
	}
	if cmd.Flags().Changed("description") || cmd.Flags().Changed("description-stdin") {
		desc, _, err := resolveTextFlag(cmd, "description")
		if err != nil {
			return nil, err
		}
		body["description"] = desc
	}
	if cmd.Flags().Changed("context") || cmd.Flags().Changed("context-stdin") {
		ctxText, _, err := resolveTextFlag(cmd, "context")
		if err != nil {
			return nil, err
		}
		body["context"] = ctxText
	}
	if cmd.Flags().Changed("issue-prefix") {
		v, _ := cmd.Flags().GetString("issue-prefix")
		// The handler silently skips an empty prefix (workspace.go:274), so
		// `--issue-prefix ""` would otherwise return 200 without changing
		// anything. Reject it here so the failure is visible.
		if strings.TrimSpace(v) == "" {
			return nil, fmt.Errorf("--issue-prefix cannot be empty; clearing the prefix is not supported")
		}
		body["issue_prefix"] = v
	}
	if cmd.Flags().Changed("discoverable") {
		value, _ := cmd.Flags().GetString("discoverable")
		parsed, err := parseBoolFlagValue("--discoverable", value)
		if err != nil {
			return nil, err
		}
		body["discoverable"] = parsed
	}
	return body, nil
}

func parseBoolFlagValue(name, value string) (bool, error) {
	switch strings.ToLower(strings.TrimSpace(value)) {
	case "true":
		return true, nil
	case "false":
		return false, nil
	default:
		return false, fmt.Errorf("%s must be true or false", name)
	}
}

func runWorkspaceUpdate(cmd *cobra.Command, args []string) error {
	wsID, err := resolveWorkspaceArg(cmd, args)
	if err != nil {
		return err
	}
	if wsID == "" {
		return fmt.Errorf("workspace ID is required: pass an id/slug/prefix as argument or set MULTICA_WORKSPACE_ID")
	}

	body, err := buildWorkspaceUpdateBody(cmd)
	if err != nil {
		return err
	}

	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}

	ctx, cancel := cli.APIContext(context.Background())
	defer cancel()

	// settings is replaced wholesale by the server, so the NAS toggle merges
	// into the workspace's current settings rather than sending only the key.
	if cmd.Flags().Changed("nas-enabled") {
		value, _ := cmd.Flags().GetString("nas-enabled")
		enabled, err := parseBoolFlagValue("--nas-enabled", value)
		if err != nil {
			return err
		}
		var current map[string]any
		if err := client.GetJSON(ctx, "/api/workspaces/"+wsID, &current); err != nil {
			return fmt.Errorf("load workspace settings: %w", err)
		}
		settings, _ := current["settings"].(map[string]any)
		if settings == nil {
			settings = map[string]any{}
		}
		settings["nas_enabled"] = enabled
		body["settings"] = settings
	}

	if len(body) == 0 {
		return fmt.Errorf("no fields to update; use --name, --description, --context, --issue-prefix, --discoverable, or --nas-enabled")
	}

	var ws map[string]any
	if err := client.PatchJSON(ctx, "/api/workspaces/"+wsID, body, &ws); err != nil {
		return fmt.Errorf("update workspace: %w", err)
	}

	return printWorkspace(cmd, ws)
}

func runWorkspaceMcpList(cmd *cobra.Command, args []string) error {
	wsID, err := resolveWorkspaceArg(cmd, args)
	if err != nil {
		return err
	}
	if wsID == "" {
		return fmt.Errorf("workspace ID is required: pass an id/slug/prefix as argument or set MULTICA_WORKSPACE_ID")
	}

	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}

	ctx, cancel := cli.APIContext(context.Background())
	defer cancel()

	var servers []workspaceMcpServer
	if err := client.GetJSON(ctx, "/api/workspaces/"+wsID+"/mcp-servers", &servers); err != nil {
		return fmt.Errorf("list workspace mcp servers: %w", err)
	}

	return printWorkspaceMcpServers(cmd, servers)
}

func runWorkspaceMcpAdd(cmd *cobra.Command, args []string) error {
	serverName := strings.TrimSpace(args[0])
	if serverName == "" {
		return fmt.Errorf("server name must not be empty")
	}
	wsID, err := resolveWorkspaceArg(cmd, args[1:])
	if err != nil {
		return err
	}
	if wsID == "" {
		return fmt.Errorf("workspace ID is required: pass an id/slug/prefix as argument or set MULTICA_WORKSPACE_ID")
	}

	entry, ok, err := resolveMcpJSONObject(cmd, "server-config", false)
	if err != nil {
		return err
	}
	if !ok {
		return fmt.Errorf("one of --server-config, --server-config-stdin, or --server-config-file is required")
	}

	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}

	ctx, cancel := cli.APIContext(context.Background())
	defer cancel()

	var server workspaceMcpServer
	body := map[string]any{"name": serverName, "config": entry}
	if err := client.PostJSON(ctx, "/api/workspaces/"+wsID+"/mcp-servers", body, &server); err != nil {
		return fmt.Errorf("add workspace mcp server: %w", err)
	}

	return printWorkspaceMcpServers(cmd, []workspaceMcpServer{server})
}

func runWorkspaceMcpUpdate(cmd *cobra.Command, args []string) error {
	serverID := strings.TrimSpace(args[0])
	if serverID == "" {
		return fmt.Errorf("server ID must not be empty")
	}
	wsID, err := resolveWorkspaceArg(cmd, args[1:])
	if err != nil {
		return err
	}
	if wsID == "" {
		return fmt.Errorf("workspace ID is required: pass an id/slug/prefix as argument or set MULTICA_WORKSPACE_ID")
	}

	body := map[string]any{}
	if cmd.Flags().Changed("name") {
		name, _ := cmd.Flags().GetString("name")
		body["name"] = strings.TrimSpace(name)
	}
	entry, ok, err := resolveMcpJSONObject(cmd, "server-config", false)
	if err != nil {
		return err
	}
	if ok {
		body["config"] = entry
	}
	if len(body) == 0 {
		return fmt.Errorf("nothing to update; pass --name and/or one of --server-config, --server-config-stdin, --server-config-file")
	}

	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}

	ctx, cancel := cli.APIContext(context.Background())
	defer cancel()

	var server workspaceMcpServer
	path := "/api/workspaces/" + wsID + "/mcp-servers/" + url.PathEscape(serverID)
	if err := client.PutJSON(ctx, path, body, &server); err != nil {
		return fmt.Errorf("update workspace mcp server: %w", err)
	}

	return printWorkspaceMcpServers(cmd, []workspaceMcpServer{server})
}

func runWorkspaceMcpRemove(cmd *cobra.Command, args []string) error {
	serverID := strings.TrimSpace(args[0])
	if serverID == "" {
		return fmt.Errorf("server ID must not be empty")
	}
	wsID, err := resolveWorkspaceArg(cmd, args[1:])
	if err != nil {
		return err
	}
	if wsID == "" {
		return fmt.Errorf("workspace ID is required: pass an id/slug/prefix as argument or set MULTICA_WORKSPACE_ID")
	}

	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}

	ctx, cancel := cli.APIContext(context.Background())
	defer cancel()

	path := "/api/workspaces/" + wsID + "/mcp-servers/" + url.PathEscape(serverID)
	if err := client.DeleteJSON(ctx, path); err != nil {
		return fmt.Errorf("remove workspace mcp server: %w", err)
	}

	fmt.Fprintf(os.Stdout, "removed MCP server %s\n", serverID)
	return nil
}

// workspaceMcpServer is the CLI's half of the write-only boundary. Decoding
// into named fields — rather than a map[string]any that gets re-encoded —
// means a server that regressed to returning a stored entry, or a `url` /
// `headers` inside one, cannot reach stdout through ANY output format. Fields
// not declared here are dropped by encoding/json.
type workspaceMcpServer struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Transport string `json:"transport"`
	// Only set on an agent's assignment list; nil in the workspace library.
	Enabled *bool `json:"enabled,omitempty"`
}

// printWorkspaceMcpServers renders an MCP server list. There is no entry to
// print in either format: the API never returns a stored configuration, and
// the type above is what guarantees this command cannot print one even if the
// API changed its mind.
func printWorkspaceMcpServers(cmd *cobra.Command, servers []workspaceMcpServer) error {
	output, _ := cmd.Flags().GetString("output")
	if output != "table" {
		return cli.PrintJSON(os.Stdout, servers)
	}

	if len(servers) == 0 {
		fmt.Fprintln(os.Stdout, "no MCP servers")
		return nil
	}
	rows := make([][]string, 0, len(servers))
	for _, server := range servers {
		status := ""
		if server.Enabled != nil {
			status = "enabled"
			if !*server.Enabled {
				status = "disabled"
			}
		}
		rows = append(rows, []string{server.ID, server.Name, server.Transport, status})
	}
	cli.PrintTable(os.Stdout, []string{"ID", "NAME", "TRANSPORT", "STATUS"}, rows)
	return nil
}

func runWorkspaceMembers(cmd *cobra.Command, args []string) error {
	wsID, err := resolveWorkspaceArg(cmd, args)
	if err != nil {
		return err
	}
	if wsID == "" {
		return fmt.Errorf("workspace ID is required: pass an id/slug/prefix as argument or set MULTICA_WORKSPACE_ID")
	}

	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}

	ctx, cancel := cli.APIContext(context.Background())
	defer cancel()

	var members []map[string]any
	if err := client.GetJSON(ctx, "/api/workspaces/"+wsID+"/members", &members); err != nil {
		return fmt.Errorf("list members: %w", err)
	}

	output, _ := cmd.Flags().GetString("output")
	if output == "json" {
		return cli.PrintJSON(os.Stdout, members)
	}

	headers := []string{"USER ID", "NAME", "EMAIL", "ROLE"}
	rows := make([][]string, 0, len(members))
	for _, m := range members {
		rows = append(rows, []string{
			strVal(m, "user_id"),
			strVal(m, "name"),
			strVal(m, "email"),
			strVal(m, "role"),
		})
	}
	cli.PrintTable(os.Stdout, headers, rows)
	return nil
}

func runWorkspaceMemberInvite(cmd *cobra.Command, args []string) error {
	email := strings.ToLower(strings.TrimSpace(args[0]))
	if email == "" {
		return fmt.Errorf("email is required")
	}

	// Validate the role client-side to fail fast with a clear message; the
	// server enforces the same rule (normalizeMemberRole rejects unknown roles
	// and CreateInvitation refuses owner). Keep the accepted set in sync.
	role, _ := cmd.Flags().GetString("role")
	role = strings.ToLower(strings.TrimSpace(role))
	if role == "" {
		role = "member"
	}
	switch role {
	case "member", "admin":
	case "owner":
		return fmt.Errorf("cannot invite as owner; use --role member or --role admin")
	default:
		return fmt.Errorf("invalid --role %q; expected member or admin", role)
	}

	wsID, err := resolveWorkspaceArg(cmd, args[1:])
	if err != nil {
		return err
	}
	if wsID == "" {
		return fmt.Errorf("workspace ID is required: pass an id/slug/prefix as argument or set MULTICA_WORKSPACE_ID")
	}

	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}

	ctx, cancel := cli.APIContext(context.Background())
	defer cancel()

	body := map[string]any{"email": email, "role": role}
	var inv map[string]any
	if err := client.PostJSON(ctx, "/api/workspaces/"+wsID+"/members", body, &inv); err != nil {
		return fmt.Errorf("invite member: %w", err)
	}

	output, _ := cmd.Flags().GetString("output")
	if output == "json" {
		return cli.PrintJSON(os.Stdout, inv)
	}

	fmt.Fprintf(os.Stdout, "Invitation sent to %s (role: %s, status: %s)\n",
		strVal(inv, "invitee_email"), strVal(inv, "role"), strVal(inv, "status"))
	return nil
}

// resolveWorkspaceMemberRef resolves a member id or an email address to a
// member id. Ids pass through untouched; an email is matched against the
// workspace's member list.
func resolveWorkspaceMemberRef(ctx context.Context, client *cli.APIClient, wsID, ref string) (string, error) {
	ref = strings.TrimSpace(ref)
	if ref == "" {
		return "", fmt.Errorf("member id or email is required")
	}
	if !strings.Contains(ref, "@") {
		return ref, nil
	}
	var members []map[string]any
	if err := client.GetJSON(ctx, "/api/workspaces/"+wsID+"/members", &members); err != nil {
		return "", fmt.Errorf("list members: %w", err)
	}
	for _, member := range members {
		if strings.EqualFold(strVal(member, "email"), ref) {
			if id := strVal(member, "id"); id != "" {
				return id, nil
			}
		}
	}
	return "", fmt.Errorf("member %q not found in this workspace", ref)
}

func runWorkspaceLeave(cmd *cobra.Command, args []string) error {
	wsID, err := resolveWorkspaceArg(cmd, args)
	if err != nil {
		return err
	}
	if wsID == "" {
		return fmt.Errorf("workspace ID is required: pass an id/slug/prefix as argument or set MULTICA_WORKSPACE_ID")
	}
	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}
	ctx, cancel := cli.APIContext(context.Background())
	defer cancel()
	if err := client.PostJSON(ctx, "/api/workspaces/"+wsID+"/leave", map[string]any{}, nil); err != nil {
		return fmt.Errorf("leave workspace: %w", err)
	}
	fmt.Fprintf(os.Stdout, "Left workspace %s\n", wsID)
	return nil
}

func runWorkspaceTransferOwnership(cmd *cobra.Command, args []string) error {
	demoteTo, _ := cmd.Flags().GetString("demote-to")
	demoteTo = strings.ToLower(strings.TrimSpace(demoteTo))
	if demoteTo != "admin" && demoteTo != "member" {
		return fmt.Errorf("--demote-to must be admin or member")
	}
	wsID, err := resolveWorkspaceArg(cmd, args[1:])
	if err != nil {
		return err
	}
	if wsID == "" {
		return fmt.Errorf("workspace ID is required: pass an id/slug/prefix as argument or set MULTICA_WORKSPACE_ID")
	}
	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}
	ctx, cancel := cli.APIContext(context.Background())
	defer cancel()

	memberID, err := resolveWorkspaceMemberRef(ctx, client, wsID, args[0])
	if err != nil {
		return err
	}
	body := map[string]any{"target_member_id": memberID, "demote_self_to": demoteTo}
	var resp map[string]any
	if err := client.PostJSON(ctx, "/api/workspaces/"+wsID+"/transfer-ownership", body, &resp); err != nil {
		return fmt.Errorf("transfer ownership: %w", err)
	}
	output, _ := cmd.Flags().GetString("output")
	if output == "json" {
		return cli.PrintJSON(os.Stdout, resp)
	}
	target, _ := resp["target"].(map[string]any)
	actor, _ := resp["actor"].(map[string]any)
	fmt.Fprintf(os.Stdout, "Ownership transferred to %s (%s); you are now %s\n",
		strVal(target, "name"), strVal(target, "email"), strVal(actor, "role"))
	return nil
}

func runWorkspaceMemberRole(cmd *cobra.Command, args []string) error {
	role, _ := cmd.Flags().GetString("role")
	role = strings.ToLower(strings.TrimSpace(role))
	switch role {
	case "owner", "admin", "member":
	case "":
		return fmt.Errorf("--role is required (owner, admin, or member)")
	default:
		return fmt.Errorf("invalid --role %q; expected owner, admin, or member", role)
	}
	wsID, err := resolveWorkspaceArg(cmd, args[1:])
	if err != nil {
		return err
	}
	if wsID == "" {
		return fmt.Errorf("workspace ID is required: pass an id/slug/prefix as argument or set MULTICA_WORKSPACE_ID")
	}
	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}
	ctx, cancel := cli.APIContext(context.Background())
	defer cancel()

	memberID, err := resolveWorkspaceMemberRef(ctx, client, wsID, args[0])
	if err != nil {
		return err
	}
	var member map[string]any
	if err := client.PatchJSON(ctx, "/api/workspaces/"+wsID+"/members/"+memberID, map[string]any{"role": role}, &member); err != nil {
		return fmt.Errorf("update member role: %w", err)
	}
	fmt.Fprintf(os.Stdout, "Set %s (%s) to %s\n", strVal(member, "name"), strVal(member, "email"), strVal(member, "role"))
	return nil
}

func runWorkspaceMemberRemove(cmd *cobra.Command, args []string) error {
	wsID, err := resolveWorkspaceArg(cmd, args[1:])
	if err != nil {
		return err
	}
	if wsID == "" {
		return fmt.Errorf("workspace ID is required: pass an id/slug/prefix as argument or set MULTICA_WORKSPACE_ID")
	}
	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}
	ctx, cancel := cli.APIContext(context.Background())
	defer cancel()

	memberID, err := resolveWorkspaceMemberRef(ctx, client, wsID, args[0])
	if err != nil {
		return err
	}
	if err := client.DeleteJSON(ctx, "/api/workspaces/"+wsID+"/members/"+memberID); err != nil {
		return fmt.Errorf("remove member: %w", err)
	}
	fmt.Fprintf(os.Stdout, "Removed member %s\n", memberID)
	return nil
}

func runWorkspaceJoinRequestsList(cmd *cobra.Command, args []string) error {
	wsID, err := resolveWorkspaceArg(cmd, args)
	if err != nil {
		return err
	}
	if wsID == "" {
		return fmt.Errorf("workspace ID is required: pass an id/slug/prefix as argument or set MULTICA_WORKSPACE_ID")
	}
	status, _ := cmd.Flags().GetString("status")
	status = strings.ToLower(strings.TrimSpace(status))
	if status != "pending" && status != "all" {
		return fmt.Errorf("--status must be pending or all")
	}
	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}
	ctx, cancel := cli.APIContext(context.Background())
	defer cancel()

	var resp struct {
		Items []map[string]any `json:"items"`
		Total int64            `json:"total"`
	}
	if err := client.GetJSON(ctx, "/api/workspaces/"+wsID+"/join-requests?status="+url.QueryEscape(status), &resp); err != nil {
		return fmt.Errorf("list join requests: %w", err)
	}
	output, _ := cmd.Flags().GetString("output")
	if output == "json" {
		return cli.PrintJSON(os.Stdout, resp)
	}
	rows := make([][]string, 0, len(resp.Items))
	for _, item := range resp.Items {
		rows = append(rows, []string{
			strVal(item, "id"),
			strVal(item, "user_name"),
			strVal(item, "user_email"),
			strVal(item, "status"),
			strVal(item, "created_at"),
		})
	}
	cli.PrintTable(os.Stdout, []string{"ID", "APPLICANT", "EMAIL", "STATUS", "CREATED"}, rows)
	return nil
}

func runWorkspaceJoinRequestsApprove(cmd *cobra.Command, args []string) error {
	role, _ := cmd.Flags().GetString("role")
	role = strings.ToLower(strings.TrimSpace(role))
	if role != "member" && role != "admin" {
		return fmt.Errorf("--role must be member or admin")
	}
	note, _ := cmd.Flags().GetString("note")
	wsID, err := resolveWorkspaceArg(cmd, args[1:])
	if err != nil {
		return err
	}
	if wsID == "" {
		return fmt.Errorf("workspace ID is required: pass an id/slug/prefix as argument or set MULTICA_WORKSPACE_ID")
	}
	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}
	ctx, cancel := cli.APIContext(context.Background())
	defer cancel()

	body := map[string]any{"role": role, "review_note": note}
	var resp map[string]any
	if err := client.PostJSON(ctx, "/api/workspaces/"+wsID+"/join-requests/"+args[0]+"/approve", body, &resp); err != nil {
		return fmt.Errorf("approve join request: %w", err)
	}
	request, _ := resp["request"].(map[string]any)
	fmt.Fprintf(os.Stdout, "Approved join request %s (role: %s)\n", strVal(request, "id"), role)
	return nil
}

func runWorkspaceJoinRequestsReject(cmd *cobra.Command, args []string) error {
	note, _ := cmd.Flags().GetString("note")
	wsID, err := resolveWorkspaceArg(cmd, args[1:])
	if err != nil {
		return err
	}
	if wsID == "" {
		return fmt.Errorf("workspace ID is required: pass an id/slug/prefix as argument or set MULTICA_WORKSPACE_ID")
	}
	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}
	ctx, cancel := cli.APIContext(context.Background())
	defer cancel()

	body := map[string]any{"review_note": note}
	var resp map[string]any
	if err := client.PostJSON(ctx, "/api/workspaces/"+wsID+"/join-requests/"+args[0]+"/reject", body, &resp); err != nil {
		return fmt.Errorf("reject join request: %w", err)
	}
	request, _ := resp["request"].(map[string]any)
	fmt.Fprintf(os.Stdout, "Rejected join request %s\n", strVal(request, "id"))
	return nil
}
