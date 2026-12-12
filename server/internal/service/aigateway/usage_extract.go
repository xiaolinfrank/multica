package aigateway

import (
	"bytes"
	"encoding/json"
	"strings"
)

const (
	// maxSSELineBytes bounds per-line buffering while scanning SSE streams so a
	// pathological upstream line cannot exhaust memory.
	maxSSELineBytes = 256 * 1024
	// maxFullJSONUsageBytes caps full-body buffering for non-streaming JSON
	// responses; larger bodies (e.g. large embedding batches) fall back to
	// scanning a bounded tail window where the "usage" object sits.
	maxFullJSONUsageBytes = 2 * 1024 * 1024
	maxTailWindowBytes    = 64 * 1024
)

// Usage holds token counts extracted from an LLM or embedding response.
type Usage struct {
	PromptTokens     int64
	CompletionTokens int64
	TotalTokens      int64
}

// UsageTracker observes proxied response bytes without interfering with the
// primary response stream or retaining prompt/response text.
type UsageTracker interface {
	Write(p []byte) (int, error)
	Finish() Usage
	// Report returns metering evidence after Finish.
	Report() UsageReport
}

type usageFields struct {
	PromptTokens     *int64 `json:"prompt_tokens"`
	CompletionTokens *int64 `json:"completion_tokens"`
	TotalTokens      *int64 `json:"total_tokens"`
	InputTokens      *int64 `json:"input_tokens"`
	OutputTokens     *int64 `json:"output_tokens"`
}

type usageEnvelope struct {
	Type    string       `json:"type"`
	Usage   *usageFields `json:"usage"`
	Message *struct {
		Usage *usageFields `json:"usage"`
	} `json:"message"`
	Response *struct {
		Usage *usageFields `json:"usage"`
	} `json:"response"`
}

func (u *Usage) applyFields(f *usageFields) {
	if f == nil {
		return
	}
	if f.PromptTokens != nil && *f.PromptTokens >= 0 {
		u.PromptTokens = *f.PromptTokens
	}
	if f.CompletionTokens != nil && *f.CompletionTokens >= 0 {
		u.CompletionTokens = *f.CompletionTokens
	}
	if f.InputTokens != nil && *f.InputTokens >= 0 {
		u.PromptTokens = *f.InputTokens
	}
	if f.OutputTokens != nil && *f.OutputTokens >= 0 {
		u.CompletionTokens = *f.OutputTokens
	}
	if f.TotalTokens != nil && *f.TotalTokens >= 0 {
		u.TotalTokens = *f.TotalTokens
	}
}

func (u *Usage) finalize() Usage {
	out := *u
	if out.PromptTokens < 0 {
		out.PromptTokens = 0
	}
	if out.CompletionTokens < 0 {
		out.CompletionTokens = 0
	}
	if out.TotalTokens < 0 {
		out.TotalTokens = 0
	}
	if out.TotalTokens == 0 && (out.PromptTokens > 0 || out.CompletionTokens > 0) {
		out.TotalTokens = out.PromptTokens + out.CompletionTokens
	}
	return out
}

func applyUsageJSON(u *Usage, payload []byte) {
	if !bytes.Contains(payload, []byte(`"usage"`)) {
		return
	}
	var env usageEnvelope
	if err := json.Unmarshal(payload, &env); err != nil {
		return
	}
	if env.Message != nil && env.Message.Usage != nil {
		u.applyFields(env.Message.Usage)
	}
	if env.Response != nil && env.Response.Usage != nil {
		u.applyFields(env.Response.Usage)
	}
	if env.Usage != nil {
		u.applyFields(env.Usage)
	}
}

// SSEUsageTracker scans Server-Sent Events lines on the fly to extract token
// usage across OpenAI Chat Completions, OpenAI Responses, and Anthropic Messages.
type SSEUsageTracker struct {
	lineBuf   []byte
	overflow  bool
	usage     Usage
	event     []byte
	eventName string
	hasData   bool
	dropEvent bool
	metering  streamUsageReport
	report    UsageReport
	finished  bool
}

// NewSSEUsageTracker creates a bounded-memory SSE usage tracker.
func NewSSEUsageTracker() *SSEUsageTracker {
	return &SSEUsageTracker{}
}

// Write consumes a chunk of SSE bytes. It never returns an error.
func (t *SSEUsageTracker) Write(p []byte) (int, error) {
	if t.finished {
		return len(p), nil
	}
	rest := p
	for len(rest) > 0 {
		idx := bytes.IndexByte(rest, '\n')
		if idx == -1 {
			t.appendSegment(rest)
			break
		}
		t.appendSegment(rest[:idx])
		t.processLine()
		rest = rest[idx+1:]
	}
	return len(p), nil
}

func (t *SSEUsageTracker) appendSegment(seg []byte) {
	if t.overflow {
		return
	}
	if len(t.lineBuf)+len(seg) > maxSSELineBytes {
		t.lineBuf = t.lineBuf[:0]
		t.overflow = true
		return
	}
	t.lineBuf = append(t.lineBuf, seg...)
}

