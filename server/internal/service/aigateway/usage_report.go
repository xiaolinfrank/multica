package aigateway

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"math"
	"strings"
)

// UsageReport holds provider evidence. Nil counters indicate unavailable evidence.
type UsageReport struct {
	InputTokens, OutputTokens, TotalTokens *int64
	CacheReadTokens, CacheWriteTokens      *int64
	ReasoningTokens, ToolSearchCalls       *int64
	Quality, Outcome, Model                string
}

func (r UsageReport) clone() UsageReport {
	for _, field := range []**int64{&r.InputTokens, &r.OutputTokens, &r.TotalTokens,
		&r.CacheReadTokens, &r.CacheWriteTokens, &r.ReasoningTokens, &r.ToolSearchCalls} {
		if *field != nil {
			value := **field
			*field = &value
		}
	}
	return r
}

const (
	usageInput = iota
	usageOutput
	usageTotal
	usageCacheRead
	usageCacheWrite
	usageReasoning
	usageSearch
	usageMetricCount
)

type usageEvidence struct {
	counts         [usageMetricCount]*int64
	disputed       [usageMetricCount]bool
	invalid        bool
	derived        bool
	anthropicCache bool
}

func (e *usageEvidence) set(metric int, value *int64, compare bool) {
	if value == nil || e.disputed[metric] {
		return
	}
	if old := e.counts[metric]; compare && old != nil && *old != *value {
		e.counts[metric] = nil
		e.disputed[metric] = true
		return
	}
	e.counts[metric] = value
}

func (e *usageEvidence) merge(snapshot usageEvidence, compare bool) {
	e.invalid = e.invalid || snapshot.invalid
	e.derived = e.derived || snapshot.derived
	e.anthropicCache = e.anthropicCache || snapshot.anthropicCache
	for metric, value := range snapshot.counts {
		if snapshot.disputed[metric] {
			e.disputed[metric] = true
			e.counts[metric] = nil
		}
		e.set(metric, value, compare)
	}
}

type usageObject map[string]json.RawMessage

func (e *usageEvidence) object(raw json.RawMessage) usageObject {
	if len(raw) == 0 || bytes.Equal(raw, []byte("null")) {
		return nil
	}
	var object usageObject
	if json.Unmarshal(raw, &object) != nil {
		e.invalid = true
	}
	return object
}

func (e *usageEvidence) number(object usageObject, key string) *int64 {
	raw := object[key]
	if len(raw) == 0 || bytes.Equal(raw, []byte("null")) {
		return nil
	}
	var value int64
	if json.Unmarshal(raw, &value) != nil || value < 0 {
		e.invalid = true
		return nil
	}
	return &value
}

func parseUsageEvidence(raw json.RawMessage) usageEvidence {
	var e usageEvidence
	object := e.object(raw)
	e.anthropicCache = len(object["cache_read_input_tokens"]) > 0 ||
		len(object["cache_creation_input_tokens"]) > 0 || len(object["cache_creation"]) > 0
	for _, field := range []struct {
		key    string
		metric int
	}{
		{"prompt_tokens", usageInput}, {"input_tokens", usageInput},
		{"completion_tokens", usageOutput}, {"output_tokens", usageOutput},
		{"total_tokens", usageTotal}, {"cache_read_input_tokens", usageCacheRead},
		{"cache_creation_input_tokens", usageCacheWrite}, {"reasoning_tokens", usageReasoning},
		{"web_search_calls", usageSearch}, {"web_search_requests", usageSearch},
	} {
		e.set(field.metric, e.number(object, field.key), true)
	}
	for _, key := range []string{"prompt_tokens_details", "input_tokens_details"} {
		e.set(usageCacheRead, e.number(e.object(object[key]), "cached_tokens"), true)
	}
	for _, key := range []string{"completion_tokens_details", "output_tokens_details"} {
		e.set(usageReasoning, e.number(e.object(object[key]), "reasoning_tokens"), true)
	}
	e.set(usageSearch, e.number(e.object(object["server_tool_use"]), "web_search_requests"), true)
	creation := e.object(object["cache_creation"])
	fiveMinutes := e.number(creation, "ephemeral_5m_input_tokens")
	oneHour := e.number(creation, "ephemeral_1h_input_tokens")
	if fiveMinutes != nil && oneHour != nil {
		if sum, ok := addUsageCounts(*fiveMinutes, *oneHour); ok {
			e.derived = e.counts[usageCacheWrite] == nil && !e.disputed[usageCacheWrite]
			e.set(usageCacheWrite, &sum, true)
		} else {
			e.invalid = true
		}
	} else if (fiveMinutes != nil || oneHour != nil) && e.counts[usageCacheWrite] == nil {
		e.invalid = true
	}
	return e
}

