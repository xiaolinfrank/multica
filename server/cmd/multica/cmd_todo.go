package main

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net/url"
	"regexp"
	"strconv"
	"strings"

	"github.com/spf13/cobra"

	"github.com/multica-ai/multica/server/internal/cli"
)

var todoCmd = &cobra.Command{
	Use:   "todo",
	Short: "Manage personal reminders and team todos",
	Long: "Use todos for personal reminders and work that people need to follow up on.\n" +
		"A todo can track a recurring check, a reviewer's request for material, or\n" +
		"a decision an agent needs from its owner.\n\n" +
		"Humans are the only assignees. Work that an agent should execute belongs in\n" +
		"an issue; `todo promote` turns a todo into one. Agents may create, read and\n" +
		"update their own open todos, but cannot mark a human's todo complete or\n" +
		"reopen it.",
}

const todoLong = `Team todos are shared with the workspace by default.

By default a todo is visible to every non-guest member whose projects allow
it. Use --private for a personal reminder only you can see; a private todo can
only be assigned to yourself.

Linked ownership: --project, --module, --work-item and --cockpit-node are
bidirectionally synchronized. Passing the finest target fills the rest from its
ancestry (an L3 work item fills project and module; an L4+ node fills its L3
ancestor), and an L1 project clears any stale module/work-item link. On
` + "`todo list`" + `, --cockpit-node matches that node's descendants too.

` + "`--issue`" + ` without an explicit scope inherits the issue's complete ownership
(work item, else module, else project) plus the matching cockpit node. An
explicit scope flag always wins over that inheritance.

Todo references accept a code (TD-12 or '#TD-12'), full UUID, or short UUID
prefix (at least 4 hex characters). --project accepts a UUID or short prefix. --module accepts a
UUID, short prefix, or module title. --work-item and --cockpit-node accept a
UUID or cockpit code (e.g. 01.02.01). --assignee accepts "me" or a member user
id. --issue accepts an issue UUID or identifier (e.g. BIO-1157).`

func init() {
	todoCmd.GroupID = groupCore
	todoCmd.AddCommand(
		newTodoListCommand(),
		newTodoGetCommand(),
		newTodoSummaryCommand(),
		newTodoCreateCommand(),
		newTodoUpdateCommand(),
		newTodoReorderCommand(),
		newTodoCompleteCommand(),
		newTodoReopenCommand(),
		newTodoPromoteCommand(),
		newTodoDeleteCommand(),
	)
}

func todoClient(cmd *cobra.Command) (*cli.APIClient, context.Context, context.CancelFunc, error) {
	client, err := newAPIClient(cmd)
	if err != nil {
		return nil, nil, nil, err
	}
	ctx, cancel := cli.APIContext(context.Background())
	return client, ctx, cancel, nil
}

func printTodoResult(cmd *cobra.Command, value any) error {
	output, _ := cmd.Flags().GetString("output")
	if output == "" || output == "json" {
		encoded, err := json.MarshalIndent(value, "", "  ")
		if err != nil {
			return err
		}
		fmt.Println(string(encoded))
		return nil
	}
	fullID, _ := cmd.Flags().GetBool("full-id")
	fmt.Println(formatTodoTableWithFullID(value, fullID))
	return nil
}

func formatTodoTable(value any) string {
	return formatTodoTableWithFullID(value, false)
}

func shortTodoID(id string) string {
	if len(id) <= 13 {
		return id
	}
	// Todos use time-ordered UUIDv7: the first 8 hex chars share a ~16s bucket,
	// so showing the first two UUID segments (13 chars, down to the millisecond)
	// keeps table prefixes copy-pasteable into `todo get/update/complete`.
	return id[:13]
}

func formatTodoTableWithFullID(value any, fullID bool) string {
	if result, ok := value.(todoReorderResult); ok {
		return fmt.Sprintf("UPDATED\n%d", result.Updated)
	}
	rows, ok := todoRows(value)
	if !ok {
		if promoted := formatTodoPromoted(value, fullID); promoted != "" {
			return promoted
		}
		if summary := formatTodoSummaryTable(value); summary != "" {
			return summary
		}
	}
	if len(rows) == 0 {
		return "No todos."
	}
	var b strings.Builder
	fmt.Fprintf(&b, "%-13s  ", "CODE")
	if fullID {
		fmt.Fprintf(&b, "%-36s  ", "ID")
	}
	const columns = "%-30s  %-12s  %-8s  %-16s  %-10s  %s\n"
	fmt.Fprintf(&b, columns, "SCOPE", "STATUS", "PRIORITY", "DUE", "ISSUE", "TITLE")
	for _, item := range rows {
		id := strVal(item, "id")
		code := strVal(item, "code")
		if code == "" {
			code = shortTodoID(id)
		}
		fmt.Fprintf(&b, "%-13s  ", code)
		if fullID {
			fmt.Fprintf(&b, "%-36s  ", id)
		}
		due := labelOrDash(joinNonEmpty(strVal(item, "due_date"), strVal(item, "due_time")))
		fmt.Fprintf(&b, columns, formatTodoScopeCell(item), formatTodoStatusCell(item),
			strVal(item, "priority"), due, formatTodoIssueCell(item), strVal(item, "title"))
	}
	return strings.TrimRight(b.String(), "\n")
}

