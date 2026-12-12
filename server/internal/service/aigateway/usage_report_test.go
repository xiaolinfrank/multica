package aigateway

import (
	"reflect"
	"strings"
	"testing"
)

func count(value int64) *int64 { return &value }

func assertUsageReport(t *testing.T, got, want UsageReport) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		values := func(r UsageReport) []*int64 {
			return []*int64{r.InputTokens, r.OutputTokens, r.TotalTokens, r.CacheReadTokens,
				r.CacheWriteTokens, r.ReasoningTokens, r.ToolSearchCalls}
		}
		for i, value := range values(got) {
			wantValue := values(want)[i]
			if !reflect.DeepEqual(value, wantValue) {
				t.Errorf("counter %d: got %#v, want %#v", i, printableUsageCount(value), printableUsageCount(wantValue))
			}
		}
		t.Fatalf("quality/outcome/model: got %q/%q/%q, want %q/%q/%q", got.Quality, got.Outcome, got.Model, want.Quality, want.Outcome, want.Model)
	}
}

func printableUsageCount(value *int64) any {
	if value == nil {
		return nil
	}
	return *value
}

func TestExtractUsageReport(t *testing.T) {
	for _, tc := range []struct {
		name string
		body string
		want UsageReport
	}{
		{"chat details", `{"model":"provider/example-1","usage":{"prompt_tokens":120,"completion_tokens":45,"total_tokens":165,"prompt_tokens_details":{"cached_tokens":30},"completion_tokens_details":{"reasoning_tokens":12}}}`,
			UsageReport{Model: "provider/example-1", InputTokens: count(120), OutputTokens: count(45), TotalTokens: count(165), CacheReadTokens: count(30), ReasoningTokens: count(12), Outcome: "completed", Quality: "reported"}},
		{"embeddings", `{"object":"list","usage":{"prompt_tokens":42,"total_tokens":42}}`,
			UsageReport{InputTokens: count(42), TotalTokens: count(42), Outcome: "completed", Quality: "reported"}},
		{"image", `{"data":[{"b64_json":"synthetic"}],"usage":{"input_tokens":0,"output_tokens":0}}`,
			UsageReport{InputTokens: count(0), OutputTokens: count(0), TotalTokens: count(0), Outcome: "completed", Quality: "derived"}},
		{"search with explicit count", `{"results":[{"title":"synthetic","usage":{"total_tokens":9}}],"usage":{"web_search_requests":2}}`,
			UsageReport{ToolSearchCalls: count(2), Outcome: "completed", Quality: "partial"}},
		{"anthropic extra cache buckets", `{"type":"message","usage":{"input_tokens":10,"output_tokens":2,"cache_read_input_tokens":3,"cache_creation":{"ephemeral_5m_input_tokens":4,"ephemeral_1h_input_tokens":5},"server_tool_use":{"web_search_requests":0}}}`,
			UsageReport{InputTokens: count(22), OutputTokens: count(2), TotalTokens: count(24), CacheReadTokens: count(3), CacheWriteTokens: count(9), ToolSearchCalls: count(0), Outcome: "completed", Quality: "derived"}},
		{"declared cache zero", `{"type":"message","usage":{"cache_creation_input_tokens":0,"input_tokens":null,"output_tokens":7}}`,
			UsageReport{OutputTokens: count(7), CacheWriteTokens: count(0), Outcome: "completed", Quality: "partial"}},
		{"mixed numeric validity", `{"usage":{"input_tokens":5,"output_tokens":2,"total_tokens":7,"input_tokens_details":{"cached_tokens":"5"},"output_tokens_details":{"reasoning_tokens":0}}}`,
			UsageReport{InputTokens: count(5), OutputTokens: count(2), TotalTokens: count(7), ReasoningTokens: count(0), Outcome: "completed", Quality: "partial"}},
		{"reported total without split", `{"usage":{"total_tokens":5}}`,
			UsageReport{TotalTokens: count(5), Outcome: "completed", Quality: "reported"}},
		{"reported zero conflicts", `{"usage":{"input_tokens":1,"output_tokens":0,"total_tokens":0}}`,
			UsageReport{InputTokens: count(1), OutputTokens: count(0), Outcome: "completed", Quality: "conflict"}},
		{"sum overflow", `{"usage":{"input_tokens":9223372036854775807,"output_tokens":1}}`,
			UsageReport{InputTokens: count(9223372036854775807), OutputTokens: count(1), Outcome: "completed", Quality: "partial"}},
		{"nested completion content", `{"model":"https://example.invalid/model","choices":[{"message":{"usage":{"total_tokens":165},"content":"synthetic text"}}]}`,
			UsageReport{Outcome: "completed", Quality: "missing"}},
		{"failed", `{"error":{"message":"synthetic"},"usage":{"total_tokens":2}}`,
			UsageReport{TotalTokens: count(2), Outcome: "failed", Quality: "partial"}},
		{"incomplete", `{"object":"response","status":"incomplete"}`,
			UsageReport{Outcome: "interrupted", Quality: "missing"}},
		{"truncated", `{"usage":{"total_tokens":2}`, UsageReport{Outcome: "failed", Quality: "missing"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			assertUsageReport(t, ExtractUsageReport([]byte(tc.body)), tc.want)
		})
	}
}

