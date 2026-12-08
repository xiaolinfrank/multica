package handler

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/gorilla/websocket"

	"github.com/multica-ai/multica/server/internal/service/aigateway"
	"github.com/multica-ai/multica/server/internal/testutil"
)

const asrTestPath = "/api/ai/v1/asr/stream"

func testASRConfig(t *testing.T, endpoint string) aigateway.Config {
	t.Helper()
	values := map[string]string{
		"AI_GATEWAY_ENABLED":        "true",
		"AI_GATEWAY_ASR_PROVIDER":   "tencent-realtime-v1",
		"AI_GATEWAY_ASR_ENDPOINT":   endpoint,
		"AI_GATEWAY_ASR_APP_ID":     "test-app",
		"AI_GATEWAY_ASR_SECRET_ID":  "test-secret-id",
		"AI_GATEWAY_ASR_SECRET_KEY": "test-secret-key",
		"AI_GATEWAY_ASR_HOTWORDS":   "server|8",
	}
	cfg, err := aigateway.LoadConfig(func(key string) string { return values[key] })
	if err != nil {
		t.Fatal(err)
	}
	return cfg
}

func testASRUpstream(t *testing.T, serve func(*websocket.Conn)) string {
	t.Helper()
	upgrader := websocket.Upgrader{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/asr/v2/test-app" || r.Header.Get("Authorization") != "" {
			t.Errorf("unexpected upstream request path or Authorization header")
		}
		if _, err := uuid.Parse(r.URL.Query().Get("voice_id")); err != nil {
			t.Error("missing provider voice UUID")
		}
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			t.Errorf("upstream upgrade: %v", err)
			return
		}
		defer conn.Close()
		_ = conn.SetReadDeadline(time.Now().Add(10 * time.Second))
		_ = conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
		serve(conn)
	}))
	t.Cleanup(server.Close)
	return "ws" + strings.TrimPrefix(server.URL, "http") + "/asr/v2"
}

func testASRGateway(t *testing.T, cfg aigateway.Config) (string, <-chan struct{}) {
	t.Helper()
	_, router := withAIGatewayService(t, cfg)
	finished := make(chan struct{}, 4)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		router.ServeHTTP(w, r)
		finished <- struct{}{}
	}))
	t.Cleanup(server.Close)
	return "ws" + strings.TrimPrefix(server.URL, "http") + asrTestPath, finished
}