func formatTodoStatusCell(item map[string]any) string {
	status := strVal(item, "status")
	if status != "open" {
		return status
	}
	rawAssignees, ok := item["assignees"].([]any)
	if !ok || len(rawAssignees) <= 1 {
		return status
	}
	done := 0
	for _, entry := range rawAssignees {
		if m, ok := entry.(map[string]any); ok {
			if s, ok := m["completed_at"].(string); ok && s != "" {
				done++
			}
		}
	}
	return fmt.Sprintf("open (%d/%d)", done, len(rawAssignees))
}

func cleanTodoAssigneeFlags(raw []string) []string {
	out := make([]string, 0, len(raw))
	for _, v := range raw {
		if s := strings.TrimSpace(v); s != "" {
			out = append(out, s)
		}
	}
	return out
}

// todoRows extracts the todo rows from a list response, a single todo, or a
// slice of todos. A promote response is not row-shaped and returns false.
func todoRows(value any) ([]map[string]any, bool) {
	switch typed := value.(type) {
	case []map[string]any:
		return typed, true
	case map[string]any:
		if rows, ok := typed["todos"].([]any); ok {
			out := make([]map[string]any, 0, len(rows))
			for _, row := range rows {
				if item, ok := row.(map[string]any); ok {
					out = append(out, item)
				}
			}
			return out, true
		}
		if id, ok := typed["id"].(string); ok && id != "" {
			return []map[string]any{typed}, true
		}
	}
	return nil, false
}

// formatTodoPromoted renders `todo promote`'s `{todo, issue}` response.
func formatTodoPromoted(value any, fullID bool) string {
	typed, ok := value.(map[string]any)
	if !ok {
		return ""
	}
	todo, hasTodo := typed["todo"].(map[string]any)
	issue, hasIssue := typed["issue"].(map[string]any)
	if !hasTodo || !hasIssue {
		return ""
	}
	var b strings.Builder
	identifier, title := strVal(issue, "identifier"), strVal(issue, "title")
	switch {
	case identifier != "" && title != "":
		fmt.Fprintf(&b, "Promoted to %s: %s\n", identifier, title)
	case identifier != "":
		fmt.Fprintf(&b, "Promoted to %s\n", identifier)
	default:
		fmt.Fprintf(&b, "Promoted to issue: %s\n", title)
	}
	b.WriteString(formatTodoTableWithFullID(todo, fullID))
	return b.String()
}

// formatTodoSummaryTable renders `todo summary`'s two-column counts.
func formatTodoSummaryTable(value any) string {
	typed, ok := value.(map[string]any)
	if !ok {
		return ""
	}
	if _, ok := typed["workspace_open"]; !ok {
		return ""
	}
	fields := []string{"my_open", "my_overdue", "from_agents_open", "assigned_by_me_open", "workspace_open"}
	var b strings.Builder
	fmt.Fprintf(&b, "%-20s  %s\n", "METRIC", "COUNT")
	for _, field := range fields {
		fmt.Fprintf(&b, "%-20s  %s\n", field, strVal(typed, field))
	}
	return strings.TrimRight(b.String(), "\n")
}

// formatTodoScopeCell mirrors the web row's finest-ownership rule: an L4+ node,
// an unbound branch, or a legacy L2 category without a module shows the node;
// otherwise the work item, module, then project is the filing target.
func formatTodoScopeCell(item map[string]any) string {
	projectID := strVal(item, "project_id")
	moduleID := strVal(item, "module_id")
	workItemID := strVal(item, "linked_work_item_id")
	cockpitNodeID := strVal(item, "linked_cockpit_node_id")
	level := todoIntVal(item, "linked_cockpit_node_level")
	code := strVal(item, "linked_cockpit_node_code")
	name := strVal(item, "linked_cockpit_node_name")
	hasCockpitNode := cockpitNodeID != "" || level > 0 || code != "" || name != ""
	matchesProject := level == 1 && projectID != "" && moduleID == "" && workItemID == ""
	matchesModule := level == 2 && moduleID != "" && workItemID == ""
	matchesWorkItem := workItemID != "" && (cockpitNodeID == "" || cockpitNodeID == workItemID) && level <= 3
	if hasCockpitNode && !matchesProject && !matchesModule && !matchesWorkItem {
		label := joinNonEmpty(code, name)
		if level > 0 && label != "" {
			return fmt.Sprintf("L%d %s", level, label)
		}
		return labelOrDash(label)
	}
	if workItemID != "" {
		return labelOrDash(joinNonEmpty(strVal(item, "linked_work_item_code"), strVal(item, "linked_work_item_name")))
	}
	if moduleID != "" {
		return labelOrDash(formatTodoScopeLabel(code, strVal(item, "module_title")))
	}
	if projectID != "" {
		if code != "" {
			return code
		}
		return truncateID(projectID)
	}
	return "-"
}

