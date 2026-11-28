package service

import (
	"regexp"
	"strings"
	"testing"
)

func TestMikaReceivesCurrentCockpitSkillAndInstructions(t *testing.T) {
	found := false
	for _, skill := range loadBuiltinSkills(MikaSystemKey) {
		if skill.Name == "multica-cockpit" {
			found = true
		}
	}
	if !found {
		t.Fatal("Mika task claims do not include the cockpit skill")
	}
	instructions := MikaSystemInstructions("Renamed chief")
	for _, contract := range []string{"multica-cockpit", "project/module", "formal human review", "workspace operation"} {
		if !strings.Contains(instructions, contract) {
			t.Errorf("Mika is missing cockpit contract %q", contract)
		}
	}
	text, err := builtinSkillsFS.ReadFile("builtin_skills/multica-cockpit/references/meeting-tasks.md")
	if err != nil {
		t.Fatal(err)
	}
	for _, contract := range []string{"system_key=mika", "ordinary Issues", "not prerequisites", "new compose", "same commit"} {
		if !strings.Contains(string(text), contract) {
			t.Errorf("embedded cockpit skill is missing %q", contract)
		}
	}
}

// The routing body is what every activation pays for, and it is also where the
// plan model is stated. Pin the statements an agent must not have to guess:
// three fixed levels, the issue's single work-item filing, L1/L2 names coming
// from titles, related links never filing, and the one-time reconcile command.
func TestCockpitSkillBodyStatesTheWorkItemModel(t *testing.T) {
	body, err := builtinSkillsFS.ReadFile("builtin_skills/multica-cockpit/SKILL.md")
	if err != nil {
		t.Fatal(err)
	}
	for _, contract := range []string{
		"Project → module → work item",
		"`issue.work_item_id`",
		"`project.title` / `module.title`",
		"Related links never file",
		"multica cockpit reconcile",
		"`--include-closed`",
		"Never run `multica update`",
	} {
		if !strings.Contains(string(body), contract) {
			t.Errorf("cockpit SKILL.md is missing %q", contract)
		}
	}

	changes, err := builtinSkillsFS.ReadFile("builtin_skills/multica-cockpit/references/changes.md")
	if err != nil {
		t.Fatalf("the review queue and event frames moved out of cockpit.md but are not embedded: %v", err)
	}
	for _, contract := range []string{"cockpit:changed", "work_item_changed", "name` is only proposable on a work item"} {
		if !strings.Contains(string(changes), contract) {
			t.Errorf("changes.md is missing %q", contract)
		}
	}
}

// TestCockpitSkillRoutingReachesEveryReference keeps the reference set one hop
// from the activation body. The body is the only file loaded on activation, so
// a reference the router never names is unreachable, and a link naming a file
// that is not shipped sends an agent to open a path that does not exist. The
// check also runs over the references themselves: their cross-links are how an
// agent moves between contracts once it has opened one.
func TestCockpitSkillRoutingReachesEveryReference(t *testing.T) {
	skill, ok := findSkill(t, "multica-cockpit")
	if !ok {
		return
	}
	_, body, ok := splitFrontmatter(skill.Content)
	if !ok {
		t.Fatal("cockpit SKILL.md has no frontmatter")
	}

	shipped := make(map[string]bool, len(skill.Files))
	for _, f := range skill.Files {
		shipped[f.Path] = true
	}

	link := regexp.MustCompile(`references/[a-z-]+\.md`)
	for _, f := range skill.Files {
		if !strings.HasPrefix(f.Path, "references/") {
			t.Errorf("supporting file %q is not under references/; the routing table only addresses that directory", f.Path)
		}
		if !strings.Contains(body, f.Path) {
			t.Errorf("SKILL.md never names %q, so nothing can reach it from the activation body", f.Path)
		}
	}
	for _, cited := range link.FindAllString(body, -1) {
		if !shipped[cited] {
			t.Errorf("SKILL.md points at %q, which the skill does not ship", cited)
		}
	}
	for _, f := range skill.Files {
		for _, cited := range link.FindAllString(f.Content, -1) {
			if !shipped[cited] {
				t.Errorf("%s points at %q, which the skill does not ship", f.Path, cited)
			}
		}
	}
}

// TestCockpitSkillHasNoStaleContracts pins the corrections that removed
// agent-visible lies: the raw issue PATCH remedy the CLI has replaced, the
// "backend advertises both as false" claim that hid live artifact surfaces, and
// the retired "execution tasks" synonym. It also pins the replacement guidance,
// because deleting the stale claim without naming the working route would leave
// the agent with no remedy at all.
func TestCockpitSkillHasNoStaleContracts(t *testing.T) {
	skill, ok := findSkill(t, "multica-cockpit")
	if !ok {
		return
	}
	files := map[string]string{"SKILL.md": skill.Content}
	for _, f := range skill.Files {
		files[f.Path] = f.Content
	}

	for path, content := range files {
		for _, stale := range []string{
			"PATCH /api/issues",
			"advertises both as false",
			"execution tasks",
		} {
			if strings.Contains(content, stale) {
				t.Errorf("%s still carries stale contract %q", path, stale)
			}
		}
	}

	replacement := files["SKILL.md"] + files["references/actions.md"]
	for _, want := range []string{"child_work_item_mismatch", "multica issue update"} {
		if !strings.Contains(replacement, want) {
			t.Errorf("SKILL.md and actions.md do not document %q; the ownership-move remedy is gone", want)
		}
	}
	if !strings.Contains(files["references/cockpit.md"], "multica cockpit directories fill") {
		t.Error("cockpit.md does not document the folder-repair CLI")
	}
}