func addUsageCounts(left, right int64) (int64, bool) {
	if right > math.MaxInt64-left {
		return 0, false
	}
	return left + right, true
}

func (e *usageEvidence) report(outcome, model string, anthropic, embeddings, uncertain bool) UsageReport {
	input, output, total := e.counts[usageInput], e.counts[usageOutput], e.counts[usageTotal]
	cacheRead, cacheWrite := e.counts[usageCacheRead], e.counts[usageCacheWrite]
	reasoning := e.counts[usageReasoning]
	conflict := false
	for _, disputed := range e.disputed {
		conflict = conflict || disputed
	}
	derived, invalid := e.derived, e.invalid
	anthropic = anthropic || e.anthropicCache
	if anthropic && input != nil {
		// Anthropic reports uncached input separately from cache reads and writes.
		normalized := *input
		for _, cache := range []*int64{cacheRead, cacheWrite} {
			if cache != nil {
				sum, ok := addUsageCounts(normalized, *cache)
				normalized = sum
				invalid = invalid || !ok
				derived = derived || *cache > 0
				if !ok {
					input = nil
					break
				}
			}
		}
		if e.disputed[usageCacheRead] || e.disputed[usageCacheWrite] {
			input = nil
		}
		if input != nil {
			input = &normalized
		}
	}
	if input != nil && !anthropic && cacheRead != nil && *cacheRead > *input {
		cacheRead, conflict = nil, true
	}
	if output != nil && reasoning != nil && *reasoning > *output {
		reasoning, conflict = nil, true
	}
	if input != nil && (output != nil || embeddings) {
		sum, ok := *input, true
		if output != nil {
			sum, ok = addUsageCounts(*input, *output)
		}
		switch {
		case !ok:
			invalid = true
			if total != nil {
				total, conflict = nil, true
			}
		case total != nil && *total != sum:
			total, conflict = nil, true
		case total == nil && !e.disputed[usageTotal]:
			total, derived = &sum, true
		}
	} else if total != nil && ((input != nil && *input > *total) || (output != nil && *output > *total)) {
		total, conflict = nil, true
	}
	quality := "reported"
	switch {
	case conflict:
		quality = "conflict"
	case input == nil && output == nil && total == nil && cacheRead == nil && cacheWrite == nil && reasoning == nil && e.counts[usageSearch] == nil:
		quality = "missing"
	case uncertain || invalid || outcome != "completed" || total == nil:
		quality = "partial"
	case derived:
		quality = "derived"
	}
	return UsageReport{
		InputTokens: input, OutputTokens: output, TotalTokens: total,
		CacheReadTokens: cacheRead, CacheWriteTokens: cacheWrite, ReasoningTokens: reasoning,
		ToolSearchCalls: e.counts[usageSearch], Quality: quality, Outcome: outcome, Model: model,
	}
}

const maxUsageIdentifierBytes = 128

func validUsageIdentifier(value string) bool {
	if len(value) == 0 || len(value) > maxUsageIdentifierBytes || strings.Contains(value, "..") || strings.Contains(value, "//") {
		return false
	}
	for i := range len(value) {
		ch := value[i]
		if ch >= 'a' && ch <= 'z' || ch >= 'A' && ch <= 'Z' || ch >= '0' && ch <= '9' {
			continue
		}
		if i == 0 || !strings.ContainsRune("-_.:/", rune(ch)) {
			return false
		}
	}
	return true
}

type usageToolItem struct {
	ID   string `json:"id"`
	Type string `json:"type"`
	Name string `json:"name"`
}

type usageResponseEvidence struct {
	Type    string          `json:"type"`
	Object  string          `json:"object"`
	Model   string          `json:"model"`
	Status  string          `json:"status"`
	Error   usageError      `json:"error"`
	Usage   json.RawMessage `json:"usage"`
	Output  []usageToolItem `json:"output"`
	Content []usageToolItem `json:"content"`
}