func formatTodoIssueCell(item map[string]any) string {
	if identifier := strVal(item, "linked_issue_identifier"); identifier != "" {
		return identifier
	}
	if identifier := strVal(item, "promoted_issue_identifier"); identifier != "" {
		return "->" + identifier
	}
	return "-"
}

// formatTodoScopeLabel prefixes a title with a cockpit code without repeating
// the code when the title already starts with it.
func formatTodoScopeLabel(code, title string) string {
	code, title = strings.TrimSpace(code), strings.TrimSpace(title)
	if code != "" && title != "" && !strings.HasPrefix(title, code) {
		return code + " " + title
	}
	if title != "" {
		return title
	}
	return code
}

func joinNonEmpty(parts ...string) string {
	out := make([]string, 0, len(parts))
	for _, part := range parts {
		if part = strings.TrimSpace(part); part != "" {
			out = append(out, part)
		}
	}
	return strings.Join(out, " ")
}

func labelOrDash(label string) string {
	if label == "" {
		return "-"
	}
	return label
}

func todoIntVal(m map[string]any, key string) int {
	switch v := m[key].(type) {
	case float64:
		return int(v)
	case int:
		return v
	case json.Number:
		n, _ := v.Int64()
		return int(n)
	case string:
		n, _ := strconv.Atoi(v)
		return n
	}
	return 0
}

var todoCodeRegexp = regexp.MustCompile(`(?i)^#?TD-[1-9][0-9]{0,7}$`)

// resolveTodoID passes codes and full UUIDs directly to the server. Short UUID
// prefixes are matched against visible workspace todos.
func resolveTodoID(ctx context.Context, client *cli.APIClient, input string) (resolvedID, error) {
	trimmed := strings.TrimSpace(input)
	if todoCodeRegexp.MatchString(trimmed) {
		code := strings.ToUpper(strings.TrimPrefix(trimmed, "#"))
		return resolvedID{ID: code, Display: code}, nil
	}
	return resolveIDByPrefixWithListHint(ctx, client, "todo", input,
		"run `multica todo list --output table --full-id`", fetchTodoCandidates)
}

func fetchTodoCandidates(ctx context.Context, client *cli.APIClient) ([]idCandidate, error) {
	var response map[string]any
	if err := client.GetJSON(ctx, "/api/todos?view=all&status=all&limit=200", &response); err != nil {
		return nil, err
	}
	rows, _ := response["todos"].([]any)
	candidates := make([]idCandidate, 0, len(rows))
	for _, raw := range rows {
		item, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		id := strVal(item, "id")
		if id == "" {
			continue
		}
		candidates = append(candidates, idCandidate{
			ID:      id,
			Display: id,
			Detail:  strVal(item, "title"),
		})
	}
	return candidates, nil
}

