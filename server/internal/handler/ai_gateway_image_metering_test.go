package handler

import (
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/multica-ai/multica/server/internal/service/aigateway"
)

const (
	meteredImageGenerate = "/api/ai/v1/images/generations"
	meteredImageEdit     = "/api/ai/v1/images/edits"
)

func imageMeterTestRouter(t *testing.T, image aigateway.ImageConfig) (*Handler, http.Handler, string) {
	t.Helper()
	_, _, _, pat := newAIGatewayTestUserAndPAT(t, "metered-image")
	h, router := withAIGatewayService(t, aigateway.Config{Enabled: true, Image: image,
		Metering: aigateway.MeteringConfig{Mode: "enabled", Secret: "synthetic-test-key-for-image-metering"}})
	return h, router, pat
}

type imageMeterTestOutcome struct {
	status, delivery, action, model, quality string
	route, requested, calls, returned        int
}

func assertImageMeterOutcome(t *testing.T, h *Handler, headers http.Header, want imageMeterTestOutcome) string {
	t.Helper()
	id := headers.Get(gatewayOperationHeader)
	if id == "" {
		t.Fatal("missing image operation ID")
	}
	var got imageMeterTestOutcome
	var legacy bool
	err := h.DB.QueryRow(t.Context(), `SELECT o.status,o.delivery,o.action,o.model,m.quality,coalesce(o.selected_route,0),
coalesce(m.requested_images,-1),coalesce(m.image_calls,-1),coalesce(m.returned_images,-1),
EXISTS(SELECT 1 FROM ai_gateway_usage_log l WHERE l.id=o.legacy_log_id AND l.user_id=o.user_id AND l.service_type='image')
FROM ai_gateway_operation o JOIN ai_gateway_measurement m ON m.subject_id=o.id
WHERE o.id=$1 AND m.revision=1 AND m.generated_images IS NULL`, id).
		Scan(&got.status, &got.delivery, &got.action, &got.model, &got.quality, &got.route, &got.requested, &got.calls, &got.returned, &legacy)
	if err != nil || got != want || !legacy {
		t.Fatalf("operation = %+v, legacy=%t, err=%v, want %+v", got, legacy, err, want)
	}
	return id
}

func TestAIGatewayImageMeterGeminiFanout(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprintf(w, `{"candidates":[{"content":{"parts":[{"inlineData":{"mimeType":"image/png","data":%q}}]}}],"usageMetadata":{"promptTokenCount":3,"candidatesTokenCount":4,"totalTokenCount":7}}`, tokenHubTestBase64)
	}))
	defer upstream.Close()
	h, router, pat := imageMeterTestRouter(t, aigateway.ImageConfig{
		Models: []aigateway.ImageModelDescriptor{{ID: "image-v1"}},
		Upstreams: []aigateway.ImageUpstreamRoute{{Model: "image-v1", Protocol: aigateway.ImageUpstreamProtocolGemini,
			UpstreamModel: "gemini-image", BaseURL: upstream.URL}},
	})
	response := doBearerRequest(router, http.MethodPost, meteredImageGenerate, pat, map[string]any{
		"prompt": "synthetic picture", "size": "1792x1024", "n": 2, "output_format": "https://example.test/private.png",
	})
	assertImageGatewayCode(t, response, http.StatusOK, "")
	id := assertImageMeterOutcome(t, h, response.Header(), imageMeterTestOutcome{
		"completed", "complete", "image_generate", "image-v1", "derived", 1, 2, 1, 2,
	})
	var matched, total int
	err := h.DB.QueryRow(t.Context(), `SELECT count(*) FILTER (WHERE a.route_no=1 AND a.part_no IN (1,2)
AND a.provider='gemini' AND a.protocol='gemini-generate-content' AND a.routed_model='gemini-image'
AND a.status='completed' AND a.status_code=200 AND a.spec='{"count":1,"aspect_ratio":"16:9","resolution":"2K"}'
AND m.generated_images=1 AND m.input_tokens=3 AND m.output_tokens=4 AND m.total_tokens=7
AND m.image_calls IS NULL AND m.returned_images IS NULL AND m.quality='reported'), count(*)
FROM ai_gateway_attempt a JOIN ai_gateway_measurement m ON m.subject_id=a.id WHERE a.operation_id=$1`, id).Scan(&matched, &total)
	if err != nil || matched != 2 || total != 2 {
		t.Fatalf("Gemini attempt measurements = %d of %d (%v)", matched, total, err)
	}
	var safeSpec bool
	if err := h.DB.QueryRow(t.Context(), `SELECT requested_spec='{"size":"1792x1024","count":2}' FROM ai_gateway_operation WHERE id=$1`, id).Scan(&safeSpec); err != nil || !safeSpec {
		t.Fatalf("requested image spec did not match the validated fields (%v)", err)
	}
}