type usageError bool

func (e *usageError) UnmarshalJSON(data []byte) error {
	*e = usageError(!bytes.Equal(data, []byte("null")))
	return nil
}

func (r usageResponseEvidence) outcome() string {
	if r.Type == "error" || r.Type == "response.failed" || r.Error {
		return "failed"
	}
	if r.Type == "response.incomplete" {
		return "interrupted"
	}
	switch r.Status {
	case "failed", "error":
		return "failed"
	case "incomplete", "cancelled", "canceled", "in_progress", "queued", "pending", "processing":
		return "interrupted"
	}
	return "completed"
}

type usageToolCalls struct {
	ids      map[[sha256.Size]byte]struct{}
	overflow bool
}

func (c *usageToolCalls) observe(item usageToolItem) {
	if item.Type != "web_search_call" && (item.Type != "server_tool_use" || item.Name != "web_search") {
		return
	}
	if !validUsageIdentifier(item.ID) {
		c.overflow = true
		return
	}
	id := sha256.Sum256([]byte(item.ID))
	if _, exists := c.ids[id]; exists {
		return
	}
	const maxTrackedCalls = 1024
	if len(c.ids) == maxTrackedCalls {
		c.overflow = true
		return
	}
	if c.ids == nil {
		c.ids = make(map[[sha256.Size]byte]struct{})
	}
	c.ids[id] = struct{}{}
}

func (c *usageToolCalls) observeResponse(response usageResponseEvidence) {
	for _, item := range response.Output {
		c.observe(item)
	}
	if response.Type == "message" {
		for _, item := range response.Content {
			c.observe(item)
		}
	}
}

func (c *usageToolCalls) apply(e *usageEvidence) {
	if e.counts[usageSearch] == nil && !e.disputed[usageSearch] {
		if c.overflow {
			e.invalid = true
		} else if len(c.ids) > 0 {
			count := int64(len(c.ids))
			e.set(usageSearch, &count, false)
			e.derived = true
		}
	}
}

// ExtractUsageReport parses bounded, structured metering evidence from a JSON response.
func ExtractUsageReport(data []byte) UsageReport {
	if len(data) > maxFullJSONUsageBytes {
		return UsageReport{Outcome: "interrupted", Quality: "missing"}
	}
	var response *usageResponseEvidence
	if json.Unmarshal(data, &response) != nil || response == nil {
		return UsageReport{Outcome: "failed", Quality: "missing"}
	}
	evidence := parseUsageEvidence(response.Usage)
	var calls usageToolCalls
	calls.observeResponse(*response)
	calls.apply(&evidence)
	model := ""
	if validUsageIdentifier(response.Model) {
		model = response.Model
	}
	return evidence.report(response.outcome(), model, response.Type == "message", response.Object == "list", false)
}

type streamUsageReport struct {
	evidence       usageEvidence
	calls          usageToolCalls
	model          string
	terminal       string
	protocol       string
	finalSnapshot  bool
	messageStarted bool
	messageDelta   bool
	uncertain      bool
}