func dialTestASR(t *testing.T, endpoint, pat string) *websocket.Conn {
	t.Helper()
	conn, resp, err := websocket.DefaultDialer.Dial(endpoint, http.Header{"Authorization": {"Bearer " + pat}})
	if err != nil {
		if resp != nil {
			_ = resp.Body.Close()
			t.Fatalf("dial gateway: HTTP %d: %v", resp.StatusCode, err)
		}
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	_ = conn.SetReadDeadline(time.Now().Add(10 * time.Second))
	return conn
}

func writeTestASR(t *testing.T, conn *websocket.Conn, kind int, frame []byte) {
	t.Helper()
	if err := conn.WriteMessage(kind, frame); err != nil {
		t.Fatalf("write frame: %v", err)
	}
}

func writeTestASRUpstream(t *testing.T, conn *websocket.Conn, text string) bool {
	t.Helper()
	if err := conn.WriteMessage(websocket.TextMessage, []byte(text)); err != nil {
		t.Errorf("write provider frame: %v", err)
		return false
	}
	return true
}

var testASRStart = []byte(`{"type":"start","format":"pcm_s16le","sampleRate":16000,"hotwords":[{"word":"client"}]}`)

func wantASREvent(t *testing.T, conn *websocket.Conn, want string) {
	t.Helper()
	var got, expected map[string]any
	if err := conn.ReadJSON(&got); err != nil {
		t.Fatalf("read event: %v", err)
	}
	if err := json.Unmarshal([]byte(want), &expected); err != nil {
		t.Fatal(err)
	}
	for key, value := range expected {
		if got[key] != value {
			t.Fatalf("event = %v, want %s", got, want)
		}
	}
}

func wantASRNormalClose(t *testing.T, conn *websocket.Conn) {
	t.Helper()
	if _, data, err := conn.ReadMessage(); !websocket.IsCloseError(err, websocket.CloseNormalClosure) {
		t.Fatalf("expected normal close, got %q, %v", data, err)
	}
}

func awaitASRFinish(t *testing.T, finished <-chan struct{}) {
	t.Helper()
	select {
	case <-finished:
	case <-time.After(10 * time.Second):
		t.Fatal("handler did not finish")
	}
}

func wantASRUsage(t *testing.T, userID string, audioMS int64, status int) {
	t.Helper()
	var count int
	var engine string
	var gotAudio int64
	var gotStatus int
	err := testPool.QueryRow(context.Background(), `SELECT count(*), min(model), min(audio_ms), min(status_code)
		FROM ai_gateway_usage_log WHERE user_id = $1 AND service_type = 'asr'`, parseUUID(userID)).Scan(&count, &engine, &gotAudio, &gotStatus)
	if err != nil || count != 1 || engine != "16k_zh_en_2.0" || gotAudio != audioMS || gotStatus != status {
		t.Fatalf("usage row count=%d engine=%q audioMs=%d status=%d err=%v, want one row with %d ms and status %d", count, engine, gotAudio, gotStatus, err, audioMS, status)
	}
}

func TestAIGatewayASRStream(t *testing.T) {
	userID, _, _, pat := newAIGatewayTestUserAndPAT(t, "asr-happy")
	first := bytes.Repeat([]byte{1}, 6400)
	tail := bytes.Repeat([]byte{2}, 1280)
	upstream := testASRUpstream(t, func(conn *websocket.Conn) {
		if !writeTestASRUpstream(t, conn, `{"code":0}`) {
			return
		}
		kind, data, err := conn.ReadMessage()
		if err != nil || kind != websocket.BinaryMessage || !bytes.Equal(data, first) {
			t.Errorf("upstream first packet: kind=%d bytes=%d err=%v", kind, len(data), err)
			return
		}
		if !writeTestASRUpstream(t, conn, `{"code":0,"result":{"slice_type":1,"index":0,"voice_text_str":"hel"}}`) ||
			!writeTestASRUpstream(t, conn, `{"code":0,"result":{"slice_type":2,"index":0,"voice_text_str":"hello","start_time":0,"end_time":200}}`) {
			return
		}
		kind, data, err = conn.ReadMessage()
		if err != nil || kind != websocket.BinaryMessage || !bytes.Equal(data, tail) {
			t.Errorf("upstream tail packet: kind=%d bytes=%d err=%v", kind, len(data), err)
			return
		}
		kind, data, err = conn.ReadMessage()
		if err != nil || kind != websocket.TextMessage || string(data) != `{"type":"end"}` {
			t.Errorf("upstream end: kind=%d data=%q err=%v", kind, data, err)
			return
		}
		writeTestASRUpstream(t, conn, `{"code":0,"final":1}`)
	})
	endpoint, finished := testASRGateway(t, testASRConfig(t, upstream))
	conn := dialTestASR(t, endpoint, pat)
	writeTestASR(t, conn, websocket.TextMessage, testASRStart)
	var ready struct {
		Type         string `json:"type"`
		SessionID    string `json:"sessionId"`
		MaxSessionMs int64  `json:"maxSessionMs"`
	}
	if err := conn.ReadJSON(&ready); err != nil || ready.Type != "ready" || ready.MaxSessionMs != 1800000 {
		t.Fatalf("ready = %+v, err=%v", ready, err)
	}
	if _, err := uuid.Parse(ready.SessionID); err != nil {
		t.Fatalf("invalid ready session ID: %v", err)
	}
	for offset := 0; offset < len(first); offset += 1280 {
		writeTestASR(t, conn, websocket.BinaryMessage, first[offset:offset+1280])
	}
	wantASREvent(t, conn, `{"type":"partial","index":0,"text":"hel"}`)
	wantASREvent(t, conn, `{"type":"segment","index":0,"text":"hello","startMs":0,"endMs":200}`)
	writeTestASR(t, conn, websocket.BinaryMessage, tail)
	writeTestASR(t, conn, websocket.TextMessage, []byte(`{"type":"stop"}`))
	wantASREvent(t, conn, `{"type":"end","audioMs":240}`)
	wantASRNormalClose(t, conn)
	awaitASRFinish(t, finished)
	wantASRUsage(t, userID, 240, http.StatusOK)
}

func TestAIGatewayASRStreamAdmission(t *testing.T) {
	userID, _, _, pat := newAIGatewayTestUserAndPAT(t, "asr-admission")
	cfg := testASRConfig(t, "ws://127.0.0.1:1/asr/v2")
	dbfx.Insert(t, "ai_gateway_usage_log", testutil.Cols{
		"user_id": parseUUID(userID), "service_type": "asr", "audio_ms": int64(cfg.ASR.DailySeconds) * 1000, "status_code": http.StatusOK,
	})
	for _, tc := range []struct {
		name   string
		cfg    aigateway.Config
		pat    string
		status int
		code   string
	}{
		// Authentication runs in the shared middleware, which answers with its own body.
		{"missing credentials", cfg, "", http.StatusUnauthorized, ""},
		{"invalid credentials", cfg, "mul_invalid", http.StatusUnauthorized, ""},
		{"gateway disabled", aigateway.Config{}, pat, http.StatusServiceUnavailable, "ai_gateway_disabled"},
		{"ASR unconfigured", aigateway.Config{Enabled: true}, pat, http.StatusServiceUnavailable, "asr_not_configured"},
		{"quota exhausted", cfg, pat, http.StatusTooManyRequests, "quota_exceeded"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, router := withAIGatewayService(t, tc.cfg)
			req := httptest.NewRequest(http.MethodGet, asrTestPath, nil)
			if tc.pat != "" {
				req.Header.Set("Authorization", "Bearer "+tc.pat)
			}
			if tc.code == "" {
				testutil.Call(t, router.ServeHTTP, req).Want(tc.status)
				return
			}
			var response aiGatewayErrorEnvelope
			testutil.Call(t, router.ServeHTTP, req).Want(tc.status).JSON(&response)
			if response.Error.Code != tc.code {
				t.Fatalf("error code = %q, want %q", response.Error.Code, tc.code)
			}
		})
	}
}

