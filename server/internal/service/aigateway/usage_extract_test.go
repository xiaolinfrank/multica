package aigateway

import (
	"bytes"
	"strings"
	"testing"
)

func TestSSEUsageTracker_OpenAIChatCompletions(t *testing.T) {
	stream := strings.Join([]string{
		`data: {"id":"chatcmpl-1","choices":[{"delta":{"content":"Hello"}}]}`,
		``,
		`data: {"id":"chatcmpl-1","choices":[],"usage":{"prompt_tokens":120,"completion_tokens":45,"total_tokens":165}}`,
		``,
		`data: [DONE]`,
		``,
	}, "\n")

	tracker := NewSSEUsageTracker()
	// Feed in tiny arbitrary chunks to verify cross-chunk line reassembly.
	for i := 0; i < len(stream); i += 7 {
		end := min(i+7, len(stream))
		if _, err := tracker.Write([]byte(stream[i:end])); err != nil {
			t.Fatalf("unexpected write error: %v", err)
		}
	}

	got := tracker.Finish()
	want := Usage{PromptTokens: 120, CompletionTokens: 45, TotalTokens: 165}
	if got != want {
		t.Fatalf("got %+v, want %+v", got, want)
	}
}

func TestSSEUsageTracker_OpenAIResponses(t *testing.T) {
	stream := strings.Join([]string{
		`event: response.output_text.delta`,
		`data: {"type":"response.output_text.delta","delta":"hello"}`,
		``,
		`event: response.completed`,
		`data: {"type":"response.completed","response":{"id":"resp_1","usage":{"input_tokens":80,"output_tokens":30,"total_tokens":110}}}`,
		``,
	}, "\n")

	tracker := NewSSEUsageTracker()
	_, _ = tracker.Write([]byte(stream))
	got := tracker.Finish()
	want := Usage{PromptTokens: 80, CompletionTokens: 30, TotalTokens: 110}
	if got != want {
		t.Fatalf("got %+v, want %+v", got, want)
	}
}

func TestSSEUsageTracker_AnthropicMessages(t *testing.T) {
	stream := strings.Join([]string{
		`event: message_start`,
		`data: {"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":210,"output_tokens":1}}}`,
		``,
		`event: content_block_delta`,
		`data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}`,
		``,
		`event: message_delta`,
		`data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":64}}`,
		``,
		`event: message_stop`,
		`data: {"type":"message_stop"}`,
		``,
	}, "\n")

	tracker := NewSSEUsageTracker()
	_, _ = tracker.Write([]byte(stream))
	got := tracker.Finish()
	want := Usage{PromptTokens: 210, CompletionTokens: 64, TotalTokens: 274}
	if got != want {
		t.Fatalf("got %+v, want %+v", got, want)
	}
}

func TestSSEUsageTracker_MalformedAndOversizedLinesDegradeSilently(t *testing.T) {
	tracker := NewSSEUsageTracker()
	oversized := append([]byte("data: "), bytes.Repeat([]byte("x"), maxSSELineBytes+1024)...)
	oversized = append(oversized, '\n')
	_, _ = tracker.Write(oversized)
	_, _ = tracker.Write([]byte("data: {not-valid-json\"usage\"}\n"))
	_, _ = tracker.Write([]byte(`data: {"usage":{"prompt_tokens":10,"completion_tokens":5}}` + "\n"))

	got := tracker.Finish()
	want := Usage{PromptTokens: 10, CompletionTokens: 5, TotalTokens: 15}
	if got != want {
		t.Fatalf("got %+v, want %+v", got, want)
	}
}

func TestJSONUsageTracker_StandardAndOversizedEmbeddings(t *testing.T) {
	// Standard embeddings JSON.
	tracker := NewJSONUsageTracker()
	_, _ = tracker.Write([]byte(`{"object":"list","data":[{"embedding":[0.1,0.2]}],"usage":{"prompt_tokens":42,"total_tokens":42}}`))
	if got := tracker.Finish(); got != (Usage{PromptTokens: 42, CompletionTokens: 0, TotalTokens: 42}) {
		t.Fatalf("embeddings usage = %+v", got)
	}

	// Oversized JSON (> maxFullJSONUsageBytes) with usage at the tail.
	bigTracker := NewJSONUsageTracker()
	_, _ = bigTracker.Write([]byte(`{"object":"list","data":"`))
	chunk := bytes.Repeat([]byte("a"), 128*1024)
	for i := 0; i < 20; i++ {
		_, _ = bigTracker.Write(chunk)
	}
	_, _ = bigTracker.Write([]byte(`","usage":{"prompt_tokens":333,"total_tokens":333}}`))
	if got := bigTracker.Finish(); got != (Usage{PromptTokens: 333, CompletionTokens: 0, TotalTokens: 333}) {
		t.Fatalf("oversized embeddings usage = %+v", got)
	}

	// Malformed JSON degrades silently to zero.
	badTracker := NewJSONUsageTracker()
	_, _ = badTracker.Write([]byte(`not-json-at-all`))
	if got := badTracker.Finish(); got != (Usage{}) {
		t.Fatalf("malformed JSON usage = %+v, want zero", got)
	}
}