func newTodoListCommand() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "list",
		Short: "List workspace todos",
		Long: todoLong + "\n\nViews: my (assigned to me), assigned_by_me (I created for others),\n" +
			"from_agents (an agent asked a human), all.",
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			client, ctx, cancel, err := todoClient(cmd)
			if err != nil {
				return err
			}
			defer cancel()
			query := url.Values{}
			for _, flag := range []string{"view", "status", "priority", "visibility", "q", "tag"} {
				if v, _ := cmd.Flags().GetString(flag); v != "" {
					query.Set(flag, v)
				}
			}
			if v, _ := cmd.Flags().GetString("source-type"); v != "" {
				query.Set("source_type", v)
			}
			if v, _ := cmd.Flags().GetString("creator-type"); v != "" {
				query.Set("creator_type", v)
			}
			resolvedProject := ""
			if v, _ := cmd.Flags().GetString("project"); v != "" {
				ref, err := resolveProjectID(ctx, client, v)
				if err != nil {
					return err
				}
				resolvedProject = ref.ID
				query.Set("project_id", ref.ID)
			}
			if v, _ := cmd.Flags().GetString("module"); v != "" {
				ref, err := resolveModuleID(ctx, client, resolvedProject, v)
				if err != nil {
					return err
				}
				query.Set("module_id", ref.ID)
			}
			if v, _ := cmd.Flags().GetString("assignee"); v != "" {
				query.Set("assignee_user_id", v)
			}
			if v, _ := cmd.Flags().GetString("creator"); v != "" {
				query.Set("creator_id", v)
			}
			if v, _ := cmd.Flags().GetString("issue"); v != "" {
				query.Set("linked_issue_id", v)
			}
			if v, _ := cmd.Flags().GetString("work-item"); v != "" {
				query.Set("linked_work_item_id", v)
			}
			if v, _ := cmd.Flags().GetString("cockpit-node"); v != "" {
				query.Set("linked_cockpit_node_id", v)
			}
			if v, _ := cmd.Flags().GetInt("limit"); v > 0 {
				query.Set("limit", strconv.Itoa(v))
			}
			path := "/api/todos"
			if encoded := query.Encode(); encoded != "" {
				path += "?" + encoded
			}
			var response map[string]any
			if err := client.GetJSON(ctx, path, &response); err != nil {
				return err
			}
			return printTodoResult(cmd, response)
		},
	}
	f := cmd.Flags()
	f.String("view", "", "my | assigned_by_me | from_agents | all")
	f.String("status", "", "open (default) | done | cancelled | all")
	f.String("assignee", "", "me or a member user id")
	f.String("creator", "", "me or a member/agent id")
	f.String("issue", "", "linked issue UUID or identifier (e.g. BIO-1157)")
	f.String("project", "", "Project UUID or short prefix")
	f.String("module", "", "Module UUID, short prefix, or title")
	f.String("work-item", "", "Linked L3 work item UUID or cockpit code (e.g. 01.02.01)")
	f.String("cockpit-node", "", "Linked cockpit category node UUID or code at any level (e.g. 01, 01.02, 01.02.01)")
	f.String("creator-type", "", "member | agent")
	f.String("source-type", "", "manual | comment_mention | issue_action | meeting | chat | agent_cli")
	f.String("priority", "", "none | low | medium | high | urgent")
	f.String("visibility", "", "workspace | private | all")
	f.String("q", "", "Search by todo code, title, notes, or tags")
	f.String("tag", "", "Filter by exact tag")
	f.Int("limit", 50, "maximum rows (1-200)")
	f.String("output", "json", "Output format: json or table")
	f.Bool("full-id", false, "Show full UUIDs in table output")
	return cmd
}

func newTodoGetCommand() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "get <todo-id>",
		Short: "Show one todo",
		Long:  todoLong,
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			client, ctx, cancel, err := todoClient(cmd)
			if err != nil {
				return err
			}
			defer cancel()
			ref, err := resolveTodoID(ctx, client, args[0])
			if err != nil {
				return err
			}
			var todo map[string]any
			if err := client.GetJSON(ctx, "/api/todos/"+url.PathEscape(ref.ID), &todo); err != nil {
				return err
			}
			return printTodoResult(cmd, todo)
		},
	}
	cmd.Flags().String("output", "json", "Output format: json or table")
	return cmd
}

func newTodoSummaryCommand() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "summary",
		Short: "Show workspace todo counts",
		Long: todoLong + "\n\nReturns my_open, my_overdue, from_agents_open, assigned_by_me_open and\n" +
			"workspace_open. Use it for badges and quick triage instead of listing every row.",
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			client, ctx, cancel, err := todoClient(cmd)
			if err != nil {
				return err
			}
			defer cancel()
			var summary map[string]any
			if err := client.GetJSON(ctx, "/api/todos/summary", &summary); err != nil {
				return err
			}
			return printTodoResult(cmd, summary)
		},
	}
	cmd.Flags().String("output", "json", "Output format: json or table")
	return cmd
}

func addTodoDetailFlags(cmd *cobra.Command) {
	f := cmd.Flags()
	f.String("due-time", "", "Due time HH:mm (24-hour clock)")
	f.String("remind-at", "", "Reminder timestamp (RFC 3339)")
	f.String("recurrence", "", "none | daily | weekdays | weekly | monthly")
	f.StringSlice("tag", nil, "Tags (repeatable or comma-separated)")
	f.StringSlice("subtask", nil, "Subtask titles (repeatable or comma-separated)")
}

func setTodoDetails(cmd *cobra.Command, body map[string]any) {
	f := cmd.Flags()
	for flag, key := range map[string]string{
		"due-time": "due_time", "remind-at": "remind_at", "recurrence": "recurrence",
	} {
		if f.Changed(flag) {
			body[key], _ = f.GetString(flag)
		}
	}
	if f.Changed("tag") {
		tags, _ := f.GetStringSlice("tag")
		body["tags"] = append([]string{}, tags...)
	}
	if f.Changed("subtask") {
		titles, _ := f.GetStringSlice("subtask")
		subtasks := make([]map[string]string, 0, len(titles))
		for _, title := range titles {
			subtasks = append(subtasks, map[string]string{"title": title})
		}
		body["subtasks"] = subtasks
	}
}

