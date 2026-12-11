package handler

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/service/aigateway"
	"github.com/multica-ai/multica/server/internal/testutil"
)

func TestAIGatewayImageQuotaAndHealth(t *testing.T) {
	userID, _, _, pat := newAIGatewayTestUserAndPAT(t, "image-quota")
	var calls atomic.Int32
	upstreamStarted, allowResponse := make(chan struct{}, 1), make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.URL.Path != "/v1/images/generations" || r.Header.Get("Authorization") != "Bearer test-image-key" ||
			r.Header.Get("Cookie") != "" || r.Header.Get("X-Api-Key") != "" {
			t.Error("unexpected upstream path or credentials")
		}
		var request map[string]any
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil || len(request) != 3 ||
			request["model"] != "image-v1" || request["prompt"] != "sample" || request["size"] != "512x512" {
			t.Errorf("unexpected image request: %+v (%v)", request, err)
		}
		select {
		case upstreamStarted <- struct{}{}:
		default:
		}
		select {
		case <-allowResponse:
		case <-r.Context().Done():
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Set-Cookie", "test=private")
		w.Header().Set("X-Upstream-Secret", "private")
		fmt.Fprint(w, `{"data":[{"b64_json":"dGVzdA=="}]}`)
	}))
	defer upstream.Close()
	h, router := withAIGatewayService(t, aigateway.Config{
		Enabled: true, SearchProvider: aigateway.SearchProviderMagpie, SearchEndpoint: upstream.URL + "/search",
		SearchFallbackProvider: aigateway.SearchProviderGenericHTTP, SearchFallbackEndpoint: upstream.URL + "/fallback", DefaultDailySearches: 10,
		Image: aigateway.ImageConfig{BaseURL: upstream.URL + "/v1", APIKey: "test-image-key", DailyLimit: 1,
			Models: []aigateway.ImageModelDescriptor{{ID: "image-v1", SupportsEdit: true}}, FallbackModel: "image-fallback"},
	})
	const imagePath = "/api/ai/v1/images/generations"
	const imageHealth = "/api/ai/v1/images/health"
	const searchHealth = "/api/ai/search/health"
	for _, path := range []string{imagePath, "/api/ai/v1/images/edits", imageHealth, searchHealth} {
		method := http.MethodGet
		if !strings.HasSuffix(path, "/health") {
			method = http.MethodPost
		}
		assertImageGatewayCode(t, doBearerRequest(router, method, path, "", nil), http.StatusUnauthorized, "")
	}
	assertImageGatewayCode(t, doBearerRequest(router, http.MethodPost, imagePath, pat, map[string]any{"model": "unlisted"}), http.StatusForbidden, "model_not_allowed")

	readConfig := func() desktopManagedConfigResponse {
		t.Helper()
		rec := doBearerRequest(router, http.MethodGet, "/api/desktop/managed-config", pat, nil)
		assertImageGatewayCode(t, rec, http.StatusOK, "")
		var cfg desktopManagedConfigResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &cfg); err != nil {
			t.Fatal(err)
		}
		return cfg
	}
	for _, row := range []testutil.Cols{
		{"service_type": "image", "status_code": 503},
		{"service_type": "image", "status_code": 200, "created_at": aigateway.DayStart(h.AIGateway.CurrentTime()).Add(-time.Second)},
		{"service_type": "search", "status_code": 200, "search_count": 2},
	} {
		row["user_id"] = parseUUID(userID)
		dbfx.Insert(t, "ai_gateway_usage_log", row)
	}
	before := readConfig()
	if !before.ImageGen.Enabled || before.ImageGen.DefaultModel != "image-v1" || before.ImageGen.DailyLimit != 1 || before.ImageGen.UsedToday != 0 ||
		!before.ImageGen.FallbackConfigured || before.ImageGen.FallbackModel != "image-fallback" || before.Endpoints.ImageBasePath != "/api/ai/v1" ||
		!before.WebSearch.Enabled || before.WebSearch.Provider != "managed" || before.WebSearch.Upstream != "magpie" || !before.WebSearch.FallbackConfigured {
		t.Fatalf("unexpected managed config: %+v", before)
	}
	for _, health := range []struct {
		path, extraKey string
		extraValue     any
		limit, used    float64
	}{
		{imageHealth, "defaultModel", "image-v1", 1, 0},
		{searchHealth, "provider", "managed", 10, 2},
	} {
		rec := doBearerRequest(router, http.MethodGet, health.path, pat, nil)
		assertImageGatewayCode(t, rec, http.StatusOK, "")
		var payload map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil || payload["enabled"] != true || payload["fallbackConfigured"] != true ||
			payload["dailyLimit"] != health.limit || payload["usedToday"] != health.used || payload[health.extraKey] != health.extraValue {
			t.Fatalf("unexpected health response for %s: %+v (%v)", health.path, payload, err)
		}
		if health.path == imageHealth && (payload["models"] != float64(1) || payload["status"] != "ok") {
			t.Fatalf("unexpected image health response: %+v", payload)
		}
	}
	if calls.Load() != 0 {
		t.Fatal("health or model validation dispatched an upstream request")
	}
	request := map[string]any{"model": "bayclaw-managed/image-v1", "prompt": "sample", "size": "512x512"}
	firstResponse := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		firstResponse <- doBearerRequest(router, http.MethodPost, imagePath, pat, request, map[string]string{"Cookie": "test=secret", "X-Api-Key": "ignored"})
	}()
	select {
	case <-upstreamStarted:
	case rec := <-firstResponse:
		t.Fatalf("request completed before reaching upstream: %s", rec.Body.String())
	case <-time.After(5 * time.Second):
		close(allowResponse)
		t.Fatal("request did not reach upstream")
	}
	concurrent := make(chan *httptest.ResponseRecorder, 1)
	go func() { concurrent <- doBearerRequest(router, http.MethodPost, imagePath, pat, request) }()
	select {
	case rejected := <-concurrent:
		close(allowResponse)
		assertImageGatewayCode(t, rejected, http.StatusTooManyRequests, "quota_exceeded")
	case <-upstreamStarted:
		close(allowResponse)
		t.Fatal("concurrent request reached upstream after reserving the daily quota")
	case <-time.After(5 * time.Second):
		close(allowResponse)
		t.Fatal("concurrent quota check did not complete")
	}
	rec := <-firstResponse
	assertImageGatewayCode(t, rec, http.StatusOK, "")
	if rec.Header().Get("X-BayClaw-Image-Route") != "primary" || rec.Header().Get("Set-Cookie") != "" || rec.Header().Get("X-Upstream-Secret") != "" ||
		rec.Body.String() != `{"data":[{"b64_json":"dGVzdA=="}]}` {
		t.Fatalf("unexpected proxied response: %v %s", rec.Header(), rec.Body.String())
	}
	assertImageGatewayCode(t, doBearerRequest(router, http.MethodPost, imagePath, pat, request), http.StatusTooManyRequests, "quota_exceeded")
	after := readConfig()
	if calls.Load() != 1 || before.PolicyRevision != after.PolicyRevision || after.ImageGen.UsedToday != 1 || after.Quota.UsedImagesToday != 1 || after.Quota.DailyImageLimit != 1 {
		t.Fatalf("usage affected policy revision or quota was not enforced: before=%+v after=%+v calls=%d", before, after, calls.Load())
	}
	rec = doBearerRequest(router, http.MethodGet, "/api/ai/usage/me", pat, nil)
	var usage aiGatewayMyUsageResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &usage); rec.Code != http.StatusOK || err != nil || usage.Quota.UsedImagesToday != 1 || usage.Quota.DailyImageLimit != 1 {
		t.Fatalf("unexpected usage report: %s (%v)", rec.Body.String(), err)
	}
}

