package handler

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/multica-ai/multica/server/internal/service/aigateway"
	"github.com/multica-ai/multica/server/internal/testutil"
)

const speechTestPath = "/api/ai/v1/audio/speech"

func testSpeechConfig(t *testing.T, endpoint string) aigateway.Config {
	t.Helper()
	env := map[string]string{
		"AI_GATEWAY_ENABLED": "true", "AI_GATEWAY_TTS_PROVIDER": "tencent-tts",
		"AI_GATEWAY_TTS_ENDPOINT": endpoint, "AI_GATEWAY_TTS_SECRET_ID": "fixture-id",
		"AI_GATEWAY_TTS_SECRET_KEY": "fixture-secret", "AI_GATEWAY_TTS_VOICES": "1001",
		"AI_GATEWAY_TTS_SPEED": "1.5",
	}
	cfg, err := aigateway.LoadConfig(func(key string) string { return env[key] })
	if err != nil {
		t.Fatal(err)
	}
	return cfg
}

func testSpeechRequest(pat, body string) *http.Request {
	return testutil.WithHeaders(testutil.JSONRequest(http.MethodPost, speechTestPath, body), "Authorization", "Bearer "+pat)
}

func wantSpeechError(t *testing.T, response *testutil.Response, status int, code string) string {
	t.Helper()
	var payload struct {
		Error struct{ Code, Message string }
	}
	response.Want(status).JSON(&payload)
	if payload.Error.Code != code {
		t.Fatalf("error code = %q, want %q", payload.Error.Code, code)
	}
	return payload.Error.Message
}