func newTodoCreateCommand() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "create --title <text>",
		Short: "Create a todo for a person",
		Long:  todoLong + "\n\nAgents must pass --assignee. Only humans can create a --private todo.",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			title, _ := cmd.Flags().GetString("title")
			if strings.TrimSpace(title) == "" {
				return fmt.Errorf("--title is required")
			}
			client, ctx, cancel, err := todoClient(cmd)
			if err != nil {
				return err
			}
			defer cancel()
			resolvedProject := ""
			if v, _ := cmd.Flags().GetString("project"); v != "" {
				ref, err := resolveProjectID(ctx, client, v)
				if err != nil {
					return err
				}
				resolvedProject = ref.ID
			}
			resolvedModule := ""
			if v, _ := cmd.Flags().GetString("module"); v != "" {
				ref, err := resolveModuleID(ctx, client, resolvedProject, v)
				if err != nil {
					return err
				}
				resolvedModule = ref.ID
			}
			body := map[string]any{"title": title}
			for flag, key := range map[string]string{
				"notes": "notes", "due": "due_date",
				"priority": "priority", "comment": "source_comment_id", "source-type": "source_type",
				"work-item": "linked_work_item_id", "cockpit-node": "linked_cockpit_node_id",
			} {
				if v, _ := cmd.Flags().GetString(flag); v != "" {
					body[key] = v
				}
			}
			rawAssignees, _ := cmd.Flags().GetStringSlice("assignee")
			if assignees := cleanTodoAssigneeFlags(rawAssignees); len(assignees) > 0 {
				if len(assignees) == 1 {
					body["assignee_user_id"] = assignees[0]
				}
				body["assignee_user_ids"] = assignees
			}
			if resolvedProject != "" {
				body["project_id"] = resolvedProject
			}
			if resolvedModule != "" {
				body["module_id"] = resolvedModule
			}
			if v, _ := cmd.Flags().GetString("issue"); v != "" {
				body["linked_issue_id"] = v
			}
			if v, _ := cmd.Flags().GetBool("private"); v {
				body["visibility"] = "private"
			}
			if v, _ := cmd.Flags().GetString("idempotency-key"); v != "" {
				body["idempotency_key"] = v
			}
			setTodoDetails(cmd, body)
			if v, _ := cmd.Flags().GetBool("done"); v {
				body["status"] = "done"
			}
			if cmd.Flags().Changed("completed-at") {
				body["completed_at"], _ = cmd.Flags().GetString("completed-at")
			}
			if v, _ := cmd.Flags().GetBool("silent"); v {
				body["silent"] = true
			}
			var todo map[string]any
			if err := client.PostJSON(ctx, "/api/todos", body, &todo); err != nil {
				return err
			}
			return printTodoResult(cmd, todo)
		},
	}
	f := cmd.Flags()
	f.String("title", "", "What the person must do or decide (required)")
	f.StringSlice("assignee", nil, "me or member user id(s), repeatable or comma-separated (agents must pass this)")
	f.String("notes", "", "Free-form detail shown with the todo")
	f.String("due", "", "Due date YYYY-MM-DD")
	f.String("priority", "", "none | low | medium | high | urgent")
	f.String("issue", "", "Linked issue UUID or identifier")
	f.String("comment", "", "Source comment id")
	f.String("project", "", "Project UUID or short prefix")
	f.String("module", "", "Module UUID, short prefix, or title")
	f.String("work-item", "", "Linked work item UUID or cockpit code (e.g. 01.02.01)")
	f.String("cockpit-node", "", "Linked cockpit node UUID or code at any level (L1/L2/L3/L4+)")
	f.Bool("private", false, "Only the creator can see this todo (must be assigned to self)")
	f.String("source-type", "", "manual | agent_cli | issue_action | meeting | chat")
	f.String("idempotency-key", "", "Make a retry return the todo already created instead of a duplicate")
	f.Bool("done", false, "Create a completed private todo assigned to yourself")
	f.String("completed-at", "", "Completion timestamp (RFC 3339) for --done")
	f.Bool("silent", false, "Suppress the assignment notification for a private todo assigned to yourself")
	f.String("output", "json", "Output format: json or table")
	addTodoDetailFlags(cmd)
	return cmd
}