func TestAIGatewayImageEditsFallback(t *testing.T) {
	for _, multipartBody := range []bool{false, true} {
		t.Run(fmt.Sprintf("multipart=%t", multipartBody), func(t *testing.T) {
			userID, _, _, pat := newAIGatewayTestUserAndPAT(t, "image-fallback")
			var primaryCalls, fallbackCalls atomic.Int32
			checkRequest := func(r *http.Request, model, key string) {
				t.Helper()
				if r.URL.Path != "/v1/images/edits" || r.Header.Get("Authorization") != "Bearer "+key {
					t.Error("unexpected edit upstream request")
				}
				if multipartBody {
					reader, err := r.MultipartReader()
					if err != nil {
						t.Error(err)
						return
					}
					var fields, files []string
					for {
						part, err := reader.NextPart()
						if err == io.EOF {
							break
						}
						if err != nil {
							t.Error(err)
							return
						}
						value, err := io.ReadAll(part)
						if err != nil {
							t.Error(err)
							return
						}
						if part.FileName() != "" {
							files = append(files, part.FormName()+":"+part.FileName()+":"+string(value))
						} else {
							fields = append(fields, part.FormName()+":"+string(value))
						}
					}
					if !slices.Equal(files, []string{"image[]:one.png:one", "image[]:two.png:two", "mask:mask.png:mask"}) ||
						!slices.Equal(fields, []string{"model:" + model, "prompt:sample", "size:512x512", "n:2"}) {
						t.Errorf("unexpected multipart edits: %v %v", fields, files)
					}
					return
				}
				var body map[string]json.RawMessage
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil || len(body) != 3 ||
					string(body["model"]) != fmt.Sprintf("%q", model) || string(body["image"]) != `"test-image"` || string(body["prompt"]) != `"sample"` {
					t.Errorf("unexpected JSON edit request: %+v (%v)", body, err)
				}
			}
			primary := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if primaryCalls.Add(1) == 1 {
					checkRequest(r, "image-primary", "primary-key")
				} else {
					checkRequest(r, "image-fallback", "primary-key")
				}
				status := http.StatusTooManyRequests
				if multipartBody {
					status = http.StatusServiceUnavailable
				}
				http.Error(w, "private detail", status)
			}))
			defer primary.Close()
			fallback := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				fallbackCalls.Add(1)
				checkRequest(r, "image-fallback", "fallback-key")
				w.Header().Set("Content-Type", "application/json")
				fmt.Fprint(w, `{"data":[]}`)
			}))
			defer fallback.Close()
			_, router := withAIGatewayService(t, aigateway.Config{Enabled: true, Image: aigateway.ImageConfig{
				BaseURL: primary.URL + "/v1", APIKey: "primary-key", Models: []aigateway.ImageModelDescriptor{{ID: "image-primary"}, {ID: "image-fallback"}},
				FallbackBaseURL: fallback.URL + "/v1", FallbackAPIKey: "fallback-key", FallbackModel: "image-fallback",
			}})
			send := func(model string) *httptest.ResponseRecorder {
				t.Helper()
				const path = "/api/ai/v1/images/edits"
				if !multipartBody {
					body := map[string]any{"image": "test-image", "prompt": "sample"}
					if model != "image-primary" {
						body["model"] = "bayclaw-managed/" + model
					}
					return doBearerRequest(router, http.MethodPost, path, pat, body)
				}
				var body bytes.Buffer
				writer := multipart.NewWriter(&body)
				for _, field := range [][2]string{{"model", "bayclaw-managed/" + model}, {"prompt", "sample"}, {"size", "512x512"}, {"n", "2"}} {
					if err := writer.WriteField(field[0], field[1]); err != nil {
						t.Fatal(err)
					}
				}
				for _, file := range [][3]string{{"image[]", "one.png", "one"}, {"image[]", "two.png", "two"}, {"mask", "mask.png", "mask"}} {
					part, err := writer.CreateFormFile(file[0], file[1])
					if err != nil {
						t.Fatal(err)
					}
					if _, err := io.WriteString(part, file[2]); err != nil {
						t.Fatal(err)
					}
				}
				if err := writer.Close(); err != nil {
					t.Fatal(err)
				}
				req := httptest.NewRequest(http.MethodPost, path, &body)
				req.Header.Set("Content-Type", writer.FormDataContentType())
				req.Header.Set("Authorization", "Bearer "+pat)
				rec := httptest.NewRecorder()
				router.ServeHTTP(rec, req)
				return rec
			}
			assertImageGatewayCode(t, send("unlisted"), http.StatusForbidden, "model_not_allowed")
			rec := send("image-primary")
			assertImageGatewayCode(t, rec, http.StatusOK, "")
			if rec.Header().Get("X-BayClaw-Image-Route") != "fallback" || primaryCalls.Load() != 1 || fallbackCalls.Load() != 1 {
				t.Fatal("expected exactly one fallback request")
			}
			rec = send("image-fallback")
			if multipartBody {
				assertImageGatewayCode(t, rec, http.StatusBadGateway, "image_upstream_error")
			} else {
				assertImageGatewayCode(t, rec, http.StatusTooManyRequests, "image_upstream_rate_limited")
			}
			if rec.Header().Get("X-BayClaw-Image-Route") != "primary" || fallbackCalls.Load() != 1 || strings.Contains(rec.Body.String(), "private detail") {
				t.Fatal("locked model retried or upstream detail escaped")
			}
			var count int
			if err := testPool.QueryRow(context.Background(), `SELECT COUNT(*) FROM ai_gateway_usage_log
				WHERE user_id = $1 AND service_type = 'image' AND model = 'image-fallback' AND status_code = 200 AND latency_ms >= 0`, parseUUID(userID)).Scan(&count); err != nil || count != 1 {
				t.Fatalf("expected one successful fallback usage row, got %d (%v)", count, err)
			}
		})
	}
}

