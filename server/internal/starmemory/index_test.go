package starmemory

import (
	"bytes"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"unicode/utf8"
)

func requireSearch(t *testing.T, store *Store, query string, limit int) []SearchResult {
	t.Helper()
	results, err := store.Search(DefaultProfileID, query, limit)
	if err != nil {
		t.Fatal(err)
	}
	return results
}

func TestTokenize(t *testing.T) {
	got := tokenize("MUL-123 contextTokens foo_bar Élan 双塔模型")
	want := []string{"mul-123", "contexttokens", "foo_bar", "élan", "双", "双塔", "塔", "塔模", "模", "模型", "型"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("tokens = %q, want %q", got, want)
	}
}

func TestBM25Ranking(t *testing.T) {
	store := testStore(t)
	requireInit(t, store)
	for _, concept := range []WriteConceptInput{
		{ConceptID: "body-hit", Type: "Reference", Body: "ranking"},
		{ConceptID: "tags-hit", Type: "Reference", Tags: []string{"ranking"}},
		{ConceptID: "title-hit", Type: "Reference", Title: "Ranking"},
		{ConceptID: "phrase-hit", Type: "SOP", Body: "ordinary exact phrase here"},
		{ConceptID: "phrase-reversed", Type: "SOP", Body: "ordinary phrase exact here"},
		{ConceptID: "cjk", Type: "Project", Title: "星舵共享记忆", Body: strings.Repeat("无关内容", 60) + "双塔模型"},
		{ConceptID: "identifiers", Type: "Project", Title: "MUL-123", Body: "worker-managed contextTokens run_state"},
	} {
		requireWrite(t, store, concept)
	}
	for _, tc := range []struct {
		query string
		want  []string
	}{
		{"ranking", []string{"title-hit", "tags-hit", "body-hit"}},
		{"exact phrase", []string{"phrase-hit", "phrase-reversed"}},
		{"双塔", []string{"cjk"}},
		{"星舵记忆", []string{"cjk"}},
		{"worker-managed", []string{"identifiers"}},
		{"contextTokens", []string{"identifiers"}},
		{"MUL-123", []string{"identifiers"}},
		{"run_state", []string{"identifiers"}},
	} {
		t.Run(tc.query, func(t *testing.T) {
			results := requireSearch(t, store, tc.query, 0)
			var ids []string
			for _, result := range results {
				ids = append(ids, result.ConceptID)
				if result.Score <= 0 || !utf8.ValidString(result.Snippet) || result.Snippet == "" {
					t.Errorf("invalid result: %+v", result)
				}
			}
			if !reflect.DeepEqual(ids, tc.want) {
				t.Fatalf("results = %v, want %v", ids, tc.want)
			}
		})
	}
	if results := requireSearch(t, store, "双塔", 1); len(results) != 1 || !strings.Contains(results[0].Snippet, "双塔模型") {
		t.Fatalf("snippet around late CJK hit = %+v", results)
	}
	if results := requireSearch(t, store, "ranking", -3); len(results) != 1 || results[0].ConceptID != "title-hit" {
		t.Fatalf("search with clamped limit = %+v", results)
	}
}

func TestIndexIncrementalSync(t *testing.T) {
	store := testStore(t)
	requireInit(t, store)
	requireWrite(t, store, WriteConceptInput{ConceptID: "projects/editable", Type: "Project", Body: "firstmarker"})
	requireWrite(t, store, WriteConceptInput{ConceptID: "projects/removed", Type: "Project", Body: "removedmarker"})
	dir, err := store.profileDir(DefaultProfileID)
	if err != nil {
		t.Fatal(err)
	}
	before, err := os.Lstat(cachePath(dir))
	if err != nil {
		t.Fatal(err)
	}
	requireSearch(t, store, "firstmarker", 0)
	after, err := os.Lstat(cachePath(dir))
	if err != nil || !os.SameFile(before, after) {
		t.Fatalf("unchanged search replaced the cache: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "projects", "editable.md"), []byte("---\ntype: Project\ntitle: Edited concept\n---\n\nsecondmarker"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(dir, "projects", "removed.md")); err != nil {
		t.Fatal(err)
	}
	if report := store.Health(false); report.OK || report.ConceptCount != 1 || report.Status != "degraded" {
		t.Fatalf("stale index health = %+v", report)
	}
	if found := requireSearch(t, store, "secondmarker", 0); len(found) != 1 || found[0].Title != "Edited concept" {
		t.Fatalf("external edit search = %+v", found)
	}
	for _, query := range []string{"firstmarker", "removedmarker"} {
		if found := requireSearch(t, store, query, 0); len(found) != 0 {
			t.Errorf("stale results for %q = %+v", query, found)
		}
	}
	if report := store.Health(false); !report.OK || report.ConceptCount != 1 {
		t.Fatalf("updated index health = %+v", report)
	}
}

func TestHealthRepair(t *testing.T) {
	store := testStore(t)
	if report := store.Health(false); report.OK || report.Status != "degraded" {
		t.Fatalf("empty store health = %+v", report)
	}
	if report := store.Health(true); !report.OK || !report.Repaired || report.ProfileCount != 1 || report.Status != "repaired" {
		t.Fatalf("initial repair = %+v", report)
	}
	requireWrite(t, store, WriteConceptInput{ConceptID: "guide", Type: "Reference", Body: "persisted information"})
	dir, err := store.profileDir(DefaultProfileID)
	if err != nil {
		t.Fatal(err)
	}
	for _, corrupted := range []string{"{", `{"schemaVersion":2,"entries":{}}`, `{"schemaVersion":1,"entries":{}}`} {
		if err := os.WriteFile(cachePath(dir), []byte(corrupted), 0600); err != nil {
			t.Fatal(err)
		}
		if report := store.Health(false); report.OK || report.Repaired || report.ConceptCount != 1 || len(report.Issues) == 0 {
			t.Fatalf("corrupt cache health = %+v", report)
		}
		data, err := os.ReadFile(cachePath(dir))
		if err != nil || !bytes.Equal(data, []byte(corrupted)) {
			t.Fatalf("read-only health modified cache: %q, %v", data, err)
		}
		if report := store.Health(true); !report.OK || !report.Repaired || report.ConceptCount != 1 || report.Status != "repaired" {
			t.Fatalf("cache repair = %+v", report)
		}
	}
	if found := requireSearch(t, store, "persisted", 0); len(found) != 1 || found[0].ConceptID != "guide" {
		t.Fatalf("rebuilt search = %+v", found)
	}
	if report := store.Health(false); !report.OK || report.Repaired || report.Status != "healthy" {
		t.Fatalf("after repair health = %+v", report)
	}
	for _, requiredFile := range []string{"PROFILE.md", "log.md", "index.md"} {
		if err := os.Remove(filepath.Join(dir, requiredFile)); err != nil {
			t.Fatal(err)
		}
		if report := store.Health(false); report.OK || report.Status != "degraded" || len(report.Issues) == 0 {
			t.Fatalf("missing %s health = %+v", requiredFile, report)
		}
		if report := store.Health(true); !report.OK || !report.Repaired || report.Status != "repaired" {
			t.Fatalf("missing %s repair = %+v", requiredFile, report)
		}
		if _, err := store.OpenProfile(DefaultProfileID); err != nil {
			t.Fatalf("reopen after %s repair: %v", requiredFile, err)
		}
	}
}