func newTodoUpdateCommand() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "update <todo-id>",
		Short: "Change a todo",
		Long: todoLong + "\n\nClear flags cascade: --clear-project and --clear-cockpit-node clear all\n" +
			"linked ownership; --clear-work-item falls back the cockpit link to the\n" +
			"module L2 node (or project L1); --clear-module also clears the work item\n" +
			"and falls back to the project L1 node.",
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			client, ctx, cancel, err := todoClient(cmd)
			if err != nil {
				return err
			}
			defer cancel()
			ref, err := resolveTodoID(ctx, client, args[0])
			if err != nil {
				return err
			}
			body := map[string]any{}
			resolvedProject := ""
			if cmd.Flags().Changed("project") {
				v, _ := cmd.Flags().GetString("project")
				projectRef, err := resolveProjectID(ctx, client, v)
				if err != nil {
					return err
				}
				resolvedProject = projectRef.ID
				body["project_id"] = projectRef.ID
			}
			if cmd.Flags().Changed("module") {
				v, _ := cmd.Flags().GetString("module")
				moduleRef, err := resolveModuleID(ctx, client, resolvedProject, v)
				if err != nil {
					return err
				}
				body["module_id"] = moduleRef.ID
			}
			for flag, key := range map[string]string{
				"title": "title", "notes": "notes", "priority": "priority",
				"visibility": "visibility",
				"issue":      "linked_issue_id", "work-item": "linked_work_item_id",
				"cockpit-node": "linked_cockpit_node_id",
			} {
				if cmd.Flags().Changed(flag) {
					v, _ := cmd.Flags().GetString(flag)
					body[key] = v
				}
			}
			if cmd.Flags().Changed("assignee") {
				rawAssignees, _ := cmd.Flags().GetStringSlice("assignee")
				assignees := cleanTodoAssigneeFlags(rawAssignees)
				if len(assignees) == 0 {
					return fmt.Errorf("--assignee requires at least one member id")
				}
				if len(assignees) == 1 {
					body["assignee_user_id"] = assignees[0]
				}
				body["assignee_user_ids"] = assignees
			}
			if v, _ := cmd.Flags().GetString("due"); v != "" {
				body["due_date"] = v
			}
			if v, _ := cmd.Flags().GetBool("clear-due"); v {
				body["clear_due_date"] = true
			}
			setTodoDetails(cmd, body)
			if v, _ := cmd.Flags().GetBool("clear-due-time"); v {
				body["clear_due_time"] = true
			}
			if v, _ := cmd.Flags().GetBool("clear-remind-at"); v {
				body["clear_remind_at"] = true
			}
			if v, _ := cmd.Flags().GetBool("clear-tags"); v {
				body["tags"] = []string{}
			}
			if v, _ := cmd.Flags().GetBool("clear-subtasks"); v {
				body["subtasks"] = []map[string]string{}
			}
			if v, _ := cmd.Flags().GetBool("clear-project"); v {
				body["clear_project_id"] = true
			}
			if v, _ := cmd.Flags().GetBool("clear-module"); v {
				body["clear_module_id"] = true
			}
			if v, _ := cmd.Flags().GetBool("clear-issue"); v {
				body["clear_linked_issue_id"] = true
			}
			if v, _ := cmd.Flags().GetBool("clear-work-item"); v {
				body["clear_linked_work_item_id"] = true
			}
			if v, _ := cmd.Flags().GetBool("clear-cockpit-node"); v {
				body["clear_linked_cockpit_node_id"] = true
			}
			if v, _ := cmd.Flags().GetInt64("expected-revision"); v > 0 {
				body["expected_revision"] = v
			}
			if len(body) == 0 {
				return fmt.Errorf("nothing to update; pass at least one field flag")
			}
			var todo map[string]any
			if err := client.PatchJSON(ctx, "/api/todos/"+url.PathEscape(ref.ID), body, &todo); err != nil {
				return err
			}
			return printTodoResult(cmd, todo)
		},
	}
	f := cmd.Flags()
	f.String("title", "", "New title")
	f.String("notes", "", "New notes")
	f.StringSlice("assignee", nil, "Reassign to me or member user id(s), repeatable or comma-separated")
	f.String("due", "", "New due date YYYY-MM-DD")
	f.Bool("clear-due", false, "Remove the due date")
	f.Bool("clear-due-time", false, "Remove the due time")
	f.Bool("clear-remind-at", false, "Remove the reminder timestamp")
	f.Bool("clear-tags", false, "Remove all tags")
	f.Bool("clear-subtasks", false, "Remove all subtasks")
	f.String("priority", "", "none | low | medium | high | urgent")
	f.String("visibility", "", "workspace | private")
	f.String("project", "", "Project UUID or short prefix")
	f.Bool("clear-project", false, "Clear project and all linked ownership (module, work item, cockpit node)")
	f.String("module", "", "Module UUID, short prefix, or title")
	f.Bool("clear-module", false, "Clear module (and work item); falls back cockpit link to project L1")
	f.String("issue", "", "Linked issue UUID or identifier")
	f.Bool("clear-issue", false, "Remove the linked issue")
	f.String("work-item", "", "Linked work item UUID or cockpit code")
	f.Bool("clear-work-item", false, "Clear work item; falls back cockpit link to module L2 or project L1")
	f.String("cockpit-node", "", "Linked cockpit node UUID or code at any level")
	f.Bool("clear-cockpit-node", false, "Clear cockpit node and all linked ownership")
	f.Int64("expected-revision", 0, "Reject the update when the todo changed since this revision")
	f.String("output", "json", "Output format: json or table")
	addTodoDetailFlags(cmd)
	cmd.MarkFlagsMutuallyExclusive("due-time", "clear-due-time")
	cmd.MarkFlagsMutuallyExclusive("remind-at", "clear-remind-at")
	cmd.MarkFlagsMutuallyExclusive("tag", "clear-tags")
	cmd.MarkFlagsMutuallyExclusive("subtask", "clear-subtasks")
	return cmd
}

