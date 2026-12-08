package starmemory

import (
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"math"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
	"unicode"
)

const schemaVersion = 1

type fingerprint struct {
	MTime int64 `json:"mtime"`
	Size  int64 `json:"size"`
}

var fieldWeights = [...]float64{4, 3, 2, 1}

type indexedConcept struct {
	Fingerprint fingerprint            `json:"fingerprint"`
	Concept     Concept                `json:"concept"`
	Lengths     [len(fieldWeights)]int `json:"lengths"`
}

// Each field maps a term to concept IDs and their term frequencies.
type fieldPostings map[string]map[string]int

type conceptIndex struct {
	SchemaVersion int                              `json:"schemaVersion"`
	Entries       map[string]indexedConcept        `json:"entries"`
	Postings      [len(fieldWeights)]fieldPostings `json:"postings"`
}

type conceptFile struct {
	name        string
	fingerprint fingerprint
}

func cachePath(dir string) string { return filepath.Join(dir, ".index", "index.json") }

func (s *Store) scanConcepts(dir string) (map[string]conceptFile, error) {
	if err := s.guard(dir); err != nil {
		return nil, err
	}
	files := make(map[string]conceptFile)
	err := filepath.WalkDir(dir, func(file string, entry fs.DirEntry, err error) error {
		if err != nil || file == dir {
			return err
		}
		if entry.Type()&os.ModeSymlink != 0 {
			return fmt.Errorf("symlink in memory path: %q", file)
		}
		if strings.HasPrefix(entry.Name(), ".") {
			if entry.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if entry.IsDir() || filepath.Ext(file) != ".md" {
			return nil
		}
		rel, err := filepath.Rel(dir, file)
		if err != nil {
			return err
		}
		id, err := NormalizeConceptID(filepath.ToSlash(rel))
		if err != nil {
			return nil
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		if !info.Mode().IsRegular() {
			return fmt.Errorf("not a regular concept file: %q", file)
		}
		files[id] = conceptFile{rel, fingerprint{info.ModTime().UnixNano(), info.Size()}}
		return nil
	})
	return files, err
}

func (s *Store) loadIndex(dir string) (conceptIndex, error) {
	var index conceptIndex
	data, err := s.read(cachePath(dir))
	if err != nil {
		return index, err
	}
	if err := json.Unmarshal(data, &index); err != nil {
		return conceptIndex{}, err
	}
	if index.SchemaVersion != schemaVersion || index.Entries == nil {
		return conceptIndex{}, errors.New("invalid index schema")
	}
	for id, entry := range index.Entries {
		canonical, err := NormalizeConceptID(id + ".md")
		if err != nil || canonical != id || entry.Concept.ConceptID != id ||
			entry.Concept.Title == "" || entry.Fingerprint.Size < 0 {
			return conceptIndex{}, fmt.Errorf("invalid index entry %q", id)
		}
	}
	for field, postings := range index.Postings {
		if postings == nil {
			return conceptIndex{}, errors.New("missing index postings")
		}
		lengths := make(map[string]int, len(index.Entries))
		for term, matches := range postings {
			if term == "" || len(matches) == 0 {
				return conceptIndex{}, errors.New("invalid index term")
			}
			for id, count := range matches {
				entry, ok := index.Entries[id]
				if !ok || count < 1 || count > entry.Lengths[field]-lengths[id] {
					return conceptIndex{}, fmt.Errorf("invalid index postings for %q", id)
				}
				lengths[id] += count
			}
		}
		for id, entry := range index.Entries {
			if entry.Lengths[field] != lengths[id] {
				return conceptIndex{}, fmt.Errorf("invalid index field length for %q", id)
			}
		}
	}
	return index, nil
}

func (s *Store) syncIndex(dir string, rebuild bool) (conceptIndex, error) {
	files, err := s.scanConcepts(dir)
	if err != nil {
		return conceptIndex{}, err
	}
	var index conceptIndex
	if !rebuild {
		index, _ = s.loadIndex(dir)
		if index.Entries != nil && indexMatches(index, files) {
			return index, nil
		}
	}
	if index.Entries == nil {
		index.SchemaVersion = schemaVersion
		index.Entries = make(map[string]indexedConcept, len(files))
		for field := range index.Postings {
			index.Postings[field] = make(fieldPostings)
		}
	}
	index.dropStaleEntries(files)
	for _, id := range slices.Sorted(maps.Keys(files)) {
		if _, cached := index.Entries[id]; cached {
			continue
		}
		file := files[id]
		concept, err := s.readConcept(dir, id, file.name)
		if err != nil {
			return conceptIndex{}, err
		}
		concept.Extra = nil
		entry := indexedConcept{Fingerprint: file.fingerprint, Concept: concept}
		for field, text := range conceptFields(concept) {
			tokens := tokenize(text)
			entry.Lengths[field] = len(tokens)
			postings := index.Postings[field]
			for _, token := range tokens {
				if postings[token] == nil {
					postings[token] = make(map[string]int)
				}
				postings[token][id]++
			}
		}
		index.Entries[id] = entry
	}
	data, err := json.Marshal(index)
	if err != nil {
		return conceptIndex{}, err
	}
	file := cachePath(dir)
	if err := s.mkdir(filepath.Dir(file)); err != nil {
		return conceptIndex{}, err
	}
	if err := s.atomicWrite(file, data); err != nil {
		return conceptIndex{}, err
	}
	return index, nil
}

func (index *conceptIndex) dropStaleEntries(files map[string]conceptFile) {
	stale := make(map[string]bool)
	for id, entry := range index.Entries {
		if file, exists := files[id]; !exists || file.fingerprint != entry.Fingerprint {
			stale[id] = true
			delete(index.Entries, id)
		}
	}
	if len(stale) == 0 {
		return
	}
	for _, postings := range index.Postings {
		for term, matches := range postings {
			maps.DeleteFunc(matches, func(id string, _ int) bool { return stale[id] })
			if len(matches) == 0 {
				delete(postings, term)
			}
		}
	}
}

func (s *Store) SyncIndex(profileID string) error {
	return s.withProfileLock(profileID, false, func(dir string) error {
		_, err := s.syncIndex(dir, false)
		return err
	})
}

func (s *Store) RebuildIndex(profileID string) error {
	return s.withProfileLock(profileID, false, func(dir string) error {
		index, err := s.syncIndex(dir, true)
		if err != nil {
			return err
		}
		return s.writeConceptMap(dir, index)
	})
}

func (s *Store) writeConceptMap(dir string, index conceptIndex) error {
	groups := make(map[string][]string)
	for _, id := range slices.Sorted(maps.Keys(index.Entries)) {
		folder, _, nested := strings.Cut(id, "/")
		if !nested {
			folder = ""
		}
		groups[folder] = append(groups[folder], id)
	}
	var output strings.Builder
	output.WriteString("# Concept index\n")
	titleEscaper := strings.NewReplacer(`\`, `\\`, "[", `\[`, "]", `\]`)
	for _, folder := range slices.Sorted(maps.Keys(groups)) {
		heading := folder
		if folder == "" {
			heading = "Root"
		}
		fmt.Fprintf(&output, "\n## %s\n", heading)
		for _, id := range groups[folder] {
			concept := index.Entries[id].Concept
			link := (&url.URL{Path: id + ".md"}).EscapedPath()
			fmt.Fprintf(&output, "- [%s](%s)", titleEscaper.Replace(singleLine(concept.Title)), strings.ReplaceAll(link, ":", "%3A"))
			if concept.Description != "" {
				fmt.Fprintf(&output, " — %s", singleLine(concept.Description))
			}
			output.WriteByte('\n')
		}
	}
	return s.atomicWrite(filepath.Join(dir, "index.md"), []byte(output.String()))
}

func tokenize(text string) []string {
	runes := []rune(strings.ToLower(text))
	var tokens []string
	for i := 0; i < len(runes); {
		switch r := runes[i]; {
		case unicode.Is(unicode.Han, r):
			tokens = append(tokens, string(r))
			if i+1 < len(runes) && unicode.Is(unicode.Han, runes[i+1]) {
				tokens = append(tokens, string(runes[i:i+2]))
			}
			i++
		case latinOrDigit(r):
			start := i
			i++
			for i < len(runes) {
				r := runes[i]
				if !latinOrDigit(r) && !unicode.IsMark(r) &&
					!((r == '-' || r == '_') && i+1 < len(runes) && latinOrDigit(runes[i+1])) {
					break
				}
				i++
			}
			tokens = append(tokens, string(runes[start:i]))
		default:
			i++
		}
	}
	return tokens
}

func latinOrDigit(r rune) bool { return unicode.Is(unicode.Latin, r) || unicode.IsDigit(r) }

func conceptFields(concept Concept) [len(fieldWeights)]string {
	return [...]string{concept.Title, strings.Join(concept.Tags, " "), concept.Description, concept.Body}
}

type SearchResult struct {
	ProfileID   string   `json:"profile_id"`
	ConceptID   string   `json:"concept_id"`
	Type        string   `json:"type"`
	Title       string   `json:"title"`
	Description string   `json:"description"`
	Tags        []string `json:"tags"`
	Score       float64  `json:"score"`
	Snippet     string   `json:"snippet"`
	Machine     string   `json:"machine"`
	Source      string   `json:"source"`
	Timestamp   string   `json:"timestamp"`
}

func (s *Store) Search(profileID, query string, limit int) ([]SearchResult, error) {
	query = strings.ToLower(strings.TrimSpace(query))
	if query == "" {
		return nil, errors.New("query is required")
	}
	if limit == 0 {
		limit = 5
	}
	limit = min(50, max(1, limit))
	var index conceptIndex
	err := s.withProfileLock(profileID, false, func(dir string) error {
		var err error
		index, err = s.syncIndex(dir, false)
		return err
	})
	if err != nil {
		return nil, err
	}
	results := index.search(profileID, query, tokenize(query))
	return results[:min(limit, len(results))], nil
}

func (index conceptIndex) search(profileID, query string, tokens []string) []SearchResult {
	const k1, b = 1.5, 0.75
	scores := make(map[string]float64)
	queryTokens := slices.Compact(slices.Sorted(slices.Values(tokens)))
	for field, weight := range fieldWeights {
		var totalLength float64
		for _, entry := range index.Entries {
			totalLength += float64(entry.Lengths[field])
		}
		if totalLength == 0 {
			continue
		}
		n := float64(len(index.Entries))
		avgLength := totalLength / n
		for _, token := range queryTokens {
			matches := index.Postings[field][token]
			df := float64(len(matches))
			idf := math.Log1p((n - df + 0.5) / (df + 0.5))
			for id, count := range matches {
				tf := float64(count)
				length := float64(index.Entries[id].Lengths[field])
				scores[id] += weight * idf * tf * (k1 + 1) / (tf + k1*(1-b+b*length/avgLength))
			}
		}
	}
	results := make([]SearchResult, 0, len(scores))
	for id, entry := range index.Entries {
		concept := entry.Concept
		score := scores[id]
		for field, text := range conceptFields(concept) {
			if strings.Contains(strings.ToLower(text), query) {
				score += 2 * fieldWeights[field]
			}
		}
		if score > 0 {
			results = append(results, SearchResult{
				ProfileID: profileID, ConceptID: id, Type: concept.Type, Title: concept.Title,
				Description: concept.Description, Tags: concept.Tags, Score: score,
				Snippet: snippet(concept, query, tokens), Machine: concept.Machine,
				Source: concept.Source, Timestamp: concept.Timestamp,
			})
		}
	}
	slices.SortFunc(results, func(a, b SearchResult) int {
		if a.Score != b.Score {
			return cmp.Compare(b.Score, a.Score)
		}
		return cmp.Compare(a.ConceptID, b.ConceptID)
	})
	return results
}

func snippet(concept Concept, query string, tokens []string) string {
	for _, text := range []string{concept.Body, concept.Description, concept.Title, strings.Join(concept.Tags, " ")} {
		lower := strings.ToLower(text)
		match := strings.Index(lower, query)
		if match < 0 {
			for _, token := range tokens {
				if match = strings.Index(lower, token); match >= 0 {
					break
				}
			}
		}
		if match >= 0 {
			return excerpt(text, len([]rune(lower[:match])))
		}
	}
	return excerpt(concept.Title, 0)
}

func excerpt(text string, match int) string {
	runes := []rune(text)
	start := max(0, match-45)
	end := min(len(runes), start+180)
	result := strings.TrimSpace(singleLine(string(runes[start:end])))
	if start > 0 {
		result = "…" + result
	}
	if end < len(runes) {
		result += "…"
	}
	return result
}

type HealthReport struct {
	OK           bool     `json:"ok"`
	Status       string   `json:"status"`
	Root         string   `json:"root"`
	ProfileCount int      `json:"profileCount"`
	ConceptCount int      `json:"conceptCount"`
	Repaired     bool     `json:"repaired"`
	Issues       []string `json:"issues"`
	CheckedAt    string   `json:"checkedAt"`
}

func (s *Store) Health(repair bool) HealthReport {
	report := HealthReport{Root: s.root, CheckedAt: time.Now().Format(time.RFC3339), Issues: []string{}}
	if err := s.guard(s.root); err != nil {
		report.Status = "error"
		report.Issues = append(report.Issues, err.Error())
		return report
	}
	info, err := os.Stat(s.root)
	switch {
	case repair && errors.Is(err, fs.ErrNotExist):
	case err != nil || !info.IsDir():
		report.Status = "error"
		if err == nil {
			err = fmt.Errorf("memory root is not a directory: %q", s.root)
		}
		report.Issues = append(report.Issues, err.Error())
		return report
	}
	ids, err := s.profileIDs()
	if err != nil {
		report.Status = "error"
		report.Issues = append(report.Issues, err.Error())
		return report
	}
	unresolved := false
	if !slices.Contains(ids, DefaultProfileID) {
		report.Issues = append(report.Issues, "default profile is missing")
		if repair {
			if err := s.Init(); err != nil {
				report.Issues = append(report.Issues, fmt.Sprintf("initialize default profile: %v", err))
				unresolved = true
			} else {
				report.Repaired = true
				ids = append(ids, DefaultProfileID)
				slices.Sort(ids)
			}
		} else {
			unresolved = true
		}
	}
	report.ProfileCount = len(ids)
	for _, id := range ids {
		dir, err := s.profileDir(id)
		if err != nil {
			report.Issues = append(report.Issues, err.Error())
			unresolved = true
			continue
		}
		files, err := s.scanConcepts(dir)
		if err != nil {
			report.Issues = append(report.Issues, fmt.Sprintf("profile %q: %v", id, err))
			unresolved = true
			continue
		}
		report.ConceptCount += len(files)
		profileHealthy := true
		if _, err := s.OpenProfile(id); err != nil {
			report.Issues = append(report.Issues, fmt.Sprintf("profile %q: %v", id, err))
			if repair {
				var repairErr error
				if id == DefaultProfileID {
					repairErr = s.Init()
				} else {
					repairErr = s.RebuildIndex(id)
				}
				if repairErr == nil {
					if _, reopenErr := s.OpenProfile(id); reopenErr == nil {
						report.Repaired = true
					} else {
						report.Issues = append(report.Issues, fmt.Sprintf("repair profile %q: %v", id, reopenErr))
						profileHealthy = false
					}
				} else {
					report.Issues = append(report.Issues, fmt.Sprintf("repair profile %q: %v", id, repairErr))
					profileHealthy = false
				}
			} else {
				profileHealthy = false
			}
		}
		if !profileHealthy {
			unresolved = true
		}
		index, err := s.loadIndex(dir)
		if err == nil && indexMatches(index, files) {
			continue
		}
		if err == nil {
			err = errors.New("index is stale")
		}
		report.Issues = append(report.Issues, fmt.Sprintf("profile %q: %v", id, err))
		if repair {
			if err := s.RebuildIndex(id); err == nil {
				report.Repaired = true
				continue
			} else {
				report.Issues = append(report.Issues, fmt.Sprintf("rebuild profile %q: %v", id, err))
			}
		}
		unresolved = true
	}
	report.OK = !unresolved
	switch {
	case unresolved:
		report.Status = "degraded"
	case report.Repaired:
		report.Status = "repaired"
	default:
		report.Status = "healthy"
	}
	return report
}

func indexMatches(index conceptIndex, files map[string]conceptFile) bool {
	if len(index.Entries) != len(files) {
		return false
	}
	for id, file := range files {
		if entry, ok := index.Entries[id]; !ok || entry.Fingerprint != file.fingerprint {
			return false
		}
	}
	return true
}
