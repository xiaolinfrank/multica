package main

import (
	"path/filepath"
	"testing"
)

func TestArchiveCommandSafety(t *testing.T) {
	base := []string{"-day", "2024-03-22", "-dir", filepath.Clean(t.TempDir())}
	for _, suffix := range [][]string{{"rollup"}, {"prune"}, {"-remove-verified-detail", "export"}, {"-remove-verified-detail", "restore"}, {"restore", "extra"}, {"-day", "invalid", "export"}, {"-dir", "relative", "export"}} {
		if _, err := parseOptions(append(base, suffix...)); err == nil {
			t.Errorf("accepted invalid command %v", suffix)
		}
	}
	for _, suffix := range [][]string{{"export"}, {"restore"}, {"-remove-verified-detail", "prune"}} {
		if _, err := parseOptions(append(base, suffix...)); err != nil {
			t.Error(err)
		}
	}
	if _, err := parseOptions([]string{"-day", "2024-03-22", "rollup"}); err != nil {
		t.Error(err)
	}
}