type todoReorderItem struct {
	ID       string   `json:"id"`
	Position *float64 `json:"position"`
}

type todoReorderResult struct {
	Updated int `json:"updated"`
}

func parseTodoReorderItems(cmd *cobra.Command) ([]todoReorderItem, error) {
	var items []todoReorderItem
	if cmd.Flags().Changed("items-json") {
		raw, _ := cmd.Flags().GetString("items-json")
		if err := json.Unmarshal([]byte(raw), &items); err != nil {
			return nil, fmt.Errorf("invalid --items-json: %w", err)
		}
	} else {
		entries, _ := cmd.Flags().GetStringArray("item")
		for _, entry := range entries {
			id, rawPosition, ok := strings.Cut(entry, ":")
			if !ok {
				return nil, fmt.Errorf("invalid --item %q: expected <id>:<position>", entry)
			}
			position, err := strconv.ParseFloat(strings.TrimSpace(rawPosition), 64)
			if err != nil || math.IsInf(position, 0) || math.IsNaN(position) {
				return nil, fmt.Errorf("invalid position for --item %q: expected a finite number", entry)
			}
			items = append(items, todoReorderItem{ID: id, Position: &position})
		}
	}
	if len(items) == 0 {
		return nil, fmt.Errorf("provide at least one reorder item")
	}
	for i, item := range items {
		if strings.TrimSpace(item.ID) == "" || item.Position == nil {
			return nil, fmt.Errorf("reorder item %d requires an id and a position", i+1)
		}
	}
	return items, nil
}

func newTodoReorderCommand() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "reorder (--item <id>:<position> | --items-json <json>)",
		Short: "Set the ordering positions of todos",
		Long:  todoLong + "\n\nPass repeated --item flags or a JSON array of objects with id and position fields.",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			items, err := parseTodoReorderItems(cmd)
			if err != nil {
				return err
			}
			client, ctx, cancel, err := todoClient(cmd)
			if err != nil {
				return err
			}
			defer cancel()
			for i := range items {
				ref, err := resolveTodoID(ctx, client, items[i].ID)
				if err != nil {
					return err
				}
				items[i].ID = ref.ID
			}
			var result todoReorderResult
			if err := client.PostJSON(ctx, "/api/todos/reorder", map[string]any{"items": items}, &result); err != nil {
				return err
			}
			return printTodoResult(cmd, result)
		},
	}
	cmd.Flags().StringArray("item", nil, "Todo ID and numeric position as <id>:<position> (repeatable)")
	cmd.Flags().String("items-json", "", "JSON array of objects with id and position fields")
	cmd.Flags().String("output", "json", "Output format: json or table")
	cmd.MarkFlagsMutuallyExclusive("item", "items-json")
	cmd.MarkFlagsOneRequired("item", "items-json")
	return cmd
}

func newTodoCompleteCommand() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "complete <todo-id>",
		Short: "Mark a todo done (humans only)",
		Long:  todoLong + "\n\nCompleting notifies the human creator once all assignees are done. Repeating it is a no-op.",
		Args:  cobra.ExactArgs(1),
		RunE:  todoActionRun("complete"),
	}
	cmd.Flags().String("assignee", "", "Mark a specific assignee's part done (me or a member user id)")
	cmd.Flags().Bool("all", false, "Mark all assignees done (creator or workspace admin)")
	cmd.Flags().String("output", "json", "Output format: json or table")
	return cmd
}