func (s *streamUsageReport) observe(name string, payload []byte) {
	if name == "ping" {
		return
	}
	if bytes.Equal(bytes.TrimSpace(payload), []byte("[DONE]")) {
		if (name == "" || name == "message") && (s.protocol == "" || s.protocol == "chat") {
			s.setTerminal("completed")
		}
		return
	}
	var event *struct {
		usageResponseEvidence
		Message  *usageResponseEvidence `json:"message"`
		Response *usageResponseEvidence `json:"response"`
		Choices  []struct {
			FinishReason *string `json:"finish_reason"`
		} `json:"choices"`
		Item         usageToolItem `json:"item"`
		ContentBlock usageToolItem `json:"content_block"`
	}
	if json.Unmarshal(payload, &event) != nil || event == nil {
		s.uncertain = true
		if name == "error" {
			s.setTerminal("failed")
		}
		return
	}
	kind := event.Type
	if name != "" && name != "message" {
		if kind != "" && name != kind {
			s.uncertain = true
			if name == "error" || kind == "error" {
				s.setTerminal("failed")
			}
			return
		}
		kind = name
	}
	if kind == "ping" {
		return
	}
	if event.outcome() == "failed" || kind == "error" {
		s.setTerminal("failed")
	}
	response := event.usageResponseEvidence
	final := false
	switch {
	case strings.HasPrefix(kind, "response."):
		if !s.useProtocol("responses") {
			return
		}
		switch kind {
		case "response.output_item.added", "response.output_item.done":
			if !s.finalSnapshot {
				s.calls.observe(event.Item)
			}
			return
		case "response.completed", "response.failed", "response.incomplete":
			final = true
		case "response.created", "response.in_progress":
			if s.finalSnapshot {
				return
			}
		default:
			return
		}
		if event.Response != nil {
			response = *event.Response
		}
		s.calls.observeResponse(response)
		if final {
			outcome := response.outcome()
			if kind == "response.failed" {
				outcome = "failed"
			} else if kind == "response.incomplete" && outcome != "failed" {
				outcome = "interrupted"
			}
			if !s.finalSnapshot && (outcome == "completed" || hasReportedUsage(response.Usage)) {
				s.evidence = usageEvidence{}
			}
			s.setTerminal(outcome)
		}
	case kind == "message_start" || kind == "message_delta" || kind == "message_stop" || kind == "content_block_start":
		if !s.useProtocol("anthropic") {
			return
		}
		switch kind {
		case "message_start":
			if event.Message == nil || s.messageStarted || s.messageDelta || s.finalSnapshot {
				return
			}
			s.messageStarted = true
			response = *event.Message
			s.calls.observeResponse(response)
		case "message_delta":
			s.messageDelta = s.messageDelta || hasReportedUsage(response.Usage)
			var delta struct {
				Delta struct {
					StopReason string `json:"stop_reason"`
				} `json:"delta"`
			}
			if json.Unmarshal(payload, &delta) != nil {
				s.uncertain = true
			}
			final = delta.Delta.StopReason != ""
		case "content_block_start":
			if !s.finalSnapshot {
				s.calls.observe(event.ContentBlock)
			}
			return
		case "message_stop":
			s.setTerminal(response.outcome())
			if !s.messageDelta && s.terminal == "completed" {
				s.evidence = usageEvidence{}
			}
			s.finalSnapshot = true
			return
		}
	case (kind == "" || kind == "chat.completion.chunk") && (event.Object == "" || event.Object == "chat.completion.chunk"):
		if !s.useProtocol("chat") {
			return
		}
		// Some compatible providers send a cumulative usage snapshot on
		// each token chunk, followed by an empty-choices usage trailer.
		terminalChunk := len(event.Choices) == 0
		for _, choice := range event.Choices {
			if choice.FinishReason != nil && *choice.FinishReason != "" {
				terminalChunk = true
			}
		}
		final = terminalChunk && hasReportedUsage(response.Usage)
		if s.finalSnapshot && !terminalChunk {
			return
		}
		if final && !s.finalSnapshot {
			s.evidence = usageEvidence{}
		}
		if response.outcome() == "interrupted" {
			s.setTerminal("interrupted")
		}
	default:
		return
	}
	if validUsageIdentifier(response.Model) {
		s.model = response.Model
	}
	s.evidence.merge(parseUsageEvidence(response.Usage), s.finalSnapshot)
	s.finalSnapshot = s.finalSnapshot || final
}

func hasReportedUsage(raw json.RawMessage) bool {
	return len(raw) > 0 && raw[0] == '{'
}

func (s *streamUsageReport) useProtocol(protocol string) bool {
	if s.protocol != "" && s.protocol != protocol {
		s.uncertain = true
		return false
	}
	s.protocol = protocol
	return true
}

func (s *streamUsageReport) setTerminal(outcome string) {
	if s.terminal == "" || outcome == "failed" || (s.terminal == "completed" && outcome == "interrupted") {
		s.terminal = outcome
	}
}

func (s *streamUsageReport) finish() UsageReport {
	if s.terminal == "" {
		s.terminal = "interrupted"
	}
	if s.protocol == "chat" && !s.finalSnapshot {
		s.uncertain = true
	}
	s.calls.apply(&s.evidence)
	return s.evidence.report(s.terminal, s.model, s.protocol == "anthropic", false, s.uncertain)
}
