package aigateway

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestTencentASRURL(t *testing.T) {
	cfg := ASRConfig{
		Endpoint: "ws://localhost:8123/fake/asr/", AppID: "123", Engine: "16k_zh_en",
		SecretID: "test+id==", SecretKey: "fake-key",
		CustomizationID: "custom+/=", ReplaceTextID: "替换 +&=",
	}
	const voiceID = "11111111-1111-4111-8111-111111111111"
	got, err := cfg.tencentASRURL(voiceID, []ASRHotword{{Word: "语音", Weight: 10}}, 1700000000, 21)
	if err != nil {
		t.Fatal(err)
	}
	// The digest is from the sorted query with raw values and this endpoint's host, port and path.
	want := "ws://localhost:8123/fake/asr/123?convert_num_mode=1&customization_id=custom%2B%2F%3D" +
		"&engine_model_type=16k_zh_en&expired=1700086400&filter_dirty=0&filter_modal=0&filter_punc=0" +
		"&hotword_list=%E8%AF%AD%E9%9F%B3%7C10&needvad=1&nonce=21&replace_text_id=%E6%9B%BF%E6%8D%A2+%2B%26%3D" +
		"&secretid=test%2Bid%3D%3D&signature=Iwsdqstfp9OF1r%2BvLMac%2F85oE3w%3D" +
		"&timestamp=1700000000&voice_format=1&voice_id=" + voiceID + "&word_info=0"
	if got != want {
		t.Fatalf("signed URL\n got %s\nwant %s", got, want)
	}
}

func TestTencentASRURLOmitsEmptyOptionalParameters(t *testing.T) {
	cfg := ASRConfig{AppID: "123", SecretID: "fake-id", SecretKey: "fake-key", Engine: "16k_zh-TW", Hotwords: "invalid|12"}
	raw, err := cfg.tencentASRURL("voice", nil, 1700000000, 42)
	if err != nil {
		t.Fatal(err)
	}
	endpoint, err := url.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	query := endpoint.Query()
	if endpoint.Scheme != "wss" || endpoint.Host != "asr.cloud.tencent.com" || endpoint.Path != "/asr/v2/123" {
		t.Fatalf("unexpected endpoint: %s", endpoint.Redacted())
	}
	if query.Get("engine_model_type") != "16k_zh-TW" {
		t.Fatal("configured engine was changed")
	}
	for _, key := range []string{"hotword_list", "customization_id", "replace_text_id"} {
		if query.Has(key) {
			t.Fatalf("unexpected optional query parameter %s", key)
		}
	}
}

func TestTencentASRDialAndRead(t *testing.T) {
	upgrader := websocket.Upgrader{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/asr/123" || r.URL.Query().Get("signature") == "" {
			http.Error(w, "unexpected request", http.StatusBadRequest)
			return
		}
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		for _, frame := range []struct {
			kind int
			data string
		}{
			{websocket.TextMessage, `{"code":4006,"message":"too many connections"}`},
			{websocket.TextMessage, `{"code":0,"message":"success","result":{"slice_type":2,"index":0,"start_time":0,"end_time":23,"voice_text_str":"语音"},"final":1}`},
			{websocket.BinaryMessage, `{"code":0}`},
			{websocket.TextMessage, `{"code":0} {}`},
			{websocket.TextMessage, `{"message":"missing code"}`},
			{websocket.TextMessage, `{"code":null}`},
		} {
			if conn.WriteMessage(frame.kind, []byte(frame.data)) != nil {
				return
			}
		}
	}))
	defer server.Close()
	cfg := ASRConfig{
		Provider: ASRProviderTencentRealtime, Endpoint: "ws" + strings.TrimPrefix(server.URL, "http") + "/asr",
		AppID: "123", SecretID: "fake-id", SecretKey: "fake-key",
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	conn, err := cfg.Dial(ctx, "voice", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	deadline, _ := ctx.Deadline()
	if err := conn.SetReadDeadline(deadline); err != nil {
		t.Fatal(err)
	}
	ack, err := ReadTencentASRMessage(conn)
	if err != nil || ack.Code != 4006 || ack.Message != "too many connections" {
		t.Fatalf("unexpected application handshake: %+v, %v", ack, err)
	}
	result, err := ReadTencentASRMessage(conn)
	if err != nil || result.Final != 1 || result.Result == nil || result.Result.Text != "语音" || result.Result.EndMs != 23 {
		t.Fatalf("unexpected final result: %+v, %v", result, err)
	}
	for range 4 {
		if _, err := ReadTencentASRMessage(conn); err == nil || err.Error() != "invalid realtime ASR upstream message" {
			t.Fatalf("expected an invalid message error, got %v", err)
		}
	}
}

func TestTencentASRDialSanitizesErrors(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, r.URL.String(), http.StatusBadRequest)
	}))
	defer server.Close()
	cfg := ASRConfig{
		Provider: ASRProviderTencentRealtime, Endpoint: "ws" + strings.TrimPrefix(server.URL, "http"),
		AppID: "123", SecretID: "fake-id", SecretKey: "fake-key",
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	conn, err := cfg.Dial(ctx, "voice", nil)
	if conn != nil || err != errTencentASRDial {
		t.Fatalf("expected a sanitized dial error, got %v", err)
	}
}

