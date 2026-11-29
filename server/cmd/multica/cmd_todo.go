package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"strconv"
	"strings"

	"github.com/spf13/cobra"

	"github.com/multica-ai/multica/server/internal/cli"
)

var todoCmd = &cobra.Command{
	Use:   "todo",
	Short: "Workspace team todos: assign a human, track it until done",
	Long: "Team todos are the lightweight human hand-off ledger next to issues.\n\n" +
		"Use them when a person must do or decide something and the item should stay\n" +
		"visible until it is done — an agent asking its owner to confirm a number, a\n" +
		"reviewer asking a colleague for material, or a comment that names someone\n" +
		"with `@`.\n\n" +
		"Humans are the only assignees. Work that an agent should execute belongs in\n" +
		"an issue; `todo promote` turns a todo into one. Agents may create, read and\n" +
		"update their own open todos, but cannot mark a human's todo complete or\n" +
		"reopen it.",
}

const todoLong = `Team todos are shared with the workspace by default.

By default a todo is visible to every non-guest member (narrowed to the private
projects they belong to). Use --private for a personal reminder only you can
see; a private todo can only be assigned to yourself.

Ids and references: --assignee accepts "me" or a member user id. --issue
accepts an issue UUID or its identifier (e.g. BIO-1157).`

func init() {
	todoCmd.GroupID = groupCore
	todoCmd.AddCommand(
		newTodoListCommand(),
		newTodoGetCommand(),
		newTodoCreateCommand(),
		newTodoUpdateCommand(),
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
	fmt.Println(formatTodoTable(value))
	return nil
}

func formatTodoTable(value any) string {
	var todos []map[string]any
	switch typed := value.(type) {
	case []map[string]any:
		todos = typed
	case map[string]any:
		if rows, ok := typed["todos"].([]any); ok {
			for _, row := range rows {
				if item, ok := row.(map[string]any); ok {
					todos = append(todos, item)
				}
			}
		} else if id, ok := typed["id"].(string); ok && id != "" {
			todos = []map[string]any{typed}
		}
	}
	if len(todos) == 0 {
		return "No todos."
	}
	var b strings.Builder
	fmt.Fprintf(&b, "%-36s  %-9s  %-8s  %-10s  %s\n", "ID", "STATUS", "PRIORITY", "DUE", "TITLE")
	for _, item := range todos {
		due := strVal(item, "due_date")
		if due == "" {
			due = "-"
		}
		fmt.Fprintf(&b, "%-36s  %-9s  %-8s  %-10s  %s\n",
			strVal(item, "id"), strVal(item, "status"), strVal(item, "priority"), due, strVal(item, "title"))
	}
	return strings.TrimRight(b.String(), "\n")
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
			for _, flag := range []string{"view", "status", "priority", "visibility", "q"} {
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
			if v, _ := cmd.Flags().GetString("project"); v != "" {
				query.Set("project_id", v)
			}
			if v, _ := cmd.Flags().GetString("module"); v != "" {
				query.Set("module_id", v)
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
	f.String("project", "", "project id")
	f.String("module", "", "project module id")
	f.String("work-item", "", "linked L3 work item UUID or cockpit code (e.g. 01.02.01)")
	f.String("cockpit-node", "", "linked cockpit category node UUID or code at any level (e.g. 01, 01.02, 01.02.01)")
	f.String("creator-type", "", "member | agent")
	f.String("source-type", "", "manual | comment_mention | issue_action | meeting | chat | agent_cli")
	f.String("priority", "", "none | low | medium | high | urgent")
	f.String("visibility", "", "workspace | private | all")
	f.String("q", "", "search title and notes")
	f.Int("limit", 50, "maximum rows (1-200)")
	f.String("output", "json", "Output format: json or table")
	return cmd
}

func newTodoGetCommand() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "get <todo-id>",
		Short: "Show one todo",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			client, ctx, cancel, err := todoClient(cmd)
			if err != nil {
				return err
			}
			defer cancel()
			var todo map[string]any
			if err := client.GetJSON(ctx, "/api/todos/"+url.PathEscape(args[0]), &todo); err != nil {
				return err
			}
			return printTodoResult(cmd, todo)
		},
	}
	cmd.Flags().String("output", "json", "Output format: json or table")
	return cmd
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
			body := map[string]any{"title": title}
			for flag, key := range map[string]string{
				"assignee": "assignee_user_id", "notes": "notes", "due": "due_date",
				"priority": "priority", "project": "project_id", "module": "module_id",
				"comment": "source_comment_id", "source-type": "source_type",
				"work-item": "linked_work_item_id", "cockpit-node": "linked_cockpit_node_id",
			} {
				if v, _ := cmd.Flags().GetString(flag); v != "" {
					body[key] = v
				}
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
			client, ctx, cancel, err := todoClient(cmd)
			if err != nil {
				return err
			}
			defer cancel()
			var todo map[string]any
			if err := client.PostJSON(ctx, "/api/todos", body, &todo); err != nil {
				return err
			}
			return printTodoResult(cmd, todo)
		},
	}
	f := cmd.Flags()
	f.String("title", "", "What the person must do or decide (required)")
	f.String("assignee", "", "me or a member user id (agents must pass this)")
	f.String("notes", "", "Free-form detail shown with the todo")
	f.String("due", "", "Due date YYYY-MM-DD")
	f.String("priority", "", "none | low | medium | high | urgent")
	f.String("issue", "", "Linked issue UUID or identifier")
	f.String("comment", "", "Source comment id")
	f.String("project", "", "Project id")
	f.String("module", "", "Project module id")
	f.String("work-item", "", "Linked work item UUID or cockpit code (e.g. 01.02.01)")
	f.String("cockpit-node", "", "Linked cockpit node UUID or code at any level (L1/L2/L3/L4+)")
	f.Bool("private", false, "Only the creator can see this todo (must be assigned to self)")
	f.String("source-type", "", "manual | agent_cli | issue_action | meeting | chat")
	f.String("idempotency-key", "", "Make a retry return the todo already created instead of a duplicate")
	f.String("output", "json", "Output format: json or table")
	return cmd
}

