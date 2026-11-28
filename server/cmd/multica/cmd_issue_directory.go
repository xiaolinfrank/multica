package main

import (
	"context"
	"fmt"
	"os"
	"strings"

	"github.com/spf13/cobra"

	"github.com/multica-ai/multica/server/internal/cli"
)

// multica issue directory — where an issue's files belong. An issue owns no
// per-issue folder: its files go where the team already works, so the server
// resolves the folder from the meeting the issue serves or from its filing
// chain (collab path -> module directory -> work item directory).
// See server/internal/handler/issue_directory.go for the resolution rules.

var issueDirectoryCmd = &cobra.Command{
	Use:   "directory <id>",
	Short: "Show or ensure an issue's shared delivery folder",
	Long: `Show where an issue's files belong.

An issue owns no per-issue folder. Issues that prepare, record or review a
meeting (task, preparation, support, minutes or review) resolve to that
meeting's nas_dir. Other issues resolve to their filing chain:
project collaboration path -> module directory -> work item directory.

This command only reports the folder unless --ensure is given. --ensure creates
a missing filing folder and its parents; a meeting folder is never created
here — it belongs to the meeting, whose own directory preparation makes it — so
a missing meeting folder is reported as missing.`,
	Args: exactArgs(1),
	RunE: runIssueDirectory,
}

func init() {
	issueDirectoryCmd.Flags().Bool("ensure", false, "Create the filing folder if missing (meeting folders are only reported, never created)")
	issueDirectoryCmd.Flags().String("output", "json", "Output format: table or json")
	issueCmd.AddCommand(issueDirectoryCmd)
}

func runIssueDirectory(cmd *cobra.Command, args []string) error {
	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}
	ctx, cancel := cli.APIContext(context.Background())
	defer cancel()

	issue, err := resolveIssueRef(ctx, client, args[0])
	if err != nil {
		return fmt.Errorf("resolve issue: %w", err)
	}

	ensure, _ := cmd.Flags().GetBool("ensure")
	path := "/api/issues/" + issue.ID + "/directory"
	var payload map[string]any
	if ensure {
		err = client.PostJSON(ctx, path+"/ensure", map[string]any{}, &payload)
	} else {
		err = client.GetJSON(ctx, path, &payload)
	}
	if err != nil {
		return err
	}

	output, _ := cmd.Flags().GetString("output")
	if output == "json" {
		return cli.PrintJSON(os.Stdout, payload)
	}

	// A key-value table reads better than one wide row for a single folder:
	// the path is long, and a missing folder usually carries an explanation.
	rows := [][]string{{"SOURCE", issueDirectoryValue(payload, "source")}, {"STATUS", issueDirectoryValue(payload, "status")}}
	for _, field := range []string{"full_path", "meeting_id", "error"} {
		if value := issueDirectoryValue(payload, field); value != "" {
			rows = append(rows, []string{strings.ToUpper(strings.ReplaceAll(field, "_", " ")), value})
		}
	}
	cli.PrintTable(os.Stdout, []string{"FIELD", "VALUE"}, rows)
	return nil
}

// issueDirectoryValue reads one string field from the decoded response,
// treating null and non-strings as absent.
func issueDirectoryValue(payload map[string]any, field string) string {
	value, _ := payload[field].(string)
	return value
}