func TestTTSSpeechRequestValidation(t *testing.T) {
	cfg := aigateway.TTSConfig{Voice: "403010", Voices: []string{"1001"}, Speed: 1.5}
	for _, tc := range []struct{ name, body string }{
		{"empty text", `{"input":" \t　"}`},
		{"too many characters", fmt.Sprintf(`{"input":%q}`, strings.Repeat("好", 151))},
		{"invalid voice", `{"input":"hello","voice":"9999"}`},
		{"invalid format", `{"input":"hello","response_format":"wav"}`},
		{"invalid speed", `{"input":"hello","speed":6.1}`},
		{"oversized body", `{"input":"hello"}` + strings.Repeat(" ", ttsMaxRequestBytes)},
		{"trailing JSON", `{"input":"hello"}{}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			response := testutil.Call(t, func(w http.ResponseWriter, r *http.Request) {
				if _, _, ok := parseSpeechRequest(w, r, cfg); ok {
					t.Fatal("request unexpectedly validated")
				}
			}, testSpeechRequest("", tc.body))
			wantSpeechError(t, response, http.StatusBadRequest, "invalid_request")
		})
	}
	for _, tc := range []struct {
		body, voice string
		speed       float64
	}{
		{`{"input":" 你好🙂 ","model":"ignored"}`, "403010", 1.5},
		{`{"input":" 你好🙂 ","voice":"1001","speed":0,"response_format":"mp3"}`, "1001", 0},
	} {
		req, chars, ok := parseSpeechRequest(httptest.NewRecorder(), testSpeechRequest("", tc.body), cfg)
		if !ok || req.Input != "你好🙂" || chars != 3 || req.Voice != tc.voice || req.Speed != tc.speed || req.ResponseFormat != "mp3" {
			t.Fatalf("unexpected parsed request: %+v, chars=%d, ok=%t", req, chars, ok)
		}
	}
}

func TestAIGatewaySpeech(t *testing.T) {
	for _, tc := range []struct {
		name, upstreamBody, wantMessage string
		status                          int
		chars                           int64
	}{
		{"success", `{"Response":{"Audio":"SUQzAA=="}}`, "", http.StatusOK, 3},
		{"upstream error", `{"Response":{"Error":{"Code":"LimitExceeded","Message":"fixture-secret raw upstream details"}}}`, "tts upstream error: LimitExceeded", http.StatusBadGateway, 0},
		{"timeout", "", "tts upstream error: timeout", http.StatusBadGateway, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			userID, _, _, pat := newAIGatewayTestUserAndPAT(t, "speech")
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != http.MethodPost || r.URL.Path != "/" || !strings.HasPrefix(r.Header.Get("Authorization"), "TC3-HMAC-SHA256 Credential=fixture-id/") {
					t.Error("unexpected upstream method, path, or signature")
				}
				for k, want := range map[string]string{
					"Content-Type": "application/json; charset=utf-8", "X-TC-Action": "TextToVoice",
					"X-TC-Timestamp": "1551113065", "X-TC-Version": "2019-08-23", "X-TC-Region": "ap-shanghai",
				} {
					if got := r.Header.Get(k); got != want {
						t.Errorf("upstream %s = %q, want %q", k, got, want)
					}
				}
				var payload struct {
					Text, SessionId, Codec                 string
					VoiceType, SampleRate, PrimaryLanguage int
					Speed                                  float64
					Volume                                 *int
				}
				err := json.NewDecoder(r.Body).Decode(&payload)
				_, sessionErr := uuid.Parse(payload.SessionId)
				if err != nil || sessionErr != nil || payload.Text != "你好🙂" || payload.Codec != "mp3" || payload.VoiceType != 403010 ||
					payload.SampleRate != 24000 || payload.PrimaryLanguage != 1 || payload.Speed != 1.5 || payload.Volume == nil || *payload.Volume != 0 {
					t.Errorf("unexpected TextToVoice payload: %+v, decode error: %v", payload, err)
				}
				if tc.upstreamBody == "" {
					<-r.Context().Done()
					return
				}
				_, _ = w.Write([]byte(tc.upstreamBody))
			}))
			t.Cleanup(upstream.Close)
			cfg := testSpeechConfig(t, upstream.URL)
			cfg.TTS.TimeoutSeconds = 1
			h, router := withAIGatewayService(t, cfg)
			h.AIGateway.Now = func() time.Time { return time.Unix(1551113065, 0) }
			response := testutil.Call(t, router.ServeHTTP, testSpeechRequest(pat, `{"input":" 你好🙂　"}`)).Want(tc.status)
			if tc.status == http.StatusOK {
				if !bytes.Equal(response.Body.Bytes(), []byte{'I', 'D', '3', 0}) || response.Header().Get("Content-Type") != "audio/mpeg" ||
					response.Header().Get("X-TTS-Voice") != "403010" || response.Header().Get("X-TTS-Chars") != "3" || response.Header().Get("Cache-Control") != "no-store" {
					t.Fatalf("unexpected speech response: %v, %x", response.Header(), response.Body.Bytes())
				}
			} else if got := wantSpeechError(t, response, tc.status, "upstream_error"); got != tc.wantMessage {
				t.Fatalf("error message = %q, want %q", got, tc.wantMessage)
			}
			var count, status int
			var chars int64
			err := testPool.QueryRow(context.Background(), `SELECT count(*), COALESCE(sum(text_chars), 0), COALESCE(max(status_code), 0)
				FROM ai_gateway_usage_log WHERE user_id = $1 AND service_type = 'tts' AND model = 'tencent-tts:403010'`, parseUUID(userID)).Scan(&count, &chars, &status)
			if err != nil || count != 1 || chars != tc.chars || status != tc.status {
				t.Fatalf("unexpected usage ledger: rows=%d, chars=%d, status=%d, err=%v", count, chars, status, err)
			}
		})
	}
}

func TestAIGatewaySpeechAdmission(t *testing.T) {
	userID, _, _, pat := newAIGatewayTestUserAndPAT(t, "speech-admission")
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Error("rejected speech request reached upstream")
		w.WriteHeader(http.StatusInternalServerError)
	}))
	t.Cleanup(upstream.Close)
	cfg := testSpeechConfig(t, upstream.URL)
	dbfx.Insert(t, "ai_gateway_usage_log", testutil.Cols{
		"user_id": parseUUID(userID), "service_type": "tts", "text_chars": cfg.TTS.DailyChars, "status_code": http.StatusOK,
	})
	for _, tc := range []struct {
		name, body string
		cfg        aigateway.Config
		status     int
		code       string
	}{
		{"disabled", `{"input":"x"}`, aigateway.Config{}, http.StatusServiceUnavailable, "ai_gateway_disabled"},
		{"unconfigured", `{"input":"x"}`, aigateway.Config{Enabled: true}, http.StatusServiceUnavailable, "tts_not_configured"},
		{"invalid voice", `{"input":"x","voice":"9999"}`, cfg, http.StatusBadRequest, "invalid_request"},
		{"quota", `{"input":"x"}`, cfg, http.StatusTooManyRequests, "quota_exceeded"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, router := withAIGatewayService(t, tc.cfg)
			wantSpeechError(t, testutil.Call(t, router.ServeHTTP, testSpeechRequest(pat, tc.body)), tc.status, tc.code)
		})
	}
}

func TestAIGatewaySpeechConcurrentAdmission(t *testing.T) {
	for _, tc := range []struct {
		code       string
		active     int
		dailyChars int64
	}{
		{"too_many_requests", 4, 100},
		{"quota_exceeded", 1, 1},
	} {
		t.Run(tc.code, func(t *testing.T) {
			_, _, _, pat := newAIGatewayTestUserAndPAT(t, "speech-concurrent")
			started := make(chan struct{}, tc.active+1)
			finish := make(chan struct{})
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				started <- struct{}{}
				<-finish
				_, _ = w.Write([]byte(`{"Response":{"Audio":"SUQzAA=="}}`))
			}))
			cfg := testSpeechConfig(t, upstream.URL)
			cfg.TTS.DailyChars = tc.dailyChars
			_, router := withAIGatewayService(t, cfg)
			results := make(chan *httptest.ResponseRecorder, tc.active)
			for range tc.active {
				go func() {
					response := httptest.NewRecorder()
					router.ServeHTTP(response, testSpeechRequest(pat, `{"input":"x"}`))
					results <- response
				}()
			}
			defer func() {
				close(finish)
				for range tc.active {
					if response := <-results; response.Code != http.StatusOK {
						t.Errorf("admitted request returned %d: %s", response.Code, response.Body)
					}
				}
				upstream.Close()
			}()
			for range tc.active {
				select {
				case <-started:
				case <-time.After(5 * time.Second):
					t.Fatal("admitted request did not reach the upstream")
				}
			}
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			req := testSpeechRequest(pat, `{"input":"x"}`).WithContext(ctx)
			wantSpeechError(t, testutil.Call(t, router.ServeHTTP, req), http.StatusTooManyRequests, tc.code)
		})
	}
}

func TestDesktopManagedConfigTTS(t *testing.T) {
	userID, _, _, pat := newAIGatewayTestUserAndPAT(t, "speech-managed")
	_, router := withAIGatewayService(t, testSpeechConfig(t, "https://tts.example.test"))
	readConfig := func() desktopManagedConfigResponse {
		t.Helper()
		req := testutil.WithHeaders(httptest.NewRequest(http.MethodGet, "/api/desktop/managed-config", nil), "Authorization", "Bearer "+pat)
		var cfg desktopManagedConfigResponse
		testutil.Call(t, router.ServeHTTP, req).Want(http.StatusOK).JSON(&cfg)
		return cfg
	}
	initial := readConfig()
	if want := (desktopManagedTTSConfig{Enabled: true, Voice: "403010", DailyChars: 5000}); initial.TTS != want {
		t.Fatalf("initial TTS config = %+v, want %+v", initial.TTS, want)
	}
	for _, row := range []testutil.Cols{
		{"service_type": "tts", "text_chars": 120},
		{"service_type": "asr", "text_chars": 600},
		{"service_type": "tts", "text_chars": 900, "created_at": aigateway.DayStart(time.Now()).Add(-time.Second)},
	} {
		row["user_id"] = parseUUID(userID)
		row["status_code"] = http.StatusOK
		dbfx.Insert(t, "ai_gateway_usage_log", row)
	}
	used := readConfig()
	if used.TTS.UsedCharsToday != 120 || used.PolicyRevision != initial.PolicyRevision {
		t.Fatalf("expected 120 used characters and an unchanged policy revision: %+v", used)
	}
	dbfx.InsertNoID(t, "ai_gateway_user_policy", testutil.Cols{"user_id": parseUUID(userID), "enabled": false}, "user_id = $1", parseUUID(userID))
	blocked := readConfig()
	if blocked.TTS.Enabled || blocked.TTS.UsedCharsToday != 120 || blocked.PolicyRevision == used.PolicyRevision {
		t.Fatalf("expected disabled TTS, retained usage, and a new policy revision: %+v", blocked)
	}
	wantSpeechError(t, testutil.Call(t, router.ServeHTTP, testSpeechRequest(pat, `{"input":"x"}`)), http.StatusForbidden, "policy_disabled")
}

func TestAIGatewaySpeechCache(t *testing.T) {
	userID, _, _, pat := newAIGatewayTestUserAndPAT(t, "speech-cache")
	var calls int
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		_, _ = w.Write([]byte(`{"Response":{"Audio":"SUQzAA=="}}`))
	}))
	t.Cleanup(upstream.Close)
	_, router := withAIGatewayService(t, testSpeechConfig(t, upstream.URL))

	first := testutil.Call(t, router.ServeHTTP, testSpeechRequest(pat, `{"input":"我在听。"}`)).Want(http.StatusOK)
	second := testutil.Call(t, router.ServeHTTP, testSpeechRequest(pat, `{"input":" 我在听。 "}`)).Want(http.StatusOK)
	if calls != 1 {
		t.Fatalf("upstream calls = %d, want 1", calls)
	}
	if first.Header().Get("X-TTS-Cache") != "miss" || first.Header().Get("X-TTS-Chars") != "4" ||
		second.Header().Get("X-TTS-Cache") != "hit" || second.Header().Get("X-TTS-Chars") != "0" ||
		!bytes.Equal(second.Body.Bytes(), first.Body.Bytes()) {
		t.Fatalf("unexpected cache headers or body: first=%v second=%v", first.Header(), second.Header())
	}

	// Another voice is a different clip.
	testutil.Call(t, router.ServeHTTP, testSpeechRequest(pat, `{"input":"我在听。","voice":"1001"}`)).Want(http.StatusOK)
	if calls != 2 {
		t.Fatalf("upstream calls after voice change = %d, want 2", calls)
	}

	var rows int
	var chars int64
	err := testPool.QueryRow(context.Background(), `SELECT count(*), COALESCE(sum(text_chars), 0)
		FROM ai_gateway_usage_log WHERE user_id = $1 AND service_type = 'tts'`, parseUUID(userID)).Scan(&rows, &chars)
	if err != nil || rows != 3 || chars != 8 {
		t.Fatalf("unexpected usage ledger: rows=%d, chars=%d, err=%v", rows, chars, err)
	}
}