func newTodoReopenCommand() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "reopen <todo-id>",
		Short: "Reopen a completed todo (humans only)",
		Long:  todoLong + "\n\nReopening returns the target assignee(s) and todo to open. Repeating it is a no-op.",
		Args:  cobra.ExactArgs(1),
		RunE:  todoActionRun("reopen"),
	}
	cmd.Flags().String("assignee", "", "Reopen a specific assignee's part (me or a member user id)")
	cmd.Flags().Bool("all", false, "Reopen all assignees (creator or workspace admin)")
	cmd.Flags().String("output", "json", "Output format: json or table")
	return cmd
}

func todoActionRun(action string) func(*cobra.Command, []string) error {
	return func(cmd *cobra.Command, args []string) error {
		assignee, _ := cmd.Flags().GetString("assignee")
		assignee = strings.TrimSpace(assignee)
		all, _ := cmd.Flags().GetBool("all")
		if assignee != "" && all {
			return fmt.Errorf("cannot use --assignee and --all together")
		}
		client, ctx, cancel, err := todoClient(cmd)
		if err != nil {
			return err
		}
		defer cancel()
		ref, err := resolveTodoID(ctx, client, args[0])
		if err != nil {
			return err
		}
		body := map[string]any{}
		if assignee != "" {
			body["assignee_user_id"] = assignee
		} else if all {
			body["all"] = true
		}
		var todo map[string]any
		if err := client.PostJSON(ctx, "/api/todos/"+url.PathEscape(ref.ID)+"/"+action, body, &todo); err != nil {
			return err
		}
		return printTodoResult(cmd, todo)
	}
}

func newTodoPromoteCommand() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "promote <todo-id>",
		Short: "Turn a todo into a formal issue (humans only)",
		Long: "Promoting is idempotent: a todo already promoted returns the issue it created.\n\n" +
			"--work-item accepts a work item UUID or a cockpit code (e.g. 01.02.01), and fills the\n" +
			"issue's module and project from that node unless you pass them explicitly.",
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			client, ctx, cancel, err := todoClient(cmd)
			if err != nil {
				return err
			}
			defer cancel()
			ref, err := resolveTodoID(ctx, client, args[0])
			if err != nil {
				return err
			}
			body := map[string]any{}
			resolvedProject := ""
			if v, _ := cmd.Flags().GetString("project"); v != "" {
				projectRef, err := resolveProjectID(ctx, client, v)
				if err != nil {
					return err
				}
				resolvedProject = projectRef.ID
				body["project_id"] = projectRef.ID
			}
			if v, _ := cmd.Flags().GetString("module"); v != "" {
				moduleRef, err := resolveModuleID(ctx, client, resolvedProject, v)
				if err != nil {
					return err
				}
				body["module_id"] = moduleRef.ID
			}
			for flag, key := range map[string]string{
				"work-item": "work_item_id", "status": "status", "priority": "priority",
			} {
				if v, _ := cmd.Flags().GetString(flag); v != "" {
					body[key] = v
				}
			}
			if v, _ := cmd.Flags().GetString("assignee"); v != "" {
				body["assignee_type"] = "member"
				body["assignee_id"] = v
			}
			if v, _ := cmd.Flags().GetString("assignee-agent"); v != "" {
				body["assignee_type"] = "agent"
				body["assignee_id"] = v
			}
			if v, _ := cmd.Flags().GetBool("mark-done"); v {
				body["mark_done"] = true
			}
			var result map[string]any
			if err := client.PostJSON(ctx, "/api/todos/"+url.PathEscape(ref.ID)+"/promote", body, &result); err != nil {
				return err
			}
			return printTodoResult(cmd, result)
		},
	}
	f := cmd.Flags()
	f.String("project", "", "Project UUID or short prefix for the new issue")
	f.String("module", "", "Module UUID, short prefix, or title for the new issue")
	f.String("work-item", "", "Work item UUID or cockpit code (e.g. 01.02.01) for the new issue")
	f.String("assignee", "", "Assign the issue to a member user id")
	f.String("assignee-agent", "", "Assign the issue to an agent id")
	f.String("status", "", "Issue status key (default todo)")
	f.String("priority", "", "Issue priority")
	f.Bool("mark-done", false, "Also mark the todo done")
	f.String("output", "json", "Output format: json or table")
	return cmd
}

func newTodoDeleteCommand() *cobra.Command {
	return &cobra.Command{
		Use:   "delete <todo-id>",
		Short: "Delete a todo",
		Long:  todoLong + "\n\nDeleting is soft: the todo disappears from lists and events fire, but the row is kept.",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			client, ctx, cancel, err := todoClient(cmd)
			if err != nil {
				return err
			}
			defer cancel()
			ref, err := resolveTodoID(ctx, client, args[0])
			if err != nil {
				return err
			}
			if err := client.DeleteJSON(ctx, "/api/todos/"+url.PathEscape(ref.ID)); err != nil {
				return err
			}
			fmt.Println("Deleted todo " + ref.ID)
			return nil
		},
	}
}