func TestAIGatewayASRStreamStartTimeout(t *testing.T) {
	userID, _, _, pat := newAIGatewayTestUserAndPAT(t, "asr-start-timeout")
	endpoint, finished := testASRGateway(t, testASRConfig(t, "ws://127.0.0.1:1/asr/v2"))
	conn := dialTestASR(t, endpoint, pat)
	wantASREvent(t, conn, `{"type":"error","code":"bad_request","retryable":false}`)
	awaitASRFinish(t, finished)
	wantASRUsage(t, userID, 0, http.StatusBadRequest)
}

func TestAIGatewayASRStreamProviderConcurrencyError(t *testing.T) {
	userID, _, _, pat := newAIGatewayTestUserAndPAT(t, "asr-upstream-concurrency")
	upstream := testASRUpstream(t, func(conn *websocket.Conn) {
		writeTestASRUpstream(t, conn, `{"code":4006,"message":"busy for test-app"}`)
	})
	endpoint, finished := testASRGateway(t, testASRConfig(t, upstream))
	conn := dialTestASR(t, endpoint, pat)
	writeTestASR(t, conn, websocket.TextMessage, testASRStart)
	wantASREvent(t, conn, `{"type":"error","code":"upstream_error","retryable":true,"message":"Tencent ASR 4006: busy for [redacted]"}`)
	awaitASRFinish(t, finished)
	wantASRUsage(t, userID, 0, http.StatusBadGateway)
}

func TestAIGatewayASRStreamCancel(t *testing.T) {
	userID, _, _, pat := newAIGatewayTestUserAndPAT(t, "asr-cancel")
	upstreamClosed := make(chan struct{})
	upstream := testASRUpstream(t, func(conn *websocket.Conn) {
		defer close(upstreamClosed)
		if !writeTestASRUpstream(t, conn, `{"code":0}`) {
			return
		}
		kind, data, err := conn.ReadMessage()
		if err != nil || kind != websocket.BinaryMessage || len(data) != 6400 {
			t.Errorf("upstream audio: kind=%d bytes=%d err=%v", kind, len(data), err)
			return
		}
		if !writeTestASRUpstream(t, conn, `{"code":0,"result":{"slice_type":1,"voice_text_str":"test"}}`) {
			return
		}
		if _, data, err := conn.ReadMessage(); err == nil {
			t.Errorf("expected provider connection to close after cancel, got %q", data)
		} else if err, ok := err.(interface{ Timeout() bool }); ok && err.Timeout() {
			t.Error("provider connection stayed open after cancel")
		}
	})
	endpoint, finished := testASRGateway(t, testASRConfig(t, upstream))
	conn := dialTestASR(t, endpoint, pat)
	writeTestASR(t, conn, websocket.TextMessage, testASRStart)
	wantASREvent(t, conn, `{"type":"ready"}`)
	writeTestASR(t, conn, websocket.BinaryMessage, make([]byte, 6400))
	wantASREvent(t, conn, `{"type":"partial"}`)
	writeTestASR(t, conn, websocket.TextMessage, []byte(`{"type":"cancel"}`))
	wantASRNormalClose(t, conn)
	awaitASRFinish(t, upstreamClosed)
	awaitASRFinish(t, finished)
	wantASRUsage(t, userID, 200, http.StatusOK)
}

