package starmemory

import (
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
)

func testStore(t *testing.T) *Store {
	t.Helper()
	store, err := NewStore(StoreOptions{Root: t.TempDir(), Machine: "test-machine", Source: "test-agent"})
	if err != nil {
		t.Fatal(err)
	}
	return store
}

func requireInit(t *testing.T, store *Store) {
	t.Helper()
	if err := store.Init(); err != nil {
		t.Fatal(err)
	}
}

func requireWrite(t *testing.T, store *Store, input WriteConceptInput) Concept {
	t.Helper()
	concept, err := store.WriteConcept(DefaultProfileID, input)
	if err != nil {
		t.Fatal(err)
	}
	return concept
}

func TestProfileLifecycle(t *testing.T) {
	store := testStore(t)
	requireInit(t, store)
	self, err := store.OpenProfile(DefaultProfileID)
	if err != nil || self.Name != DefaultProfileName || self.Persona != DefaultPersona {
		t.Fatalf("default profile = %+v, %v", self, err)
	}
	custom, err := store.CreateProfile("test-profile", "Reviewer", "Review decisions.")
	if err != nil || custom.Name != "Reviewer" || custom.Persona != "Review decisions." {
		t.Fatalf("custom profile = %+v, %v", custom, err)
	}
	if err := store.AppendLog(DefaultProfileID, "initialized", "recorded setup"); err != nil {
		t.Fatal(err)
	}
	requireInit(t, store)
	profiles, err := store.ListProfiles()
	if err != nil || len(profiles) != 2 || !strings.Contains(profiles[0].Log, "recorded setup") || profiles[1] != custom {
		t.Fatalf("profiles after repeated init = %+v, %v", profiles, err)
	}
	if err := store.DeleteProfile(custom.ID); err != nil {
		t.Fatal(err)
	}
	profiles, err = store.ListProfiles()
	if err != nil || len(profiles) != 1 || profiles[0].ID != self.ID {
		t.Fatalf("profiles after delete = %+v, %v", profiles, err)
	}
}

func TestConceptRoundTripAndLog(t *testing.T) {
	store := testStore(t)
	requireInit(t, store)
	requireWrite(t, store, WriteConceptInput{ConceptID: "projects/z", Type: "Project"})
	requireWrite(t, store, WriteConceptInput{ConceptID: "playbook", Type: "SOP"})
	input := WriteConceptInput{
		ConceptID: " projects/a.md ", Type: "Decision", Description: "A test decision", Body: "\nFirst line\nSecond line\n",
		Tags:      []string{"planning", "review"},
		ExtraJSON: `{"type":"wrong","machine":"wrong","source":"wrong","timestamp":"wrong","title":"wrong","__proto__":1,"constructor":2,"prototype":3,"priority":"high","nested":{"prototype":true,"visible":true}}`,
	}
	written := requireWrite(t, store, input)
	read, err := store.ReadConcept(DefaultProfileID, "projects/a.md")
	if err != nil || !reflect.DeepEqual(read, written) {
		t.Fatalf("read = %+v, %v, want %+v", read, err, written)
	}
	if read.ConceptID != "projects/a" || read.Title != "a" || read.Body != input.Body || read.Type != input.Type || read.Machine != "test-machine" || read.Source != "test-agent" {
		t.Fatalf("unexpected concept: %+v", read)
	}
	if _, err := time.Parse(time.RFC3339, read.Timestamp); err != nil {
		t.Fatalf("timestamp = %q: %v", read.Timestamp, err)
	}
	wantExtra := map[string]any{"priority": "high", "nested": map[string]any{"visible": true}}
	if !reflect.DeepEqual(read.Extra, wantExtra) {
		t.Fatalf("extra frontmatter = %#v, want %#v", read.Extra, wantExtra)
	}
	for _, action := range []string{"wrote", "reviewed"} {
		if err := store.AppendLog(DefaultProfileID, action, "test detail"); err != nil {
			t.Fatal(err)
		}
	}
	profile, err := store.OpenProfile(DefaultProfileID)
	if err != nil {
		t.Fatal(err)
	}
	wantIndex := "# Concept index\n\n## Root\n- [playbook](playbook.md)\n\n## projects\n- [a](projects/a.md) — A test decision\n- [z](projects/z.md)\n"
	if profile.Index != wantIndex {
		t.Fatalf("concept map = %s", profile.Index)
	}
	day := "## " + time.Now().Format(time.DateOnly)
	if strings.Count(profile.Log, day) != 1 || !strings.Contains(profile.Log, "- **wrote**: test detail (source: test-agent, machine: test-machine)\n- **reviewed**:") {
		t.Fatalf("activity log = %s", profile.Log)
	}
	for _, invalid := range []WriteConceptInput{{ConceptID: "bad", Type: " "}, {ConceptID: "bad", Type: "SOP", ExtraJSON: "[]"}, {ConceptID: "bad", Type: "SOP", ExtraJSON: "null"}} {
		if _, err := store.WriteConcept(DefaultProfileID, invalid); err == nil {
			t.Fatalf("accepted invalid concept %+v", invalid)
		}
	}
}