func newTodoUpdateCommand() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "update <todo-id>",
		Short: "Change a todo",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			body := map[string]any{}
			for flag, key := range map[string]string{
				"title": "title", "notes": "notes", "priority": "priority",
				"assignee": "assignee_user_id", "visibility": "visibility",
				"project": "project_id", "module": "module_id",
				"issue": "linked_issue_id", "work-item": "linked_work_item_id",
				"cockpit-node": "linked_cockpit_node_id",
			} {
				if cmd.Flags().Changed(flag) {
					v, _ := cmd.Flags().GetString(flag)
					body[key] = v
				}
			}
			if v, _ := cmd.Flags().GetString("due"); v != "" {
				body["due_date"] = v
			}
			if v, _ := cmd.Flags().GetBool("clear-due"); v {
				body["clear_due_date"] = true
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
			client, ctx, cancel, err := todoClient(cmd)
			if err != nil {
				return err
			}
			defer cancel()
			var todo map[string]any
			if err := client.PatchJSON(ctx, "/api/todos/"+url.PathEscape(args[0]), body, &todo); err != nil {
				return err
			}
			return printTodoResult(cmd, todo)
		},
	}
	f := cmd.Flags()
	f.String("title", "", "New title")
	f.String("notes", "", "New notes")
	f.String("assignee", "", "Reassign to me or a member user id")
	f.String("due", "", "New due date YYYY-MM-DD")
	f.Bool("clear-due", false, "Remove the due date")
	f.String("priority", "", "none | low | medium | high | urgent")
	f.String("visibility", "", "workspace | private")
	f.String("project", "", "Project id")
	f.Bool("clear-project", false, "Remove the project")
	f.String("module", "", "Project module id")
	f.Bool("clear-module", false, "Remove the project module")
	f.String("issue", "", "Linked issue UUID or identifier")
	f.Bool("clear-issue", false, "Remove the linked issue")
	f.String("work-item", "", "Linked work item UUID or cockpit code")
	f.Bool("clear-work-item", false, "Remove the linked work item")
	f.String("cockpit-node", "", "Linked cockpit node UUID or code at any level")
	f.Bool("clear-cockpit-node", false, "Remove the linked cockpit node")
	f.Int64("expected-revision", 0, "Reject the update when the todo changed since this revision")
	f.String("output", "json", "Output format: json or table")
	return cmd
}

func newTodoCompleteCommand() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "complete <todo-id>",
		Short: "Mark a todo done (humans only)",
		Args:  cobra.ExactArgs(1),
		RunE:  todoActionRun("complete"),
	}
	cmd.Flags().String("output", "json", "Output format: json or table")
	return cmd
}

func newTodoReopenCommand() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "reopen <todo-id>",
		Short: "Reopen a completed todo (humans only)",
		Args:  cobra.ExactArgs(1),
		RunE:  todoActionRun("reopen"),
	}
	cmd.Flags().String("output", "json", "Output format: json or table")
	return cmd
}

func todoActionRun(action string) func(*cobra.Command, []string) error {
	return func(cmd *cobra.Command, args []string) error {
		client, ctx, cancel, err := todoClient(cmd)
		if err != nil {
			return err
		}
		defer cancel()
		var todo map[string]any
		if err := client.PostJSON(ctx, "/api/todos/"+url.PathEscape(args[0])+"/"+action, map[string]any{}, &todo); err != nil {
			return err
		}
		return printTodoResult(cmd, todo)
	}
}

func newTodoPromoteCommand() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "promote <todo-id>",
		Short: "Turn a todo into a formal issue (humans only)",
		Long:  "Promoting is idempotent: a todo already promoted returns the issue it created.",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			body := map[string]any{}
			for flag, key := range map[string]string{
				"project": "project_id", "module": "module_id", "work-item": "work_item_id",
				"status": "status", "priority": "priority",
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
			client, ctx, cancel, err := todoClient(cmd)
			if err != nil {
				return err
			}
			defer cancel()
			var result map[string]any
			if err := client.PostJSON(ctx, "/api/todos/"+url.PathEscape(args[0])+"/promote", body, &result); err != nil {
				return err
			}
			return printTodoResult(cmd, result)
		},
	}
	f := cmd.Flags()
	f.String("project", "", "Project id for the new issue")
	f.String("module", "", "Module id for the new issue")
	f.String("work-item", "", "Work item id for the new issue")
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
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			client, ctx, cancel, err := todoClient(cmd)
			if err != nil {
				return err
			}
			defer cancel()
			if err := client.DeleteJSON(ctx, "/api/todos/"+url.PathEscape(args[0])); err != nil {
				return err
			}
			fmt.Println("Deleted todo " + args[0])
			return nil
		},
	}
}