func TestAIGatewayImageFallbackOnlyModelAndAuthFailover(t *testing.T) {
	_, _, _, pat := newAIGatewayTestUserAndPAT(t, "image-auth-failover")
	var primaryCalls, fallbackCalls atomic.Int32
	primary := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		primaryCalls.Add(1)
		http.Error(w, "expired oauth token", http.StatusUnauthorized)
	}))
	defer primary.Close()
	fallback := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fallbackCalls.Add(1)
		if r.Header.Get("Authorization") != "Bearer fb-key" {
			t.Errorf("unexpected fallback key: %q", r.Header.Get("Authorization"))
		}
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body["model"] != "image-fb-only" {
			t.Errorf("unexpected fallback body: %+v (%v)", body, err)
		}
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"data":[{"b64_json":"ZmFsbGJhY2s="}]}`)
	}))
	defer fallback.Close()

	_, router := withAIGatewayService(t, aigateway.Config{
		Enabled: true,
		Image: aigateway.ImageConfig{
			BaseURL:         primary.URL + "/v1",
			APIKey:          "primary-key",
			Models:          []aigateway.ImageModelDescriptor{{ID: "image-primary", Default: true}},
			FallbackBaseURL: fallback.URL + "/v1",
			FallbackAPIKey:  "fb-key",
			FallbackModel:   "image-fb-only",
		},
	})

	// 1. Primary returns 401 -> automatic failover to fallback upstream.
	rec := doBearerRequest(router, http.MethodPost, "/api/ai/v1/images/generations", pat, map[string]any{
		"model":  "bayclaw-managed/image-primary",
		"prompt": "test failover",
	})
	assertImageGatewayCode(t, rec, http.StatusOK, "")
	if rec.Header().Get("X-BayClaw-Image-Route") != "fallback" || primaryCalls.Load() != 1 || fallbackCalls.Load() != 1 {
		t.Fatalf("expected 401 failover: route=%q primary=%d fallback=%d", rec.Header().Get("X-BayClaw-Image-Route"), primaryCalls.Load(), fallbackCalls.Load())
	}

	// 2. Explicit request for fallback-only model routes directly to fallback upstream without 403.
	rec = doBearerRequest(router, http.MethodPost, "/api/ai/v1/images/generations", pat, map[string]any{
		"model":  "bayclaw-managed/image-fb-only",
		"prompt": "direct fallback",
	})
	assertImageGatewayCode(t, rec, http.StatusOK, "")
	if rec.Header().Get("X-BayClaw-Image-Route") != "fallback" || primaryCalls.Load() != 1 || fallbackCalls.Load() != 2 {
		t.Fatalf("expected direct fallback-only route: route=%q primary=%d fallback=%d", rec.Header().Get("X-BayClaw-Image-Route"), primaryCalls.Load(), fallbackCalls.Load())
	}
}

func assertImageGatewayCode(t *testing.T, rec *httptest.ResponseRecorder, status int, code string) {
	t.Helper()
	if rec.Code != status {
		t.Fatalf("got status %d, want %d: %s", rec.Code, status, rec.Body.String())
	}
	if code != "" {
		var payload aiGatewayErrorEnvelope
		if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil || payload.Error.Code != code {
			t.Fatalf("want error %q: %s (%v)", code, rec.Body.String(), err)
		}
	}
}

const (
	tokenHubTestPNG    = "\x89PNG\r\n\x1a\n"
	tokenHubTestBase64 = "iVBORw0KGgo="
	tokenHubTestImage  = "data:image/png;base64," + tokenHubTestBase64
)

func tokenHubTestEdit(t *testing.T, router http.Handler, pat, model, image string) *httptest.ResponseRecorder {
	t.Helper()
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	for _, field := range [][2]string{{"model", model}, {"prompt", "sample"}, {"size", "512x512"}, {"n", "2"}, {"background", "auto"}} {
		if err := writer.WriteField(field[0], field[1]); err != nil {
			t.Fatal(err)
		}
	}
	if image != "" {
		part, err := writer.CreateFormFile("image[]", "reference.png")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := io.WriteString(part, image); err != nil {
			t.Fatal(err)
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "/api/ai/v1/images/edits", &body)
	req.Header.Set("Content-Type", writer.FormDataContentType())
	req.Header.Set("Authorization", "Bearer "+pat)
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	return rec
}

func TestAIGatewayImageTokenHubSI(t *testing.T) {
	_, _, _, pat := newAIGatewayTestUserAndPAT(t, "image-tokenhub-si")
	const model = "tencent-cloud/seedream-image-v5.5"
	var upstreamCalls, primaryCalls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/images/generations" {
			primaryCalls.Add(1)
			if r.Header.Get("X-Test-Upstream") != "magpie" || r.Header.Get("Authorization") != "Bearer primary-fixture-key" {
				t.Error("primary OpenAI request lost configured headers")
			}
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		upstreamCalls.Add(1)
		if r.URL.Path != "/v1/wand/si-image/generation" || r.Method != http.MethodPost ||
			r.Header.Get("Authorization") != "Bearer wand-fixture-key" || r.Header.Get("Accept") != "application/json" ||
			r.Header.Get("Content-Type") != "application/json" || r.Header.Get("X-Test-Upstream") != "" {
			t.Error("unexpected WAND request path or headers")
		}
		var payload struct {
			Model          string   `json:"model"`
			Prompt         string   `json:"prompt"`
			Size           string   `json:"size"`
			Background     string   `json:"background"`
			ResponseFormat string   `json:"response_format"`
			Image          []string `json:"image"`
			N              int      `json:"n"`
		}
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil || payload.Model != "seedream-image-v5.5" || payload.Prompt != "sample" {
			t.Errorf("unexpected WAND payload: %+v (%v)", payload, err)
		}
		if payload.Size == "512x512" && (!slices.Equal(payload.Image, []string{tokenHubTestImage}) || payload.N != 2 || payload.Background != "auto") {
			t.Errorf("unexpected WAND edit payload: %+v", payload)
		}
		format := "b64_json"
		if payload.Size == "custom-format" {
			format = "url"
		}
		if payload.ResponseFormat != format {
			t.Errorf("response format = %q, want %q", payload.ResponseFormat, format)
		}
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"data":[{"b64_json":"`+tokenHubTestBase64+`"}]}`)
	}))
	defer upstream.Close()
	_, router := withAIGatewayService(t, aigateway.Config{Enabled: true, UpstreamHeaders: map[string]string{"X-Test-Upstream": "magpie"}, Image: aigateway.ImageConfig{
		BaseURL: upstream.URL + "/v1", APIKey: "primary-fixture-key",
		Models: []aigateway.ImageModelDescriptor{{ID: "magpie-image"}, {ID: model}}, FallbackModel: model,
		Upstreams: []aigateway.ImageUpstreamRoute{{Model: model, Protocol: aigateway.ImageUpstreamProtocolTokenHubSI, BaseURL: upstream.URL + "/v1", APIKey: "wand-fixture-key"}},
	}})
	managed := doBearerRequest(router, http.MethodGet, "/api/desktop/managed-config", pat, nil)
	assertImageGatewayCode(t, managed, http.StatusOK, "")
	for _, private := range []string{upstream.URL, "wand-fixture-key", "tokenhub-si-image"} {
		if strings.Contains(managed.Body.String(), private) {
			t.Fatal("managed config exposed backend image routes")
		}
	}
	for _, test := range []struct{ model, route, format, size string }{
		{"bayclaw-managed/" + model, "primary", "", ""},
		{model, "primary", "url", "custom-format"},
		{"magpie-image", "fallback", "", ""},
	} {
		payload := map[string]any{"model": test.model, "prompt": "sample", "size": test.size}
		if test.route == "primary" {
			payload["response_format"] = test.format
		}
		rec := doBearerRequest(router, http.MethodPost, "/api/ai/v1/images/generations", pat, payload)
		assertImageGatewayCode(t, rec, http.StatusOK, "")
		if rec.Header().Get("X-BayClaw-Image-Route") != test.route || !strings.Contains(rec.Body.String(), tokenHubTestBase64) {
			t.Fatalf("unexpected route or response: %s %s", rec.Header().Get("X-BayClaw-Image-Route"), rec.Body.String())
		}
	}
	assertImageGatewayCode(t, tokenHubTestEdit(t, router, pat, model, tokenHubTestPNG), http.StatusOK, "")
	assertImageGatewayCode(t, tokenHubTestEdit(t, router, pat, model, "text"), http.StatusBadRequest, "invalid_request")
	assertImageGatewayCode(t, tokenHubTestEdit(t, router, pat, model, ""), http.StatusBadRequest, "invalid_request")
	if upstreamCalls.Load() != 4 || primaryCalls.Load() != 1 {
		t.Fatalf("unexpected upstream call counts: WAND=%d primary=%d", upstreamCalls.Load(), primaryCalls.Load())
	}
}