func TestPathValidation(t *testing.T) {
	store := testStore(t)
	requireInit(t, store)
	for _, id := range []string{"", "../escape", "projects/../escape", "/escape", `projects\escape`, "projects//test", "projects/./test", "projects/.hidden/test", "control\x01test", "index", "log.md", "PROFILE", "AGENT.md"} {
		if _, err := store.ReadConcept(DefaultProfileID, id); err == nil {
			t.Errorf("read accepted %q", id)
		}
		if _, err := store.WriteConcept(DefaultProfileID, WriteConceptInput{ConceptID: id, Type: "SOP"}); err == nil {
			t.Errorf("write accepted %q", id)
		}
		if _, err := NormalizeConceptID(id); err == nil {
			t.Errorf("normalization accepted %q", id)
		}
	}
	for _, id := range []string{"", "SELF", "../other", "/other", "_other", strings.Repeat("a", 65)} {
		if _, err := store.CreateProfile(id, "", ""); err == nil {
			t.Errorf("create accepted profile ID %q", id)
		}
	}
}

func TestSymlinkRefusal(t *testing.T) {
	store := testStore(t)
	requireInit(t, store)
	dir, err := store.profileDir(DefaultProfileID)
	if err != nil {
		t.Fatal(err)
	}
	outside := t.TempDir()
	file := filepath.Join(outside, "note.md")
	if err := os.WriteFile(file, []byte("untouched"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(dir, "external")); err != nil {
		t.Skipf("cannot create fixture symlinks: %v", err)
	}
	if err := os.Symlink(file, filepath.Join(dir, "link.md")); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"external/note", "link"} {
		if _, err := store.ReadConcept(DefaultProfileID, id); err == nil || !strings.Contains(err.Error(), "symlink") {
			t.Errorf("read %q: %v", id, err)
		}
		if _, err := store.WriteConcept(DefaultProfileID, WriteConceptInput{ConceptID: id, Type: "SOP"}); err == nil || !strings.Contains(err.Error(), "symlink") {
			t.Errorf("write %q: %v", id, err)
		}
	}
	if err := store.DeleteProfile(DefaultProfileID); err == nil {
		t.Fatal("deleted a profile containing symlinks")
	}
	data, err := os.ReadFile(file)
	if err != nil || string(data) != "untouched" {
		t.Fatalf("symlink target = %q, %v", data, err)
	}
	otherRoot := filepath.Join(t.TempDir(), "link")
	if err := os.Symlink(store.Root(), otherRoot); err != nil {
		t.Fatal(err)
	}
	linkedStore, err := NewStore(StoreOptions{Root: otherRoot})
	if err != nil {
		t.Fatal(err)
	}
	if report := linkedStore.Health(true); report.OK || report.Status != "error" {
		t.Fatalf("linked root health = %+v", report)
	}
}

func TestConcurrentWrites(t *testing.T) {
	store := testStore(t)
	requireInit(t, store)
	const writers = 16
	var pending sync.WaitGroup
	for i := range writers {
		pending.Go(func() {
			id := fmt.Sprintf("projects/concept-%02d", i)
			secondStore, err := NewStore(StoreOptions{Root: store.Root(), Machine: "test-machine", Source: "test-agent"})
			if err != nil {
				t.Error(err)
				return
			}
			if _, err := secondStore.WriteConcept(DefaultProfileID, WriteConceptInput{ConceptID: id, Type: "Project", Body: id}); err != nil {
				t.Error(err)
			}
			if err := secondStore.AppendLog(DefaultProfileID, "wrote", id); err != nil {
				t.Error(err)
			}
		})
	}
	pending.Wait()
	profile, err := store.OpenProfile(DefaultProfileID)
	if err != nil || strings.Count(profile.Index, "- [") != writers || strings.Count(profile.Log, "- **wrote**") != writers {
		t.Fatalf("concurrent updates: index = %q, log = %q, error = %v", profile.Index, profile.Log, err)
	}
	for i := range writers {
		id := fmt.Sprintf("projects/concept-%02d", i)
		concept, err := store.ReadConcept(DefaultProfileID, id)
		if err != nil || concept.Body != id {
			t.Errorf("read %q: %+v, %v", id, concept, err)
		}
	}
	if report := store.Health(false); !report.OK || report.ConceptCount != writers {
		t.Fatalf("concurrent index = %+v", report)
	}
}

func TestStoreOptionPrecedence(t *testing.T) {
	envRoot := t.TempDir()
	t.Setenv("STAR_MEMORY_ROOT", envRoot)
	t.Setenv("STAR_MEMORY_MACHINE", "env-machine")
	t.Setenv("STAR_MEMORY_SOURCE", "env-source")
	store, err := NewStore(StoreOptions{})
	if err != nil || store.Root() != envRoot || store.machine != "env-machine" || store.source != "env-source" {
		t.Fatalf("environment options = %+v, %v", store, err)
	}
	explicit := testStore(t)
	if explicit.Root() == envRoot || explicit.machine != "test-machine" || explicit.source != "test-agent" {
		t.Fatalf("explicit options = %+v", explicit)
	}
}
