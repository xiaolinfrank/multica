package main

import (
	"encoding/json"
	"fmt"
	"strings"

	"github.com/spf13/cobra"

	"github.com/multica-ai/multica/server/internal/starmemory"
)

var memoryCmd = newMemoryCommand()

func newMemoryCommand() *cobra.Command {
	cmd := &cobra.Command{
		Use:     "memory",
		Short:   "Manage local Star Memory",
		GroupID: groupAdditional,
	}
	cmd.AddCommand(
		newMemoryInitCommand(),
		newMemoryMCPCommand(),
		newMemoryHealthCommand(),
		newMemoryRebuildIndexCommand(),
		newMemorySearchCommand(),
		newMemoryPrintShellCommand(),
	)
	return cmd
}

func addMemoryRootFlag(cmd *cobra.Command) {
	cmd.Flags().String("root", "", "Memory store directory (env: STAR_MEMORY_ROOT)")
}

func addMemoryJSONFlag(cmd *cobra.Command) {
	cmd.Flags().Bool("json", false, "Print JSON output")
}

func memoryStore(cmd *cobra.Command) (*starmemory.Store, error) {
	root, _ := cmd.Flags().GetString("root")
	return starmemory.NewStore(starmemory.StoreOptions{Root: root})
}

func writeMemoryJSON(cmd *cobra.Command, value any) error {
	return json.NewEncoder(cmd.OutOrStdout()).Encode(value)
}

func newMemoryInitCommand() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "init",
		Short: "Initialize the local memory store",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			store, err := memoryStore(cmd)
			if err != nil {
				return err
			}
			if err := store.Init(); err != nil {
				return err
			}
			asJSON, _ := cmd.Flags().GetBool("json")
			if asJSON {
				return writeMemoryJSON(cmd, map[string]any{"ok": true, "root": store.Root(), "profile_id": starmemory.DefaultProfileID})
			}
			_, err = fmt.Fprintf(cmd.OutOrStdout(), "Initialized memory store at %s\n", store.Root())
			return err
		},
	}
	addMemoryRootFlag(cmd)
	addMemoryJSONFlag(cmd)
	return cmd
}

func newMemoryMCPCommand() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "mcp",
		Short: "Serve Star Memory over MCP stdio",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			root, _ := cmd.Flags().GetString("root")
			source, _ := cmd.Flags().GetString("source")
			machine, _ := cmd.Flags().GetString("machine")
			store, err := starmemory.NewStore(starmemory.StoreOptions{Root: root, Source: source, Machine: machine})
			if err != nil {
				return err
			}
			server := starmemory.MCPServer{Store: store, Version: version}
			return server.Run(cmd.InOrStdin(), cmd.OutOrStdout())
		},
	}
	addMemoryRootFlag(cmd)
	cmd.Flags().String("source", "", "Source stamped on writes (env: STAR_MEMORY_SOURCE)")
	cmd.Flags().String("machine", "", "Machine stamped on writes (env: STAR_MEMORY_MACHINE)")
	return cmd
}

func newMemoryHealthCommand() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "health",
		Short: "Check memory store health",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			store, err := memoryStore(cmd)
			if err != nil {
				return err
			}
			repair, _ := cmd.Flags().GetBool("repair")
			report := store.Health(repair)
			asJSON, _ := cmd.Flags().GetBool("json")
			if asJSON {
				return writeMemoryJSON(cmd, report)
			}
			out := cmd.OutOrStdout()
			if _, err := fmt.Fprintf(out, "%s: %s (%d profiles, %d concepts)\n", report.Status, report.Root, report.ProfileCount, report.ConceptCount); err != nil {
				return err
			}
			for _, issue := range report.Issues {
				if _, err := fmt.Fprintf(out, "- %s\n", issue); err != nil {
					return err
				}
			}
			return nil
		},
	}
	addMemoryRootFlag(cmd)
	addMemoryJSONFlag(cmd)
	cmd.Flags().Bool("repair", false, "Restore the default profile and repair search indexes when needed")
	return cmd
}

func newMemoryRebuildIndexCommand() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "rebuild-index",
		Short: "Rebuild the search indexes for all memory profiles",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			store, err := memoryStore(cmd)
			if err != nil {
				return err
			}
			profiles, err := store.ListProfiles()
			if err != nil {
				return err
			}
			if len(profiles) == 0 {
				if err := store.Init(); err != nil {
					return err
				}
				profiles, err = store.ListProfiles()
				if err != nil {
					return err
				}
			}
			for _, profile := range profiles {
				if err := store.RebuildIndex(profile.ID); err != nil {
					return fmt.Errorf("rebuild index for profile %q: %w", profile.ID, err)
				}
			}
			asJSON, _ := cmd.Flags().GetBool("json")
			if asJSON {
				return writeMemoryJSON(cmd, map[string]any{"ok": true, "root": store.Root(), "profileCount": len(profiles)})
			}
			_, err = fmt.Fprintf(cmd.OutOrStdout(), "Rebuilt memory indexes for %d profiles at %s\n", len(profiles), store.Root())
			return err
		},
	}
	addMemoryRootFlag(cmd)
	addMemoryJSONFlag(cmd)
	return cmd
}

func newMemorySearchCommand() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "search",
		Short: "Search local memory concepts",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			query, _ := cmd.Flags().GetString("query")
			if strings.TrimSpace(query) == "" {
				return fmt.Errorf("--query must not be blank")
			}
			store, err := memoryStore(cmd)
			if err != nil {
				return err
			}
			profileID, _ := cmd.Flags().GetString("profile-id")
			limit, _ := cmd.Flags().GetInt("limit")
			results, err := store.Search(profileID, query, max(1, limit))
			if err != nil {
				return err
			}
			out := cmd.OutOrStdout()
			asJSON, _ := cmd.Flags().GetBool("json")
			if asJSON {
				return writeMemoryJSON(cmd, results)
			}
			if len(results) == 0 {
				_, err := fmt.Fprintln(out, "No matching memory concepts.")
				return err
			}
			for _, result := range results {
				if _, err := fmt.Fprintf(out, "%s\t%s\n", result.ConceptID, result.Title); err != nil {
					return err
				}
			}
			return nil
		},
	}
	addMemoryRootFlag(cmd)
	addMemoryJSONFlag(cmd)
	cmd.Flags().String("query", "", "Search query")
	_ = cmd.MarkFlagRequired("query")
	cmd.Flags().String("profile-id", starmemory.DefaultProfileID, "Memory profile ID")
	cmd.Flags().Int("limit", 5, "Maximum number of results")
	return cmd
}

func newMemoryPrintShellCommand() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "print-shell",
		Short: "Print the Star Memory instructions for agents",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			machine, _ := cmd.Flags().GetString("machine")
			_, err := fmt.Fprint(cmd.OutOrStdout(), starmemory.RenderThinShell(machine))
			return err
		},
	}
	cmd.Flags().String("machine", "", "Machine shown in the instructions (env: STAR_MEMORY_MACHINE)")
	return cmd
}
