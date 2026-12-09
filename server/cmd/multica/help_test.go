package main

import (
	"strings"
	"testing"

	"github.com/spf13/cobra"
)

// A group command's Long once went unrendered because subHelpTemplate printed
// only Short, and rules written there never reached anyone. Every Long set on
// a listed command must show up in its --help. Unavailable commands (cobra's
// own help and hidden completion commands) keep cobra's templates.
func TestHelpRendersLongOnEveryCommand(t *testing.T) {
	var walk func(cmd *cobra.Command)
	walk = func(cmd *cobra.Command) {
		for _, c := range cmd.Commands() {
			if !c.IsAvailableCommand() {
				continue
			}
			if c.Long != "" {
				if help := renderHelp(t, c); !strings.Contains(help, c.Long) {
					t.Errorf("%s --help does not render its Long; rendered:\n%s", c.CommandPath(), help)
				}
			}
			walk(c)
		}
	}
	walk(rootCmd)
}

// Every command listed in `multica --help` must belong to a registered group,
// otherwise the root template drops it: commandsInGroup only prints a group's
// members, so an ungrouped command is invisible no matter how available it is.
func TestRootHelpListsEveryAvailableCommand(t *testing.T) {
	groups := map[string]bool{}
	for _, g := range rootCmd.Groups() {
		groups[g.ID] = true
	}
	if len(groups) == 0 {
		t.Fatal("root command registers no groups")
	}

	help := renderHelp(t, rootCmd)
	seen := map[string]bool{}
	for _, c := range rootCmd.Commands() {
		if !c.IsAvailableCommand() {
			continue
		}
		// Cobra's own help and completion commands are generated, not ours.
		if c.Name() == "help" || c.Name() == "completion" {
			continue
		}
		if c.GroupID == "" || !groups[c.GroupID] {
			t.Errorf("%s is available but has GroupID %q, which no registered group lists; it cannot appear in `multica --help`", c.CommandPath(), c.GroupID)
		}
		if count := strings.Count(help, "\n  "+c.Name()+":"); count != 1 {
			t.Errorf("%s appears %d times in `multica --help`, want 1", c.Name(), count)
		}
		seen[c.Name()] = true
	}
	for _, name := range []string{"cockpit", "doc", "environment"} {
		if !seen[name] {
			t.Fatalf("root command no longer registers %q; update this test", name)
		}
	}
}
