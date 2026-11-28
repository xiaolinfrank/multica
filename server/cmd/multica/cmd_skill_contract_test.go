package main

import (
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/spf13/cobra"
	"github.com/spf13/pflag"
)

// TestAllBuiltinSkillCommandExamplesAndFlagsResolve walks every Markdown file
// under server/internal/service/builtin_skills/ (multica-platform,
// multica-cockpit, multica-onboarding), parses fenced shell examples that
// invoke `multica`, and verifies that:
//  1. Every subcommand path resolves in rootCmd's Cobra tree and is executable.
//  2. Every concrete `--flag` cited on that command is registered on that
//     command (local or inherited).
//
// This closes the blind spot where a skill documents a renamed or removed flag
// (or a platform reference drifts from the CLI) while unit tests stay green.
func TestAllBuiltinSkillCommandExamplesAndFlagsResolve(t *testing.T) {
	root := filepath.Join("..", "..", "internal", "service", "builtin_skills")
	if testLaunchDir != "" {
		root = filepath.Join(testLaunchDir, root)
	}

	commandsChecked := 0
	flagsChecked := 0

	err := filepath.WalkDir(root, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil || entry.IsDir() || filepath.Ext(path) != ".md" {
			return walkErr
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(root, path)
		for _, ex := range extractSkillMulticaExamples(string(data)) {
			nCmds, nFlags := checkSkillMulticaCommand(t, rel, ex.line, ex.text)
			commandsChecked += nCmds
			flagsChecked += nFlags
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if commandsChecked < 150 {
		t.Fatalf("only %d built-in skill CLI examples checked; parser coverage dropped", commandsChecked)
	}
	if flagsChecked < 200 {
		t.Fatalf("only %d built-in skill CLI flags checked; flag coverage dropped", flagsChecked)
	}
	t.Logf("verified %d commands and %d flags across built-in skills", commandsChecked, flagsChecked)
}

type skillCLIExample struct {
	line int
	text string
}

// extractSkillMulticaExamples collects `multica ...` invocations inside fenced
// code blocks, joining backslash-continued lines and splitting shell pipelines.
func extractSkillMulticaExamples(md string) []skillCLIExample {
	lines := strings.Split(md, "\n")
	var out []skillCLIExample
	inFence := false
	fenceLang := ""

	for i := 0; i < len(lines); i++ {
		trimmed := strings.TrimSpace(lines[i])
		if strings.HasPrefix(trimmed, "```") {
			if !inFence {
				inFence = true
				fenceLang = strings.ToLower(strings.TrimSpace(strings.TrimPrefix(trimmed, "```")))
			} else {
				inFence = false
				fenceLang = ""
			}
			continue
		}
		if !inFence {
			continue
		}
		// Only inspect shell or untagged code fences; skip json/text/toml/diff.
		if fenceLang != "" && fenceLang != "bash" && fenceLang != "sh" && fenceLang != "zsh" && fenceLang != "shell" {
			continue
		}
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}

		startLine := i + 1
		combined := stripInlineShellComment(trimmed)
		for strings.HasSuffix(combined, `\`) && i+1 < len(lines) {
			combined = strings.TrimSpace(strings.TrimSuffix(combined, `\`))
			i++
			next := stripInlineShellComment(strings.TrimSpace(lines[i]))
			if next != "" {
				combined += " " + next
			}
		}

		for _, seg := range splitShellSegments(combined) {
			seg = strings.TrimSpace(seg)
			// Handle common shell prefixes like `VAR=val multica ...` or `... | multica ...`.
			seg = stripLeadingEnvAssignments(seg)
			if strings.HasPrefix(seg, "multica ") {
				out = append(out, skillCLIExample{line: startLine, text: seg})
			}
		}
	}
	return out
}

func stripInlineShellComment(line string) string {
	inSingle := false
	inDouble := false
	for i := 0; i < len(line); i++ {
		switch line[i] {
		case '\'':
			if !inDouble {
				inSingle = !inSingle
			}
		case '"':
			if !inSingle {
				inDouble = !inDouble
			}
		case '#':
			if !inSingle && !inDouble && (i == 0 || line[i-1] == ' ' || line[i-1] == '\t') {
				return strings.TrimSpace(line[:i])
			}
		}
	}
	return strings.TrimSpace(line)
}

func splitShellSegments(line string) []string {
	var parts []string
	var cur strings.Builder
	inSingle := false
	inDouble := false
	for i := 0; i < len(line); i++ {
		c := line[i]
		switch c {
		case '\'':
			if !inDouble {
				inSingle = !inSingle
			}
			cur.WriteByte(c)
		case '"':
			if !inSingle {
				inDouble = !inDouble
			}
			cur.WriteByte(c)
		case '|':
			if !inSingle && !inDouble {
				// Only split on shell pipe ` | ` (with spaces), not option shorthand `a|b`.
				prevSpace := i > 0 && (line[i-1] == ' ' || line[i-1] == '\t')
				nextSpace := i+1 < len(line) && (line[i+1] == ' ' || line[i+1] == '\t')
				if prevSpace && nextSpace {
					parts = append(parts, cur.String())
					cur.Reset()
					continue
				}
			}
			cur.WriteByte(c)
		case ';':
			if !inSingle && !inDouble {
				parts = append(parts, cur.String())
				cur.Reset()
				continue
			}
			cur.WriteByte(c)
		case '&':
			if !inSingle && !inDouble && i+1 < len(line) && line[i+1] == '&' {
				parts = append(parts, cur.String())
				cur.Reset()
				i++
				continue
			}
			cur.WriteByte(c)
		default:
			cur.WriteByte(c)
		}
	}
	if cur.Len() > 0 {
		parts = append(parts, cur.String())
	}
	return parts
}

func stripLeadingEnvAssignments(seg string) string {
	for {
		fields := strings.Fields(seg)
		if len(fields) < 2 {
			return seg
		}
		first := fields[0]
		eq := strings.IndexByte(first, '=')
		if eq <= 0 || strings.HasPrefix(first, "-") {
			return seg
		}
		// Ensure key looks like a shell identifier.
		validKey := true
		for _, r := range first[:eq] {
			if !((r >= 'A' && r <= 'Z') || (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '_') {
				validKey = false
				break
			}
		}
		if !validKey {
			return seg
		}
		seg = strings.TrimSpace(strings.TrimPrefix(seg, first))
	}
}

// tokenizeShellLine splits a command line respecting single/double quotes and
// records whether each token was quoted (so quoted values like "--foo" are not
// misread as CLI flags).
type shellToken struct {
	text   string
	quoted bool
}

func tokenizeShellLine(line string) []shellToken {
	var tokens []shellToken
	var cur strings.Builder
	inSingle := false
	inDouble := false
	wasQuoted := false
	hasToken := false

	flush := func() {
		if hasToken {
			tokens = append(tokens, shellToken{text: cur.String(), quoted: wasQuoted})
			cur.Reset()
			wasQuoted = false
			hasToken = false
		}
	}

	for i := 0; i < len(line); i++ {
		c := line[i]
		switch {
		case c == '\'' && !inDouble:
			inSingle = !inSingle
			wasQuoted = true
			hasToken = true
		case c == '"' && !inSingle:
			inDouble = !inDouble
			wasQuoted = true
			hasToken = true
		case (c == ' ' || c == '\t') && !inSingle && !inDouble:
			flush()
		default:
			cur.WriteByte(c)
			hasToken = true
		}
	}
	flush()
	return tokens
}

func checkSkillMulticaCommand(t *testing.T, rel string, line int, raw string) (int, int) {
	t.Helper()
	tokens := tokenizeShellLine(raw)
	if len(tokens) < 2 || tokens[0].text != "multica" {
		return 0, 0
	}
	args := tokens[1:]

	// Skip meta-syntax such as `multica <command> --help`.
	if strings.HasPrefix(args[0].text, "<") || strings.HasPrefix(args[0].text, "[") {
		return 0, 0
	}

	// Collect leading command-path words until the first positional arg or
	// subcommand flag, while continuing to scan the entire invocation for
	// `--flag` tokens (even after positional arguments like `<id>`).
	var cmdWords []string
	var flagTokens []string
	inCmdPath := true
	expectingRootFlagValue := false
	for i := 0; i < len(args); i++ {
		tok := args[i]
		cleaned := strings.Trim(tok.text, "[]")
		if cleaned == "" || cleaned == "..." || cleaned == "|" {
			continue
		}
		if tok.quoted {
			expectingRootFlagValue = false
			inCmdPath = false
			continue
		}
		if cleaned == "--" {
			break
		}
		if strings.HasPrefix(cleaned, "--") {
			name := strings.TrimPrefix(cleaned, "--")
			hasEq := false
			if eq := strings.IndexByte(name, '='); eq >= 0 {
				name = name[:eq]
				hasEq = true
			}
			flagTokens = append(flagTokens, name)
			if len(cmdWords) == 0 && lookupFlag(rootCmd, name) != nil {
				// Leading persistent flag like `multica --profile p issue list`.
				expectingRootFlagValue = !hasEq && lookupFlag(rootCmd, name).Value.Type() != "bool"
			} else {
				inCmdPath = false
			}
			continue
		}
		if expectingRootFlagValue {
			expectingRootFlagValue = false
			continue
		}
		if !inCmdPath {
			continue
		}
		if strings.HasPrefix(cleaned, "-") || strings.HasPrefix(cleaned, "<") ||
			strings.HasPrefix(cleaned, "$") || strings.HasPrefix(cleaned, "./") ||
			strings.HasPrefix(cleaned, "/") || strings.Contains(cleaned, ":") {
			inCmdPath = false
			continue
		}
		cmdWords = append(cmdWords, cleaned)
	}
	if len(cmdWords) == 0 {
		return 0, 0
	}

	// Walk down rootCmd matching real subcommands (ignoring positional args like
	// `MUL-123` or `03.02.11` that follow the leaf command).
	cmd := rootCmd
	for _, w := range cmdWords {
		if strings.Contains(w, "|") {
			// Handle shorthand `multica foo a|b` by checking each branch on current cmd.
			checkedCmds, checkedFlags := 0, 0
			for _, branch := range strings.Split(w, "|") {
				sub := findDirectSubcommand(cmd, branch)
				if sub == nil {
					t.Errorf("%s:%d documents unknown subcommand %q under %q in: %s", rel, line, branch, cmd.CommandPath(), raw)
					continue
				}
				checkedCmds++
				checkedFlags += verifyCommandFlags(t, sub, rel, line, raw, flagTokens)
			}
			return checkedCmds, checkedFlags
		}
		next := findDirectSubcommand(cmd, w)
		if next == nil {
			break
		}
		cmd = next
	}

	if cmd == rootCmd {
		t.Errorf("%s:%d documents unknown top-level command %q in: %s", rel, line, cmdWords[0], raw)
		return 0, 0
	}

	// Allow `--help` on group commands; otherwise require an executable leaf
	// command unless the example explicitly ended with `...`.
	hasHelp := false
	for _, f := range flagTokens {
		if f == "help" {
			hasHelp = true
		}
	}
	if !hasHelp && cmd.RunE == nil && cmd.Run == nil && !strings.HasSuffix(strings.TrimSpace(raw), "...") {
		t.Errorf("%s:%d resolves to non-executable group command %q (check subcommand typo) in: %s", rel, line, cmd.CommandPath(), raw)
		return 1, 0
	}

	nFlags := verifyCommandFlags(t, cmd, rel, line, raw, flagTokens)
	return 1, nFlags
}

func findDirectSubcommand(parent *cobra.Command, name string) *cobra.Command {
	for _, sub := range parent.Commands() {
		if sub.Name() == name {
			return sub
		}
		for _, alias := range sub.Aliases {
			if alias == name {
				return sub
			}
		}
	}
	return nil
}

func verifyCommandFlags(t *testing.T, cmd *cobra.Command, rel string, line int, raw string, flagTokens []string) int {
	t.Helper()
	checked := 0
	for _, rawFlag := range flagTokens {
		if rawFlag == "" || rawFlag == "help" || strings.Contains(rawFlag, "*") ||
			strings.Contains(rawFlag, "<") || strings.Contains(rawFlag, "...") ||
			strings.HasSuffix(rawFlag, "-") || rawFlag == "flag" {
			continue
		}
		// Expand shorthand like `summary-overall|next|support` or `file|url`.
		candidates := expandFlagShorthand(rawFlag)
		for _, name := range candidates {
			if name == "" {
				continue
			}
			checked++
			if lookupFlag(cmd, name) == nil {
				t.Errorf("%s:%d documents unknown flag --%s on %q in: %s", rel, line, name, cmd.CommandPath(), raw)
			}
		}
	}
	return checked
}

func lookupFlag(cmd *cobra.Command, name string) *pflag.Flag {
	if f := cmd.Flags().Lookup(name); f != nil {
		return f
	}
	for cur := cmd; cur != nil; cur = cur.Parent() {
		if f := cur.PersistentFlags().Lookup(name); f != nil {
			return f
		}
	}
	return cmd.InheritedFlags().Lookup(name)
}

func expandFlagShorthand(flag string) []string {
	if !strings.Contains(flag, "|") {
		return []string{flag}
	}
	parts := strings.Split(flag, "|")
	// Handle prefix-shared shorthand like `summary-overall|next|support`
	// where subsequent parts have no `-` and share the prefix before the last `-`.
	prefix := ""
	if dash := strings.LastIndexByte(parts[0], '-'); dash >= 0 {
		prefix = parts[0][:dash+1]
	}
	out := make([]string, 0, len(parts))
	out = append(out, parts[0])
	for _, p := range parts[1:] {
		if prefix != "" && !strings.Contains(p, "-") {
			out = append(out, prefix+p)
		} else {
			out = append(out, p)
		}
	}
	return out
}