func TestAIGatewayASRStreamSharesUserQuotaAndSlots(t *testing.T) {
	userID, _, _, pat := newAIGatewayTestUserAndPAT(t, "asr-shared-quota")
	upstream := testASRUpstream(t, func(conn *websocket.Conn) {
		if !writeTestASRUpstream(t, conn, `{"code":0}`) {
			return
		}
		if _, _, err := conn.ReadMessage(); err == nil {
			if writeTestASRUpstream(t, conn, `{"code":0,"result":{"slice_type":1,"voice_text_str":"test"}}`) {
				_, _, _ = conn.ReadMessage()
			}
		}
	})
	cfg := testASRConfig(t, upstream)
	cfg.ASR.DailySeconds = 1
	cfg.ASR.PacketMS = 20
	dbfx.Insert(t, "ai_gateway_usage_log", testutil.Cols{
		"user_id": parseUUID(userID), "service_type": "asr", "audio_ms": 960, "status_code": http.StatusOK,
	})
	endpoint, finished := testASRGateway(t, cfg)
	first, second := dialTestASR(t, endpoint, pat), dialTestASR(t, endpoint, pat)
	for _, conn := range []*websocket.Conn{first, second} {
		writeTestASR(t, conn, websocket.TextMessage, testASRStart)
		wantASREvent(t, conn, `{"type":"ready"}`)
	}
	_, resp, err := websocket.DefaultDialer.Dial(endpoint, http.Header{"Authorization": {"Bearer " + pat}})
	if resp == nil || err == nil {
		t.Fatalf("third connection should receive an HTTP error: %v", err)
	}
	defer resp.Body.Close()
	var rejected aiGatewayErrorEnvelope
	if err := json.NewDecoder(resp.Body).Decode(&rejected); err != nil || resp.StatusCode != http.StatusTooManyRequests || rejected.Error.Code != "too_many_sessions" {
		t.Fatalf("unexpected third-connection response: %d %+v %v", resp.StatusCode, rejected, err)
	}
	writeTestASR(t, first, websocket.BinaryMessage, make([]byte, 640))
	wantASREvent(t, first, `{"type":"partial"}`)
	writeTestASR(t, second, websocket.BinaryMessage, make([]byte, 1280))
	wantASREvent(t, second, `{"type":"error","code":"quota_exceeded","retryable":false}`)
	writeTestASR(t, first, websocket.TextMessage, []byte(`{"type":"cancel"}`))
	wantASRNormalClose(t, first)
	for range 3 {
		awaitASRFinish(t, finished)
	}
	var count int
	var audio int64
	if err := testPool.QueryRow(context.Background(), `SELECT count(*), sum(audio_ms) FROM ai_gateway_usage_log
		WHERE user_id = $1 AND service_type = 'asr' AND model = '16k_zh_en_2.0'`, parseUUID(userID)).Scan(&count, &audio); err != nil || count != 2 || audio != 20 {
		t.Fatalf("expected two usage rows with 20 ms accepted audio, got count=%d audio=%d err=%v", count, audio, err)
	}
}

func TestDesktopManagedConfigASR(t *testing.T) {
	userID, _, _, pat := newAIGatewayTestUserAndPAT(t, "asr-managed")
	cfg := testASRConfig(t, "ws://127.0.0.1:1/asr/v2")
	_, router := withAIGatewayService(t, cfg)
	readConfig := func() desktopManagedConfigResponse {
		t.Helper()
		req := httptest.NewRequest(http.MethodGet, "/api/desktop/managed-config", nil)
		req.Header.Set("Authorization", "Bearer "+pat)
		var result desktopManagedConfigResponse
		testutil.Call(t, router.ServeHTTP, req).Want(http.StatusOK).JSON(&result)
		return result
	}
	initial := readConfig()
	if want := (desktopManagedASRConfig{Enabled: true, MaxSessionSeconds: 1800, DailySeconds: 7200}); initial.ASR != want {
		t.Fatalf("initial ASR config = %+v, want %+v", initial.ASR, want)
	}
	for _, row := range []testutil.Cols{
		{"service_type": "asr", "audio_ms": 2500},
		{"service_type": "search", "audio_ms": 5000},
		{"service_type": "asr", "audio_ms": 9000, "created_at": aigateway.DayStart(time.Now()).Add(-time.Second)},
	} {
		row["user_id"] = parseUUID(userID)
		row["status_code"] = http.StatusOK
		dbfx.Insert(t, "ai_gateway_usage_log", row)
	}
	used := readConfig()
	if used.ASR.UsedSecondsToday != 2 || used.PolicyRevision != initial.PolicyRevision {
		t.Fatalf("expected two seconds of usage and an unchanged policy revision: %+v", used)
	}
	dbfx.InsertNoID(t, "ai_gateway_user_policy", testutil.Cols{"user_id": parseUUID(userID), "enabled": false}, "user_id = $1", parseUUID(userID))
	blocked := readConfig()
	if blocked.ASR.Enabled || blocked.ASR.UsedSecondsToday != 2 || blocked.PolicyRevision == used.PolicyRevision {
		t.Fatalf("expected disabled ASR, retained daily usage and changed policy revision: %+v", blocked)
	}
	rec := doBearerRequest(router, http.MethodGet, asrTestPath, pat, nil)
	if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), `"code":"policy_disabled"`) {
		t.Fatalf("disabled policy response: %d %s", rec.Code, rec.Body)
	}
}