func TestAIGatewayImageMeterGeminiCancelsSiblingBeforeFailover(t *testing.T) {
	started := make(chan struct{})
	release := make(chan struct{})
	var geminiCalls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/fallback/images/generations" {
			w.Header().Set("Content-Type", "image/png")
			io.WriteString(w, tokenHubTestPNG)
			return
		}
		if _, err := io.Copy(io.Discard, r.Body); err != nil {
			t.Errorf("reading Gemini request: %v", err)
		}
		if geminiCalls.Add(1) == 1 {
			close(started)
			select {
			case <-r.Context().Done():
			case <-release:
			}
			return
		}
		<-started
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer upstream.Close()
	defer close(release)
	h, router, pat := imageMeterTestRouter(t, aigateway.ImageConfig{
		FallbackBaseURL: upstream.URL + "/fallback", FallbackModel: "image-v2", TimeoutSeconds: 5,
		Models: []aigateway.ImageModelDescriptor{{ID: "image-v1"}},
		Upstreams: []aigateway.ImageUpstreamRoute{{Model: "image-v1", Protocol: aigateway.ImageUpstreamProtocolGemini,
			UpstreamModel: "gemini-image", BaseURL: upstream.URL}},
	})
	response := doBearerRequest(router, http.MethodPost, meteredImageGenerate, pat, map[string]any{"prompt": "synthetic picture", "n": 2})
	assertImageGatewayCode(t, response, http.StatusOK, "")
	id := assertImageMeterOutcome(t, h, response.Header(), imageMeterTestOutcome{
		"completed", "complete", "image_generate", "image-v2", "derived", 2, 2, 1, 1,
	})
	var matched, total int
	err := h.DB.QueryRow(t.Context(), `SELECT count(*) FILTER (WHERE
(a.route_no=1 AND a.part_no>0 AND a.status='interrupted' AND m.generated_images IS NULL)
OR (a.route_no=1 AND a.part_no>0 AND a.status='failed' AND m.generated_images=0)
OR (a.route_no=2 AND a.part_no=0 AND a.status='completed' AND m.generated_images=1)), count(*)
FROM ai_gateway_attempt a JOIN ai_gateway_measurement m ON m.subject_id=a.id WHERE a.operation_id=$1`, id).Scan(&matched, &total)
	if err != nil || matched != 3 || total != 3 {
		t.Fatalf("fanout and fallback attempts = %d of %d (%v)", matched, total, err)
	}
}

func TestAIGatewayImageMeterEditFailoverAndReplay(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		contents, err := io.ReadAll(r.Body)
		if err != nil || !strings.Contains(string(contents), "synthetic reference") {
			t.Error("edit did not forward its reference")
		}
		if r.URL.Path == "/primary/images/edits" {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		if r.URL.Path != "/fallback/images/edits" {
			t.Errorf("unexpected path %q", r.URL.Path)
		}
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprintf(w, `{"data":[{"b64_json":%q,"url":%q}]}`, tokenHubTestBase64, tokenHubTestImage)
	}))
	defer upstream.Close()
	h, router, pat := imageMeterTestRouter(t, aigateway.ImageConfig{BaseURL: upstream.URL + "/primary",
		FallbackBaseURL: upstream.URL + "/fallback", FallbackModel: "image-v2", DailyLimit: 1,
		Models: []aigateway.ImageModelDescriptor{{ID: "image-v1", SupportsEdit: true}},
	})
	body := map[string]any{"model": "image-v1", "prompt": "sample", "image": "synthetic reference"}
	headers := map[string]string{idempotencyKeyHeader: "image-meter-failover-0001"}
	response := doBearerRequest(router, http.MethodPost, meteredImageEdit, pat, body, headers)
	assertImageGatewayCode(t, response, http.StatusOK, "")
	id := assertImageMeterOutcome(t, h, response.Header(), imageMeterTestOutcome{
		"completed", "complete", "image_edit", "image-v2", "derived", 2, 1, 1, 1,
	})
	var matched, total int
	err := h.DB.QueryRow(t.Context(), `SELECT count(*) FILTER (WHERE a.part_no=0 AND (
(a.route_no=1 AND a.routed_model='image-v1' AND a.status='failed' AND a.status_code=503 AND m.generated_images=0 AND m.quality='unavailable')
OR (a.route_no=2 AND a.routed_model='image-v2' AND a.status='completed' AND a.status_code=200 AND m.generated_images=1))), count(*)
FROM ai_gateway_attempt a JOIN ai_gateway_measurement m ON m.subject_id=a.id WHERE a.operation_id=$1`, id).Scan(&matched, &total)
	if err != nil || matched != 2 || total != 2 {
		t.Fatalf("failover attempt measurements = %d of %d (%v)", matched, total, err)
	}
	replay := doBearerRequest(router, http.MethodPost, meteredImageEdit, pat, body, headers)
	assertImageGatewayCode(t, replay, http.StatusConflict, "operation_finished")
	if got := replay.Header().Get(gatewayOperationHeader); got != id {
		t.Fatalf("replay operation = %q, want %q", got, id)
	}
}