func TestAIGatewayImageTokenHubHunyuan(t *testing.T) {
	_, _, _, pat := newAIGatewayTestUserAndPAT(t, "image-tokenhub-hunyuan")
	const model = "tencent-cloud/hy-image-v3.5-preview"
	var downloads atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cos/sample.png":
			downloads.Add(1)
			if r.Method != http.MethodGet || r.Header.Get("Authorization") != "" {
				t.Error("image download used unexpected method or credentials")
			}
			w.Header().Set("Content-Type", "application/octet-stream")
			fmt.Fprint(w, tokenHubTestPNG)
		case "/v1/wand/hunyuan-image/v35-generation":
			if r.Method != http.MethodPost || r.Header.Get("Authorization") != "Bearer wand-fixture-key" || r.Header.Get("X-Test-Upstream") != "" {
				t.Error("unexpected Hunyuan request headers")
			}
			var payload struct {
				Model    string `json:"model"`
				Size     string `json:"size"`
				Messages []struct {
					Role    string `json:"role"`
					Content []struct {
						Type  string `json:"type"`
						Text  string `json:"text"`
						Image struct {
							URL string `json:"url"`
						} `json:"image_url"`
					} `json:"content"`
				} `json:"messages"`
			}
			if err := json.NewDecoder(r.Body).Decode(&payload); err != nil || payload.Model != "hy-image-v3.5-preview" || len(payload.Messages) != 1 || payload.Messages[0].Role != "user" {
				t.Errorf("unexpected Hunyuan payload: %+v (%v)", payload, err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			content := payload.Messages[0].Content
			wantCount := 1
			if payload.Size != "" {
				wantCount = 2
			}
			if len(content) != wantCount || content[len(content)-1].Type != "text" || content[len(content)-1].Text != "sample" ||
				(wantCount == 2 && (content[0].Type != "image_url" || content[0].Image.URL != tokenHubTestImage)) {
				t.Errorf("unexpected Hunyuan content: %+v", content)
			}
			imageURL := "http://" + r.Host + "/cos/sample.png"
			switch payload.Size {
			case "512x512":
				fmt.Fprintf(w, `{"created":123,"choices":[{"message":{"image":{"url":%q}}}]}`, imageURL)
			case "768x768":
				fmt.Fprintf(w, `{"created":123,"data":[{"url":%q}]}`, imageURL)
			default:
				fmt.Fprintf(w, `{"created":123,"choices":[{"delta":{"image":{"url":%q}}}]}`, imageURL)
			}
		default:
			t.Errorf("unexpected upstream path: %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer upstream.Close()
	_, router := withAIGatewayService(t, aigateway.Config{Enabled: true, UpstreamHeaders: map[string]string{"X-Test-Upstream": "magpie"}, Image: aigateway.ImageConfig{
		Models:    []aigateway.ImageModelDescriptor{{ID: model}},
		Upstreams: []aigateway.ImageUpstreamRoute{{Model: model, Protocol: aigateway.ImageUpstreamProtocolTokenHubHunyuan, BaseURL: upstream.URL + "/v1", APIKey: "wand-fixture-key"}},
	}})
	assertResponse := func(rec *httptest.ResponseRecorder) {
		t.Helper()
		assertImageGatewayCode(t, rec, http.StatusOK, "")
		if rec.Header().Get("Content-Type") != "application/json" || rec.Body.String() != `{"created":123,"data":[{"b64_json":"`+tokenHubTestBase64+`","output_format":"png"}]}` {
			t.Fatalf("unexpected normalized image response: %s", rec.Body.String())
		}
	}
	const path = "/api/ai/v1/images/generations"
	assertResponse(doBearerRequest(router, http.MethodPost, path, pat, map[string]any{"model": model, "prompt": "sample"}))
	assertResponse(tokenHubTestEdit(t, router, pat, model, tokenHubTestPNG))
	for _, image := range []any{tokenHubTestImage, []string{tokenHubTestImage}} {
		assertResponse(doBearerRequest(router, http.MethodPost, path, pat, map[string]any{"model": model, "prompt": "sample", "size": "768x768", "image": image}))
	}
	if downloads.Load() != 4 {
		t.Fatalf("expected four image downloads, got %d", downloads.Load())
	}
}

func TestAIGatewayImageTokenHubDownloadSafety(t *testing.T) {
	var downloads atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/redirect" {
			http.Redirect(w, r, "/image", http.StatusFound)
			return
		}
		downloads.Add(1)
		fmt.Fprint(w, tokenHubTestPNG)
	}))
	defer upstream.Close()
	svc := aigateway.NewService(aigateway.Config{})
	for _, test := range []struct{ name, base, image string }{
		{"link-local HTTP", aigateway.DefaultTokenHubBaseURL, "http://169.254.169.254/image"},
		{"link-local HTTPS", aigateway.DefaultTokenHubBaseURL, "https://169.254.169.254/image"},
		{"loopback HTTP", aigateway.DefaultTokenHubBaseURL, upstream.URL + "/image"},
		{"loopback HTTPS", aigateway.DefaultTokenHubBaseURL, "https://localhost/image"},
		{"scheme mismatch", upstream.URL, "https://" + strings.TrimPrefix(upstream.URL, "http://") + "/image"},
		{"userinfo", upstream.URL, "http://user@" + strings.TrimPrefix(upstream.URL, "http://") + "/image"},
		{"same-host redirect", upstream.URL, upstream.URL + "/redirect"},
	} {
		t.Run(test.name, func(t *testing.T) {
			body := fmt.Appendf(nil, `{"data":[{"url":%q}]}`, test.image)
			result := normalizeTokenHubHunyuanImages(t.Context(), svc, test.base, body)
			if result.status != http.StatusBadGateway || result.failure.Code != "image_upstream_error" || !result.retryable {
				t.Fatalf("expected a retryable image response failure, got %+v", result)
			}
		})
	}
	if downloads.Load() != 0 {
		t.Fatal("an unsafe image URL was fetched")
	}
	base, err := url.Parse(upstream.URL)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := fetchTokenHubImage(t.Context(), base, upstream.URL+"/image", int64(len(tokenHubTestPNG)-1)); err == nil {
		t.Fatal("download exceeded its remaining byte budget")
	}
	result := normalizeTokenHubHunyuanImages(t.Context(), svc, upstream.URL,
		fmt.Appendf(nil, `{"data":[%s{"url":"https://localhost/image"}]}`, strings.Repeat(fmt.Sprintf(`{"url":%q},`, upstream.URL+"/image"), 4)))
	if result.status != http.StatusOK || downloads.Load() != 5 {
		t.Fatalf("expected at most four normalized images, got status %d and %d total downloads", result.status, downloads.Load())
	}
}