func (t *SSEUsageTracker) processLine() {
	if t.overflow {
		t.overflow = false
		t.lineBuf = t.lineBuf[:0]
		t.dropEvent = true
		return
	}
	line := bytes.TrimSuffix(t.lineBuf, []byte("\r"))
	t.lineBuf = t.lineBuf[:0]
	// Legacy quota extraction accepts usage on each individual data line.
	if legacyLine := bytes.TrimSpace(line); bytes.HasPrefix(legacyLine, []byte("data:")) {
		applyUsageJSON(&t.usage, bytes.TrimSpace(legacyLine[len("data:"):]))
	}
	if len(line) == 0 {
		t.processEvent()
		return
	}
	if t.dropEvent {
		return
	}
	field, value, _ := bytes.Cut(line, []byte(":"))
	value = bytes.TrimPrefix(value, []byte(" "))
	switch string(field) {
	case "event":
		if len(value) > maxUsageIdentifierBytes {
			t.dropEvent = true
			return
		}
		t.eventName = string(value)
	case "data":
		if len(t.event)+len(value)+1 > maxSSELineBytes {
			t.dropEvent = true
			return
		}
		if t.hasData {
			t.event = append(t.event, '\n')
		}
		t.event = append(t.event, value...)
		t.hasData = true
	}
}

func (t *SSEUsageTracker) processEvent() {
	if t.dropEvent {
		t.metering.uncertain = true
	} else if len(bytes.TrimSpace(t.event)) > 0 {
		t.metering.observe(t.eventName, t.event)
	}
	t.event = t.event[:0]
	t.hasData = false
	t.eventName = ""
	t.dropEvent = false
}

// Finish flushes any trailing unterminated line and returns the extracted usage.
func (t *SSEUsageTracker) Finish() Usage {
	if !t.finished {
		if len(t.lineBuf) > 0 || t.overflow {
			t.processLine()
		}
		t.processEvent()
		t.report = t.metering.finish()
		t.lineBuf, t.event = nil, nil
		t.metering = streamUsageReport{}
		t.finished = true
	}
	return t.usage.finalize()
}

// Report returns the metering evidence collected by Finish.
func (t *SSEUsageTracker) Report() UsageReport { return t.report.clone() }

// JSONUsageTracker extracts usage from non-streaming JSON responses with
// bounded memory.
type JSONUsageTracker struct {
	buf        []byte
	exceeded   bool
	tailWindow []byte
	usage      Usage
	report     UsageReport
	finished   bool
}

// NewJSONUsageTracker creates a bounded-memory JSON usage tracker.
func NewJSONUsageTracker() *JSONUsageTracker {
	return &JSONUsageTracker{}
}

// Write consumes a chunk of response bytes. It never returns an error.
func (t *JSONUsageTracker) Write(p []byte) (int, error) {
	if t.finished {
		return len(p), nil
	}
	if !t.exceeded {
		if len(t.buf)+len(p) <= maxFullJSONUsageBytes {
			t.buf = append(t.buf, p...)
			return len(p), nil
		}
		// Transition to tail-window mode and release the large buffer.
		t.exceeded = true
		if len(t.buf) > 0 {
			keep := t.buf
			if len(keep) > maxTailWindowBytes {
				keep = keep[len(keep)-maxTailWindowBytes:]
			}
			t.tailWindow = append(t.tailWindow[:0], keep...)
		}
		t.buf = nil
	}

	if len(p) >= maxTailWindowBytes {
		t.tailWindow = append(t.tailWindow[:0], p[len(p)-maxTailWindowBytes:]...)
		return len(p), nil
	}
	combinedLen := len(t.tailWindow) + len(p)
	if combinedLen > maxTailWindowBytes {
		drop := combinedLen - maxTailWindowBytes
		t.tailWindow = append(t.tailWindow[:0], t.tailWindow[drop:]...)
	}
	t.tailWindow = append(t.tailWindow, p...)
	return len(p), nil
}

// Finish extracts token usage and clears any buffered bytes.
func (t *JSONUsageTracker) Finish() Usage {
	if !t.finished {
		if t.exceeded {
			t.usage = extractUsageFromTail(t.tailWindow)
			t.report = UsageReport{Outcome: "interrupted", Quality: "missing"}
		} else {
			t.usage = ExtractUsageFromJSON(t.buf)
			t.report = ExtractUsageReport(t.buf)
		}
		t.buf, t.tailWindow = nil, nil
		t.finished = true
	}
	return t.usage
}

// Report returns the metering evidence collected by Finish.
func (t *JSONUsageTracker) Report() UsageReport { return t.report.clone() }

// ExtractUsageFromJSON parses token usage from a single JSON response document.
func ExtractUsageFromJSON(data []byte) Usage {
	var u Usage
	applyUsageJSON(&u, data)
	return u.finalize()
}

// extractUsageFromTail finds the last "usage":{...} object inside a bounded
// suffix of an oversized JSON document (such as a multi-megabyte embeddings batch).
func extractUsageFromTail(tail []byte) Usage {
	idx := bytes.LastIndex(tail, []byte(`"usage"`))
	if idx == -1 {
		return Usage{}
	}
	sub := tail[idx+len(`"usage"`):]
	braceStart := bytes.IndexByte(sub, '{')
	if braceStart == -1 {
		return Usage{}
	}
	sub = sub[braceStart:]
	depth := 0
	inString := false
	escaped := false
	end := -1
	for i, b := range sub {
		if inString {
			if escaped {
				escaped = false
				continue
			}
			if b == '\\' {
				escaped = true
				continue
			}
			if b == '"' {
				inString = false
			}
			continue
		}
		switch b {
		case '"':
			inString = true
		case '{':
			depth++
		case '}':
			depth--
			if depth == 0 {
				end = i + 1
			}
		}
		if end != -1 {
			break
		}
	}
	if end == -1 {
		return Usage{}
	}
	var fields usageFields
	if err := json.Unmarshal(sub[:end], &fields); err != nil {
		return Usage{}
	}
	var u Usage
	u.applyFields(&fields)
	return u.finalize()
}

// IsEventStreamContentType reports whether the HTTP Content-Type indicates SSE.
func IsEventStreamContentType(contentType string) bool {
	return strings.Contains(strings.ToLower(contentType), "text/event-stream")
}