func reportTestEvent(payload string) string { return "data: " + payload + "\n\n" }

func TestSSEUsageReport(t *testing.T) {
	chatUsage := `{"object":"chat.completion.chunk","model":"example-1","usage":{"prompt_tokens":120,"completion_tokens":45,"total_tokens":165,"prompt_tokens_details":{"cached_tokens":30},"completion_tokens_details":{"reasoning_tokens":12}}}`
	messageStart := reportTestEvent(`{"type":"message_start","message":{"usage":{"input_tokens":120,"output_tokens":1,"cache_read_input_tokens":0}}}`)
	messageDelta := reportTestEvent(`{"type":"message_delta","usage":{"output_tokens":7}}`)
	responseStart := reportTestEvent(`{"type":"response.created","response":{"usage":{"input_tokens":120,"output_tokens":0}}}`)
	searchItem := `{"type":"web_search_call","id":"search_1","action":{"query":"synthetic query"}}`
	searchEvent := reportTestEvent(`{"type":"response.output_item.done","item":` + searchItem + `}`)
	for _, tc := range []struct {
		name   string
		stream string
		want   UsageReport
	}{
		{"cumulative chunks followed by final snapshot", reportTestEvent(`{"choices":[{"delta":{"role":"assistant"}}],"usage":{"prompt_tokens":120,"completion_tokens":1}}`) + reportTestEvent(`{"choices":[{"delta":{"content":"x"}}],"usage":{"prompt_tokens":120,"completion_tokens":7}}`) + reportTestEvent(chatUsage) + reportTestEvent("[DONE]"),
			UsageReport{InputTokens: count(120), OutputTokens: count(45), TotalTokens: count(165), CacheReadTokens: count(30), ReasoningTokens: count(12), Model: "example-1", Outcome: "completed", Quality: "reported"}},
		{"no terminal usage after provisional chunks", reportTestEvent(`{"choices":[{"delta":{"content":"x"}}],"usage":{"prompt_tokens":120,"completion_tokens":7}}`) + reportTestEvent("[DONE]"),
			UsageReport{InputTokens: count(120), OutputTokens: count(7), TotalTokens: count(127), Outcome: "completed", Quality: "partial"}},
		{"chat repeat and final flush", reportTestEvent(chatUsage) + reportTestEvent(chatUsage) + "data: [DONE]",
			UsageReport{InputTokens: count(120), OutputTokens: count(45), TotalTokens: count(165), CacheReadTokens: count(30), ReasoningTokens: count(12), Model: "example-1", Outcome: "completed", Quality: "reported"}},
		{"conflicting finals", reportTestEvent(chatUsage) + reportTestEvent(strings.ReplaceAll(chatUsage, `"total_tokens":165`, `"total_tokens":166`)) + reportTestEvent("[DONE]"),
			UsageReport{InputTokens: count(120), OutputTokens: count(45), CacheReadTokens: count(30), ReasoningTokens: count(12), Model: "example-1", Outcome: "completed", Quality: "conflict"}},
		{"partial 120+7", messageStart + messageDelta + messageStart,
			UsageReport{InputTokens: count(120), OutputTokens: count(7), TotalTokens: count(127), CacheReadTokens: count(0), Outcome: "interrupted", Quality: "partial"}},
		{"message stop", messageStart + messageDelta + reportTestEvent(`{"type":"message_stop"}`),
			UsageReport{InputTokens: count(120), OutputTokens: count(7), TotalTokens: count(127), CacheReadTokens: count(0), Outcome: "completed", Quality: "derived"}},
		{"multiline CRLF and search deduplication", searchEvent + searchEvent + "event: ping\ndata: keepalive\n\n" +
			"event: response.completed\r\ndata: {\r\ndata: \"response\": {\"model\":\"example-2\",\"output\":[" + searchItem + "],\r\ndata: \"usage\":{\"input_tokens\":4,\"output_tokens\":2,\"total_tokens\":6}}}\r\n\r\n",
			UsageReport{InputTokens: count(4), OutputTokens: count(2), TotalTokens: count(6), ToolSearchCalls: count(1), Model: "example-2", Outcome: "completed", Quality: "derived"}},
		{"explicit tool count", searchEvent + reportTestEvent(`{"type":"response.completed","response":{"usage":{"input_tokens":2,"output_tokens":1,"total_tokens":3,"web_search_calls":0}}}`),
			UsageReport{InputTokens: count(2), OutputTokens: count(1), TotalTokens: count(3), ToolSearchCalls: count(0), Outcome: "completed", Quality: "reported"}},
		{"terminal without final usage", responseStart + reportTestEvent(`{"type":"response.completed","response":{"status":"completed"}}`),
			UsageReport{Outcome: "completed", Quality: "missing"}},
		{"responses failed", reportTestEvent(`{"type":"response.failed","response":{"status":"failed"}}`) + reportTestEvent("[DONE]"),
			UsageReport{Outcome: "failed", Quality: "missing"}},
		{"responses incomplete", reportTestEvent(`{"type":"response.incomplete","response":{"usage":{"input_tokens":2,"output_tokens":1,"total_tokens":3}}}`),
			UsageReport{InputTokens: count(2), OutputTokens: count(1), TotalTokens: count(3), Outcome: "interrupted", Quality: "partial"}},
		{"truncated terminal", responseStart + `data: {"type":"response.completed"`,
			UsageReport{InputTokens: count(120), OutputTokens: count(0), TotalTokens: count(120), Outcome: "interrupted", Quality: "partial"}},
		{"oversized multiline event", "data: " + strings.Repeat("x", maxSSELineBytes/2) + "\ndata: " + strings.Repeat("x", maxSSELineBytes/2) + "\n" + reportTestEvent(chatUsage) + reportTestEvent("[DONE]"),
			UsageReport{Outcome: "completed", Quality: "missing"}},
		{"oversized line then recover", reportTestEvent(strings.Repeat("x", maxSSELineBytes+1)) + reportTestEvent(chatUsage) + reportTestEvent("[DONE]"),
			UsageReport{InputTokens: count(120), OutputTokens: count(45), TotalTokens: count(165), CacheReadTokens: count(30), ReasoningTokens: count(12), Model: "example-1", Outcome: "completed", Quality: "partial"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var tracker UsageTracker = NewSSEUsageTracker()
			for i := 0; i < len(tc.stream); i += 17 {
				_, _ = tracker.Write([]byte(tc.stream[i:min(i+17, len(tc.stream))]))
			}
			legacy := tracker.Finish()
			if tc.name == "multiline CRLF and search deduplication" && legacy != (Usage{}) {
				t.Fatalf("legacy usage from multiline event = %+v, want zero", legacy)
			}
			assertUsageReport(t, tracker.Report(), tc.want)
			if got := tracker.Finish(); got != legacy {
				t.Fatalf("second Finish: got %+v, want %+v", got, legacy)
			}
			assertUsageReport(t, tracker.Report(), tc.want)
		})
	}
}

func TestJSONUsageReportOversizedTail(t *testing.T) {
	for _, suffix := range []string{
		`","usage":{"prompt_tokens":333,"total_tokens":333}}`,
		`","nested":{"usage":{"prompt_tokens":333,"total_tokens":333}}}`,
	} {
		body := []byte(`{"data":"` + strings.Repeat("a", maxFullJSONUsageBytes) + suffix)
		tracker := NewJSONUsageTracker()
		_, _ = tracker.Write(body[:maxFullJSONUsageBytes])
		_, _ = tracker.Write(body[maxFullJSONUsageBytes:])
		if got := tracker.Finish(); got.TotalTokens != 333 {
			t.Fatalf("legacy total = %d, want 333", got.TotalTokens)
		}
		want := UsageReport{Outcome: "interrupted", Quality: "missing"}
		assertUsageReport(t, tracker.Report(), want)
		assertUsageReport(t, ExtractUsageReport(body), want)
	}
}