func TestAIGatewayImageMeterTokenHubDownload(t *testing.T) {
	var downloads atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/wand/hunyuan-image/v35-generation":
			w.Header().Set("Content-Type", "application/json")
			fmt.Fprintf(w, `{"data":[{"url":"http://%s/image.png"}]}`, r.Host)
		case "/image.png":
			downloads.Add(1)
			w.Header().Set("Content-Type", "image/png")
			io.WriteString(w, tokenHubTestPNG)
		default:
			t.Errorf("unexpected path %q", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer upstream.Close()
	h, router, pat := imageMeterTestRouter(t, aigateway.ImageConfig{
		Models: []aigateway.ImageModelDescriptor{{ID: "image-v1"}},
		Upstreams: []aigateway.ImageUpstreamRoute{{Model: "image-v1", Protocol: aigateway.ImageUpstreamProtocolTokenHubHunyuan,
			UpstreamModel: "hunyuan-image", BaseURL: upstream.URL}},
	})
	response := doBearerRequest(router, http.MethodPost, meteredImageGenerate, pat, map[string]any{"prompt": "synthetic picture"})
	assertImageGatewayCode(t, response, http.StatusOK, "")
	id := assertImageMeterOutcome(t, h, response.Header(), imageMeterTestOutcome{
		"completed", "complete", "image_generate", "image-v1", "derived", 1, 1, 1, 1,
	})
	var matched, total int
	err := h.DB.QueryRow(t.Context(), `SELECT count(*) FILTER (WHERE a.part_no=0 AND a.protocol='tokenhub-hunyuan-v35'
AND a.status='completed' AND m.generated_images=1), count(*)
FROM ai_gateway_attempt a JOIN ai_gateway_measurement m ON m.subject_id=a.id WHERE a.operation_id=$1`, id).Scan(&matched, &total)
	if err != nil || matched != 1 || total != 1 || downloads.Load() != 1 {
		t.Fatalf("TokenHub attempts = %d of %d and downloads = %d (%v)", matched, total, downloads.Load(), err)
	}
}

type imageMeterShortWriter struct{ *httptest.ResponseRecorder }

func (w imageMeterShortWriter) Write(data []byte) (int, error) {
	n, _ := w.ResponseRecorder.Write(data[:len(data)/2])
	return n, io.ErrShortWrite
}

func TestAIGatewayImageMeterResponseEvidence(t *testing.T) {
	for _, tc := range []struct {
		name, body, status, delivery, quality, attemptQuality string
		short                                                 bool
		generated, returned                                   int
	}{
		{"empty", `{"data":[]}`, "failed", "not_started", "unavailable", "derived", false, 0, -1},
		{"corrupt", `{"data":[{"b64_json":"iVBORw0KGgo=!"}]}`, "unknown", "unknown", "missing", "missing", false, -1, -1},
		{"mixed", `{"data":[{"b64_json":"` + tokenHubTestBase64 + `"},{}]}`, "completed", "complete", "partial", "partial", false, 1, 1},
		{"short-write", `{"data":[{"b64_json":"` + tokenHubTestBase64 + `"}]}`, "interrupted", "interrupted", "partial", "derived", true, 1, -1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				fmt.Fprint(w, tc.body)
			}))
			defer upstream.Close()
			h, router, pat := imageMeterTestRouter(t, aigateway.ImageConfig{BaseURL: upstream.URL,
				Models: []aigateway.ImageModelDescriptor{{ID: "image-v1"}},
			})
			request := httptest.NewRequest(http.MethodPost, meteredImageGenerate, strings.NewReader(`{"prompt":"fixture"}`))
			request.Header.Set("Authorization", "Bearer "+pat)
			request.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			var writer http.ResponseWriter = rec
			if tc.short {
				writer = imageMeterShortWriter{rec}
			}
			router.ServeHTTP(writer, request)
			assertImageGatewayCode(t, rec, http.StatusOK, "")
			if !tc.short && rec.Body.String() != tc.body {
				t.Fatal("image response bytes changed")
			}
			route, calls := 0, -1
			if tc.returned > 0 {
				route, calls = 1, 1
			}
			id := assertImageMeterOutcome(t, h, rec.Header(), imageMeterTestOutcome{
				tc.status, tc.delivery, "image_generate", "image-v1", tc.quality, route, 1, calls, tc.returned,
			})
			var generated int
			var quality string
			err := h.DB.QueryRow(t.Context(), `SELECT coalesce(m.generated_images,-1),m.quality
FROM ai_gateway_attempt a JOIN ai_gateway_measurement m ON m.subject_id=a.id WHERE a.operation_id=$1`, id).Scan(&generated, &quality)
			if err != nil || generated != tc.generated || quality != tc.attemptQuality {
				t.Fatalf("provider evidence = %d, %s (%v), want %d, %s", generated, quality, err, tc.generated, tc.attemptQuality)
			}
		})
	}
}