func TestTencentASRDialCancelsPendingUpgrade(t *testing.T) {
	requested := make(chan struct{})
	release := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(requested)
		select {
		case <-r.Context().Done():
		case <-release:
		}
	}))
	defer server.Close()
	defer close(release)
	cfg := ASRConfig{
		Provider: ASRProviderTencentRealtime, Endpoint: "ws" + strings.TrimPrefix(server.URL, "http"),
		AppID: "123", SecretID: "fake-id", SecretKey: "fake-key",
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() {
		conn, err := cfg.Dial(ctx, "voice", nil)
		if conn != nil {
			_ = conn.Close()
		}
		done <- err
	}()
	select {
	case <-requested:
	case <-time.After(3 * time.Second):
		t.Fatal("upstream did not receive the upgrade request")
	}
	cancel()
	select {
	case err := <-done:
		if err != errTencentASRDial {
			t.Fatalf("expected a sanitized dial error after cancellation, got %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("cancellation did not interrupt the pending upgrade")
	}
}

func TestTencentASREvent(t *testing.T) {
	cases := []struct {
		name string
		msg  TencentASRMessage
		want string
	}{
		{"handshake", TencentASRMessage{Message: "success"}, `null`},
		{"initial partial", TencentASRMessage{Result: &TencentASRSlice{SliceType: 0, Text: "initial"}}, `{"type":"partial","text":"initial","index":0}`},
		{"updated partial", TencentASRMessage{Result: &TencentASRSlice{SliceType: 1, Index: 3, Text: "updated"}}, `{"type":"partial","text":"updated","index":3}`},
		{"empty partial", TencentASRMessage{Result: &TencentASRSlice{SliceType: 1}}, `null`},
		{"segment on final", TencentASRMessage{Final: 1, Result: &TencentASRSlice{SliceType: 2, Text: "complete", EndMs: 23}}, `{"type":"segment","text":"complete","index":0,"startMs":0,"endMs":23}`},
		{"empty segment", TencentASRMessage{Result: &TencentASRSlice{SliceType: 2}}, `{"type":"segment","text":"","index":0,"startMs":0,"endMs":0}`},
		{"unknown slice", TencentASRMessage{Result: &TencentASRSlice{SliceType: 3, Text: "unknown"}}, `null`},
		{"final only", TencentASRMessage{Final: 1}, `null`},
		{"rate limit", TencentASRMessage{Code: 4006, Message: "too many connections"}, `{"type":"error","code":"upstream_error","message":"Tencent ASR 4006: too many connections","retryable":true}`},
		{"idle timeout", TencentASRMessage{Code: 4008, Message: "no audio"}, `{"type":"error","code":"idle_timeout","message":"Tencent ASR 4008: no audio","retryable":true}`},
		{"provider error wins over result", TencentASRMessage{Code: 4002, Message: "auth failed", Result: &TencentASRSlice{SliceType: 2}}, `{"type":"error","code":"upstream_error","message":"Tencent ASR 4002: auth failed","retryable":false}`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			data, err := json.Marshal(tc.msg.Event())
			if err != nil || string(data) != tc.want {
				t.Fatalf("event = %s, want %s (err=%v)", data, tc.want, err)
			}
		})
	}
}

func TestASRControlEventJSON(t *testing.T) {
	cases := []struct {
		event ASREvent
		want  string
	}{
		{ASREvent{Type: "ready", SessionID: "session", MaxSessionMs: 1000}, `{"type":"ready","sessionId":"session","maxSessionMs":1000}`},
		{ASREvent{Type: "end", AudioMs: 0}, `{"type":"end","audioMs":0}`},
	}
	for _, tc := range cases {
		data, err := json.Marshal(tc.event)
		if err != nil || string(data) != tc.want {
			t.Fatalf("event = %s, want %s (err=%v)", data, tc.want, err)
		}
	}
}
