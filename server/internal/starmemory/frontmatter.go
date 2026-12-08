package starmemory

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"path"
	"path/filepath"
	"strings"
	"time"

	"gopkg.in/yaml.v3"
)

type Concept struct {
	ConceptID   string         `json:"concept_id" yaml:"-"`
	Type        string         `json:"type" yaml:"type"`
	Title       string         `json:"title" yaml:"title"`
	Description string         `json:"description" yaml:"description"`
	Tags        []string       `json:"tags" yaml:"tags"`
	Timestamp   string         `json:"timestamp" yaml:"timestamp"`
	Machine     string         `json:"machine" yaml:"machine"`
	Source      string         `json:"source" yaml:"source"`
	Body        string         `json:"body" yaml:"-"`
	Extra       map[string]any `json:"extra,omitempty" yaml:",inline"`
}

type WriteConceptInput struct {
	ConceptID   string   `json:"concept_id"`
	Type        string   `json:"type"`
	Title       string   `json:"title"`
	Description string   `json:"description"`
	Tags        []string `json:"tags"`
	Body        string   `json:"body"`
	ExtraJSON   string   `json:"extra_json"`
}

func parseMarkdown(data []byte, metadata any) (string, error) {
	first, rest, ok := bytes.Cut(data, []byte("\n"))
	if !ok || string(bytes.TrimSuffix(first, []byte("\r"))) != "---" {
		return string(data), nil
	}
	remaining := rest
	for len(remaining) > 0 {
		line, next, _ := bytes.Cut(remaining, []byte("\n"))
		if string(bytes.TrimSuffix(line, []byte("\r"))) == "---" {
			if err := yaml.Unmarshal(rest[:len(rest)-len(remaining)], metadata); err != nil {
				return "", err
			}
			if bytes.HasPrefix(next, []byte("\r\n")) {
				next = next[2:]
			} else {
				next = bytes.TrimPrefix(next, []byte("\n"))
			}
			return string(next), nil
		}
		remaining = next
	}
	return "", errors.New("unterminated YAML frontmatter")
}

func marshalMarkdown(metadata any, body string) ([]byte, error) {
	header, err := yaml.Marshal(metadata)
	if err != nil {
		return nil, err
	}
	return []byte("---\n" + string(header) + "---\n\n" + body), nil
}

func (s *Store) readConcept(dir, id, filename string) (Concept, error) {
	data, err := s.read(filepath.Join(dir, filename))
	if err != nil {
		return Concept{}, err
	}
	concept := Concept{ConceptID: id}
	concept.Body, err = parseMarkdown(data, &concept)
	if err != nil {
		return Concept{}, fmt.Errorf("concept %q: %w", id, err)
	}
	if concept.Title == "" {
		concept.Title = path.Base(id)
	}
	return concept, nil
}

func (s *Store) ReadConcept(profileID, conceptID string) (Concept, error) {
	id, err := NormalizeConceptID(conceptID)
	if err != nil {
		return Concept{}, err
	}
	dir, err := s.profileDir(profileID)
	if err != nil {
		return Concept{}, err
	}
	return s.readConcept(dir, id, filepath.FromSlash(id)+".md")
}

func (s *Store) WriteConcept(profileID string, input WriteConceptInput) (Concept, error) {
	id, err := NormalizeConceptID(input.ConceptID)
	if err != nil {
		return Concept{}, err
	}
	kind := strings.TrimSpace(input.Type)
	if kind == "" {
		return Concept{}, errors.New("type is required")
	}
	concept := Concept{
		ConceptID: id, Type: kind, Title: input.Title, Description: input.Description,
		Tags: input.Tags, Body: input.Body, Machine: s.machine, Source: s.source,
	}
	if concept.Title == "" {
		concept.Title = path.Base(id)
	}
	if input.ExtraJSON != "" {
		if err := json.Unmarshal([]byte(input.ExtraJSON), &concept.Extra); err != nil || concept.Extra == nil {
			return Concept{}, errors.New("extra_json must be a JSON object")
		}
		removeBlockedKeys(concept.Extra)
		for _, key := range []string{"type", "title", "description", "tags", "timestamp", "machine", "source"} {
			delete(concept.Extra, key)
		}
	}
	err = s.withProfileLock(profileID, false, func(dir string) error {
		concept.Timestamp = time.Now().Format(time.RFC3339)
		data, err := marshalMarkdown(concept, concept.Body)
		if err != nil {
			return err
		}
		file := filepath.Join(dir, filepath.FromSlash(id)+".md")
		if err := s.mkdir(filepath.Dir(file)); err != nil {
			return err
		}
		if err := s.atomicWrite(file, data); err != nil {
			return err
		}
		index, err := s.syncIndex(dir, false)
		if err != nil {
			return err
		}
		return s.writeConceptMap(dir, index)
	})
	if err != nil {
		return Concept{}, err
	}
	return concept, nil
}

func removeBlockedKeys(value any) {
	switch value := value.(type) {
	case map[string]any:
		for key, child := range value {
			switch key {
			case "__proto__", "constructor", "prototype":
				delete(value, key)
			default:
				removeBlockedKeys(child)
			}
		}
	case []any:
		for _, item := range value {
			removeBlockedKeys(item)
		}
	}
}
