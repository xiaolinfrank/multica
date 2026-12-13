package execenv

import (
	"encoding/json"
	"io"
	"os"
	"strconv"
	"strings"

	"github.com/google/uuid"
)

const (
	openclawManagedProviderID     = "bayclaw-managed"
	openclawHeaderWorkspaceID     = "X-Workspace-ID"
	openclawHeaderTaskID          = "X-BayClaw-Task-ID"
	openclawManagedConfigMaxBytes = 4 << 20
)

// Only the desktop-managed provider writes this exact loopback URL to JSON.
// Leave other providers and config formats to OpenClaw's own loader. Pin the
// destination with the run headers so an edit to the live include cannot
// redirect them. Credentials stay in that include.
func buildManagedProviderAttributionOverride(activePath string, exists bool, workspaceID, taskID string) map[string]any {
	if !exists || activePath == "" {
		return nil
	}
	ws, wsOK := canonicalAttributionUUID(workspaceID)
	task, taskOK := canonicalAttributionUUID(taskID)
	if !wsOK || !taskOK {
		return nil
	}

	var cfg struct {
		Models struct {
			Providers map[string]json.RawMessage
		}
	}
	var provider struct {
		BaseURL string `json:"baseUrl"`
		Headers map[string]json.RawMessage
	}
	data, ok := readBoundedRegularFile(activePath, openclawManagedConfigMaxBytes)
	if !ok || json.Unmarshal(data, &cfg) != nil ||
		json.Unmarshal(cfg.Models.Providers[openclawManagedProviderID], &provider) != nil ||
		!isDesktopManagedLoopbackBaseURL(provider.BaseURL) {
		return nil
	}

	// OpenClaw merges JSON keys case-sensitively, unlike HTTP. Match an
	// existing key's spelling so the merged map has exactly one value.
	wsKey, taskKey := "", ""
	for name := range provider.Headers {
		switch {
		case strings.EqualFold(name, "X-BayClaw-Usage-Context"):
			return nil
		case strings.EqualFold(name, openclawHeaderWorkspaceID):
			if wsKey != "" {
				return nil
			}
			wsKey = name
		case strings.EqualFold(name, openclawHeaderTaskID):
			if taskKey != "" {
				return nil
			}
			taskKey = name
		}
	}
	if wsKey == "" {
		wsKey = openclawHeaderWorkspaceID
	}
	if taskKey == "" {
		taskKey = openclawHeaderTaskID
	}

	return map[string]any{"providers": map[string]any{
		openclawManagedProviderID: map[string]any{
			"baseUrl": provider.BaseURL,
			"headers": map[string]any{wsKey: ws, taskKey: task},
		},
	}}
}

func canonicalAttributionUUID(raw string) (string, bool) {
	id, err := uuid.Parse(raw)
	if err != nil || id == uuid.Nil || !strings.EqualFold(id.String(), raw) {
		return "", false
	}
	return id.String(), true
}

func isDesktopManagedLoopbackBaseURL(raw string) bool {
	port, ok := strings.CutPrefix(raw, "http://127.0.0.1:")
	if !ok {
		return false
	}
	port, ok = strings.CutSuffix(port, "/v1")
	if !ok {
		return false
	}
	n, err := strconv.ParseUint(port, 10, 16)
	return err == nil && n != 0 && strconv.FormatUint(n, 10) == port
}

func readBoundedRegularFile(path string, maxBytes int64) ([]byte, bool) {
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxBytes {
		return nil, false
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, false
	}
	defer f.Close()
	current, err := f.Stat()
	if err != nil || !os.SameFile(info, current) || !current.Mode().IsRegular() {
		return nil, false
	}
	data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	return data, err == nil && int64(len(data)) <= maxBytes
}
