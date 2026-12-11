package handler

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/multica-ai/multica/server/internal/auth"
	"github.com/multica-ai/multica/server/internal/middleware"
	"github.com/multica-ai/multica/server/internal/service/aigateway"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func buildAIGatewayTestRouter(h *Handler) chi.Router {
	r := chi.NewRouter()
	r.Group(func(r chi.Router) {
		r.Use(middleware.Auth(h.Queries, h.PATCache, nil))
		r.With(RequireHumanActor).Get("/api/desktop/managed-config", h.GetDesktopManagedConfig)
		r.Route("/api/ai", func(r chi.Router) {
			r.Use(RequireHumanActor)
			r.Get("/usage/me", h.GetMyAIGatewayUsage)
			r.Post("/search", h.AIGatewaySearch)
			r.Get("/search/health", h.AIGatewaySearchHealth)
			r.Route("/v1", func(r chi.Router) {
				r.Post("/images/generations", h.AIGatewayImageGenerations)
				r.Post("/images/edits", h.AIGatewayImageEdits)
				r.Get("/images/health", h.AIGatewayImageHealth)
				r.Get("/models", h.AIGatewayListModels)
				r.Get("/asr/stream", h.AIGatewayASRStream)
				r.Post("/audio/speech", h.AIGatewaySpeech)
				r.Post("/chat/completions", h.AIGatewayChatCompletions)
				r.Post("/responses", h.AIGatewayResponses)
				r.Post("/messages", h.AIGatewayMessages)
				r.Post("/embeddings", h.AIGatewayEmbeddings)
			})
		})
		r.Route("/api/admin/ai-gateway", func(r chi.Router) {
			r.Use(RequireHumanActor)
			r.Get("/policies", h.AdminListAIGatewayPolicies)
			r.Put("/policies/{userId}", h.AdminUpsertAIGatewayPolicy)
			r.Get("/usage", h.AdminGetAIGatewayUsage)
		})
	})
	return r
}

func newAIGatewayTestUserAndPAT(t *testing.T, namePrefix string) (userID, email, patID, rawPAT string) {
	t.Helper()
	email = fmt.Sprintf("%s-%s@example.test", namePrefix, uuid.NewString()[:8])
	userID = dbfx.User(t, namePrefix, email)
	t.Cleanup(func() {
		_, _ = testPool.Exec(context.Background(), `DELETE FROM ai_gateway_usage_log WHERE user_id = $1`, parseUUID(userID))
		_, _ = testPool.Exec(context.Background(), `DELETE FROM ai_gateway_user_policy WHERE user_id = $1`, parseUUID(userID))
		_, _ = testPool.Exec(context.Background(), `DELETE FROM personal_access_token WHERE user_id = $1`, parseUUID(userID))
	})

	var err error
	rawPAT, err = auth.GeneratePATToken()
	if err != nil {
		t.Fatalf("generate PAT: %v", err)
	}
	pat, err := testHandler.Queries.CreatePersonalAccessToken(context.Background(), db.CreatePersonalAccessTokenParams{
		UserID:      parseUUID(userID),
		Name:        "ai-gateway-test-" + uuid.NewString()[:8],
		TokenHash:   auth.HashToken(rawPAT),
		TokenPrefix: rawPAT[:12],
		ExpiresAt:   pgtype.Timestamptz{Time: time.Now().Add(24 * time.Hour), Valid: true},
	})
	if err != nil {
		t.Fatalf("create PAT: %v", err)
	}
	return userID, email, uuidToString(pat.ID), rawPAT
}

func withAIGatewayService(t *testing.T, cfg aigateway.Config) (*Handler, chi.Router) {
	t.Helper()
	// Clone the shared testHandler struct so each test owns an isolated
	// AIGateway service instance without mutating global testHandler state.
	h := *testHandler
	h.PATCache = nil
	h.AIGateway = aigateway.NewService(cfg)
	return &h, buildAIGatewayTestRouter(&h)
}

func doBearerRequest(router http.Handler, method, path, bearer string, body any, extraHeaders ...map[string]string) *httptest.ResponseRecorder {
	var bodyReader io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		bodyReader = bytes.NewReader(b)
	}
	req := httptest.NewRequest(method, path, bodyReader)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	for _, hdrs := range extraHeaders {
		for k, v := range hdrs {
			req.Header.Set(k, v)
		}
	}
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	return rec
}

func TestAIGateway_DisabledModeDegradesGracefully(t *testing.T) {
	if testPool == nil {
		t.Skip("database not available")
	}
	_, _, _, rawPAT := newAIGatewayTestUserAndPAT(t, "ai-disabled")
	_, router := withAIGatewayService(t, aigateway.Config{Enabled: false})

	// GET /api/desktop/managed-config returns 200 with enabled=false.
	rec := doBearerRequest(router, http.MethodGet, "/api/desktop/managed-config", rawPAT, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("managed-config status = %d, want 200: %s", rec.Code, rec.Body.String())
	}
	if got := rec.Header().Get("Cache-Control"); got != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", got)
	}
	var cfgResp desktopManagedConfigResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &cfgResp); err != nil {
		t.Fatalf("decode managed-config: %v", err)
	}
	if cfgResp.Enabled || cfgResp.UserEnabled || cfgResp.LLM.Enabled || cfgResp.Embedding.Enabled || cfgResp.WebSearch.Enabled || cfgResp.ASR.Enabled || cfgResp.TTS.Enabled {
		t.Fatalf("expected all flags false when disabled: %+v", cfgResp)
	}
	if cfgResp.SchemaVersion != 1 || len(cfgResp.PolicyRevision) != 16 {
		t.Fatalf("unexpected schema/revision: %+v", cfgResp)
	}

	// All /api/ai/* endpoints return 503 ai_gateway_disabled.
	endpoints := []struct {
		method string
		path   string
		body   any
	}{
		{http.MethodGet, "/api/ai/v1/models", nil},
		{http.MethodPost, "/api/ai/v1/chat/completions", map[string]any{"model": "group/star-chat"}},
		{http.MethodPost, "/api/ai/v1/responses", map[string]any{"model": "group/star-chat"}},
		{http.MethodPost, "/api/ai/v1/messages", map[string]any{"model": "group/star-chat"}},
		{http.MethodPost, "/api/ai/v1/embeddings", map[string]any{"input": "hello"}},
		{http.MethodPost, "/api/ai/search", map[string]any{"query": "hello"}},
		{http.MethodGet, "/api/ai/usage/me", nil},
	}
	for _, ep := range endpoints {
		r := doBearerRequest(router, ep.method, ep.path, rawPAT, ep.body)
		if r.Code != http.StatusServiceUnavailable {
			t.Fatalf("%s %s: status = %d, want 503: %s", ep.method, ep.path, r.Code, r.Body.String())
		}
		var env aiGatewayErrorEnvelope
		if err := json.Unmarshal(r.Body.Bytes(), &env); err != nil {
			t.Fatalf("%s %s: invalid error JSON: %v", ep.method, ep.path, err)
		}
		if env.Error.Code != "ai_gateway_disabled" {
			t.Fatalf("%s %s: error.code = %q, want ai_gateway_disabled", ep.method, ep.path, env.Error.Code)
		}
	}
}

func TestAIGateway_PAT_StreamingSSE_Embedding_Search_AndUsageLedger(t *testing.T) {
	if testPool == nil {
		t.Skip("database not available")
	}

	const (
		upstreamLLMKey    = "upstream-llm-secret-token"
		upstreamSearchKey = "upstream-search-secret-token"
		secretPromptText  = "PRIVATE_PROMPT_MUST_NEVER_BE_LOGGED_98765"
		secretQueryText   = "PRIVATE_QUERY_MUST_NEVER_BE_LOGGED_54321"
	)

	var seenChatAuth, seenChatCookie, seenChatUserID, seenChatModel string
	var seenAnthropicKey string
	var seenEmbeddingModel string

	upstreamLLM := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		bodyBytes, _ := io.ReadAll(r.Body)
		var payload map[string]any
		_ = json.Unmarshal(bodyBytes, &payload)

		switch r.URL.Path {
		case "/v1/chat/completions":
			seenChatAuth = r.Header.Get("Authorization")
			seenChatCookie = r.Header.Get("Cookie")
			seenChatUserID = r.Header.Get("X-User-ID")
			seenChatModel, _ = payload["model"].(string)

			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			flusher, _ := w.(http.Flusher)
			chunks := []string{
				"data: {\"id\":\"chatcmpl-1\",\"choices\":[{\"delta\":{\"content\":\"Hello \"}}]}\n\n",
				"data: {\"id\":\"chatcmpl-1\",\"choices\":[{\"delta\":{\"content\":\"world\"}}]}\n\n",
				"data: {\"id\":\"chatcmpl-1\",\"choices\":[],\"usage\":{\"prompt_tokens\":100,\"completion_tokens\":25,\"total_tokens\":125}}\n\n",
				"data: [DONE]\n\n",
			}
			for _, ch := range chunks {
				_, _ = w.Write([]byte(ch))
				if flusher != nil {
					flusher.Flush()
				}
			}
		case "/v1/responses":
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":40,\"output_tokens\":10,\"total_tokens\":50}}}\n\n"))
		case "/v1/messages":
			seenAnthropicKey = r.Header.Get("x-api-key")
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":60,\"output_tokens\":1}}}\n\n"))
			_, _ = w.Write([]byte("event: message_delta\ndata: {\"type\":\"message_delta\",\"usage\":{\"output_tokens\":15}}\n\n"))
		case "/v1/embeddings":
			seenEmbeddingModel, _ = payload["model"].(string)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"object":"list","data":[{"embedding":[0.1,0.2,0.3]}],"usage":{"prompt_tokens":30,"total_tokens":30}}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer upstreamLLM.Close()

	upstreamSearch := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+upstreamSearchKey {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if r.URL.Path != "/v3/openapi/workspaces/default/web-search/ops-web-search-001" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"result": {
				"search_result": [
					{
						"title": "Example Result",
						"link": "https://example.org/doc#frag",
						"summary": "Helpful summary text",
						"host_name": "example.org",
						"publish_time": "2026-12-06"
					}
				]
			}
		}`))
	}))
	defer upstreamSearch.Close()

	userID, _, _, rawPAT := newAIGatewayTestUserAndPAT(t, "ai-happy")
	_, router := withAIGatewayService(t, aigateway.Config{
		Enabled:    true,
		LLMBaseURL: upstreamLLM.URL + "/v1",
		LLMAPIKey:  upstreamLLMKey,
		LLMModels: []aigateway.ModelDescriptor{
			{
				ID:            "group/star-chat",
				Name:          "Star Chat",
				API:           "openai-completions",
				ContextWindow: 1000000,
				ContextTokens: 500000,
				Reasoning:     true,
				Input:         []string{"text", "image"},
				Default:       true,
			},
		},
		EmbeddingModel:       "vendor/embedding-4b",
		EmbeddingDimensions:  2560,
		SearchProvider:       aigateway.SearchProviderAliyunOpenSearch,
		SearchEndpoint:       upstreamSearch.URL,
		SearchAPIKey:         upstreamSearchKey,
		SearchWorkspace:      "default",
		SearchServiceID:      "ops-web-search-001",
		SearchContentType:    "summary",
		SearchWay:            "pro",
		DefaultDailyTokens:   2000000,
		DefaultDailySearches: 200,
	})

	// 1. Managed config
	cfgRec := doBearerRequest(router, http.MethodGet, "/api/desktop/managed-config", rawPAT, nil)
	if cfgRec.Code != http.StatusOK {
		t.Fatalf("managed-config status = %d: %s", cfgRec.Code, cfgRec.Body.String())
	}
	var cfgResp desktopManagedConfigResponse
	if err := json.Unmarshal(cfgRec.Body.Bytes(), &cfgResp); err != nil {
		t.Fatalf("decode managed-config: %v", err)
	}
	if !cfgResp.Enabled || !cfgResp.UserEnabled || !cfgResp.LLM.Enabled || !cfgResp.Embedding.Enabled || !cfgResp.WebSearch.Enabled {
		t.Fatalf("expected all capabilities enabled: %+v", cfgResp)
	}
	if cfgResp.LLM.DefaultModel != "group/star-chat" || cfgResp.Embedding.Model != "vendor/embedding-4b" || cfgResp.Embedding.Dimensions != 2560 {
		t.Fatalf("unexpected model/embedding metadata: %+v", cfgResp)
	}
	if len(cfgResp.LLM.Models) != 1 || cfgResp.LLM.Models[0].ContextWindow != 1000000 || cfgResp.LLM.Models[0].ContextTokens != 500000 {
		t.Fatalf("unexpected managed LLM model context metadata: %+v", cfgResp.LLM.Models)
	}

	// 2. GET /api/ai/v1/models
	modelsRec := doBearerRequest(router, http.MethodGet, "/api/ai/v1/models", rawPAT, nil)
	if modelsRec.Code != http.StatusOK {
		t.Fatalf("models status = %d: %s", modelsRec.Code, modelsRec.Body.String())
	}
	var modelsResp openAIModelListResponse
	if err := json.Unmarshal(modelsRec.Body.Bytes(), &modelsResp); err != nil {
		t.Fatalf("decode models: %v", err)
	}
	if modelsResp.Object != "list" || len(modelsResp.Data) != 1 || modelsResp.Data[0].ID != "group/star-chat" {
		t.Fatalf("unexpected models list: %+v", modelsResp)
	}
	if modelsResp.Data[0].ContextWindow != 1000000 || modelsResp.Data[0].ContextTokens != 500000 {
		t.Fatalf("unexpected /v1/models context metadata: %+v", modelsResp.Data[0])
	}

	// 3. POST /api/ai/v1/chat/completions (streaming SSE + bayclaw-managed/ prefix stripping + header stripping)
	chatRec := doBearerRequest(router, http.MethodPost, "/api/ai/v1/chat/completions", rawPAT, map[string]any{
		"model":    "bayclaw-managed/group/star-chat",
		"stream":   true,
		"messages": []map[string]string{{"role": "user", "content": secretPromptText}},
	}, map[string]string{"Cookie": "multica_auth=should-be-stripped"})
	if chatRec.Code != http.StatusOK {
		t.Fatalf("chat completions status = %d: %s", chatRec.Code, chatRec.Body.String())
	}
	if !strings.Contains(chatRec.Body.String(), `"Hello "`) || !strings.Contains(chatRec.Body.String(), `[DONE]`) {
		t.Fatalf("SSE response body corrupted: %s", chatRec.Body.String())
	}
	if seenChatModel != "group/star-chat" {
		t.Fatalf("upstream model = %q, want group/star-chat", seenChatModel)
	}
	if seenChatAuth != "Bearer "+upstreamLLMKey {
		t.Fatalf("upstream Authorization = %q, want upstream key", seenChatAuth)
	}
	if seenChatCookie != "" || seenChatUserID != "" {
		t.Fatalf("client headers leaked upstream: cookie=%q x-user-id=%q", seenChatCookie, seenChatUserID)
	}

	// 4. POST /api/ai/v1/responses + /api/ai/v1/messages
	respRec := doBearerRequest(router, http.MethodPost, "/api/ai/v1/responses", rawPAT, map[string]any{
		"model": "group/star-chat",
		"input": "hello",
	})
	if respRec.Code != http.StatusOK {
		t.Fatalf("responses status = %d: %s", respRec.Code, respRec.Body.String())
	}
	msgRec := doBearerRequest(router, http.MethodPost, "/api/ai/v1/messages", rawPAT, map[string]any{
		"model":    "group/star-chat",
		"messages": []map[string]string{{"role": "user", "content": "hi"}},
	})
	if msgRec.Code != http.StatusOK || seenAnthropicKey != upstreamLLMKey {
		t.Fatalf("messages status=%d seenAnthropicKey=%q", msgRec.Code, seenAnthropicKey)
	}

	// 5. POST /api/ai/v1/embeddings (omitted model auto-filled)
	embRec := doBearerRequest(router, http.MethodPost, "/api/ai/v1/embeddings", rawPAT, map[string]any{
		"input": []string{"embed this"},
	})
	if embRec.Code != http.StatusOK {
		t.Fatalf("embeddings status = %d: %s", embRec.Code, embRec.Body.String())
	}
	if seenEmbeddingModel != "vendor/embedding-4b" {
		t.Fatalf("embedding model sent upstream = %q, want vendor/embedding-4b", seenEmbeddingModel)
	}

	// 6. POST /api/ai/search
	searchRec := doBearerRequest(router, http.MethodPost, "/api/ai/search", rawPAT, map[string]any{
		"query": secretQueryText,
		"count": 3,
	})
	if searchRec.Code != http.StatusOK {
		t.Fatalf("search status = %d: %s", searchRec.Code, searchRec.Body.String())
	}
	var searchResp aigateway.SearchResponse
	if err := json.Unmarshal(searchRec.Body.Bytes(), &searchResp); err != nil {
		t.Fatalf("decode search response: %v", err)
	}
	if searchResp.Provider != "managed" || searchResp.Count != 1 || searchResp.Results[0].URL != "https://example.org/doc" {
		t.Fatalf("unexpected search response: %+v", searchResp)
	}

	// 7. Verify ai_gateway_usage_log schema has ZERO content/prompt/query columns
	colRows, err := testPool.Query(context.Background(), `
		SELECT column_name
		FROM information_schema.columns
		WHERE table_schema = 'public' AND table_name = 'ai_gateway_usage_log'
	`)
	if err != nil {
		t.Fatalf("query usage_log columns: %v", err)
	}
	defer colRows.Close()
	for colRows.Next() {
		var col string
		if err := colRows.Scan(&col); err != nil {
			t.Fatalf("scan column: %v", err)
		}
		lower := strings.ToLower(col)
		for _, forbidden := range []string{"prompt_text", "response", "query", "content", "body", "payload", "message"} {
			if strings.Contains(lower, forbidden) {
				t.Fatalf("ai_gateway_usage_log must not contain content column %q", col)
			}
		}
	}

	// Verify recorded totals via GET /api/ai/usage/me:
	// chat(125) + responses(50) + messages(75) + embeddings(30) = 280 tokens, 1 search, 5 requests.
	usageRec := doBearerRequest(router, http.MethodGet, "/api/ai/usage/me", rawPAT, nil)
	if usageRec.Code != http.StatusOK {
		t.Fatalf("usage/me status = %d: %s", usageRec.Code, usageRec.Body.String())
	}
	var usageResp aiGatewayMyUsageResponse
	if err := json.Unmarshal(usageRec.Body.Bytes(), &usageResp); err != nil {
		t.Fatalf("decode usage/me: %v", err)
	}
	if usageResp.Today.TotalTokens != 280 || usageResp.Today.SearchCount != 1 || usageResp.Today.RequestCount != 5 {
		t.Fatalf("unexpected today usage: %+v", usageResp.Today)
	}
	if usageResp.Quota.UsedTokensToday != 280 || usageResp.Quota.UsedSearchesToday != 1 {
		t.Fatalf("unexpected quota summary: %+v", usageResp.Quota)
	}
	if len(usageResp.Last30Days.ByModel) < 3 {
		t.Fatalf("expected >= 3 model breakdown rows (llm, embedding, search), got %+v", usageResp.Last30Days.ByModel)
	}

	// Ensure no row in ai_gateway_usage_log contains secret prompt/query text in any text column.
	var leaked int
	if err := testPool.QueryRow(context.Background(), `
		SELECT COUNT(*) FROM ai_gateway_usage_log
		WHERE user_id = $1 AND (model LIKE '%PRIVATE_%' OR service_type LIKE '%PRIVATE_%')
	`, parseUUID(userID)).Scan(&leaked); err != nil {
		t.Fatalf("audit usage log rows: %v", err)
	}
	if leaked != 0 {
		t.Fatalf("found %d usage rows containing private content", leaked)
	}
}

func TestAIGateway_RevokedPATReturns401Immediately(t *testing.T) {
	if testPool == nil {
		t.Skip("database not available")
	}

	userID, _, patID, rawPAT := newAIGatewayTestUserAndPAT(t, "ai-revoke")
	h, router := withAIGatewayService(t, aigateway.Config{
		Enabled:    true,
		LLMBaseURL: "http://127.0.0.1:1",
		LLMModels:  []aigateway.ModelDescriptor{{ID: "group/star-chat", Name: "Star Chat"}},
	})

	// Before revocation: 200 OK.
	okRec := doBearerRequest(router, http.MethodGet, "/api/ai/v1/models", rawPAT, nil)
	if okRec.Code != http.StatusOK {
		t.Fatalf("before revoke status = %d, want 200", okRec.Code)
	}

	// Revoke PAT in DB.
	if _, err := h.Queries.RevokePersonalAccessToken(context.Background(), db.RevokePersonalAccessTokenParams{
		ID:     parseUUID(patID),
		UserID: parseUUID(userID),
	}); err != nil {
		t.Fatalf("revoke PAT: %v", err)
	}

	// Immediately after revocation: 401 Unauthorized.
	for _, tc := range []struct{ method, path string }{
		{http.MethodGet, "/api/desktop/managed-config"},
		{http.MethodGet, "/api/ai/v1/models"},
		{http.MethodPost, "/api/ai/v1/chat/completions"},
		{http.MethodPost, "/api/ai/search"},
	} {
		rec := doBearerRequest(router, tc.method, tc.path, rawPAT, nil)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("after revoke %s %s: status = %d, want 401: %s", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}
}

func TestAIGateway_RejectsMachineTaskToken(t *testing.T) {
	if testPool == nil {
		t.Skip("database not available")
	}

	agentID := dbfx.Agent(t, "ai-gw-agent", testRuntimeID)
	taskID := dbfx.Task(t, agentID, testutil.Cols{"runtime_id": testRuntimeID})
	matToken := "mat_" + uuid.NewString()
	dbfx.Insert(t, "task_token", testutil.Cols{
		"token_hash":   auth.HashToken(matToken),
		"task_id":      taskID,
		"agent_id":     agentID,
		"workspace_id": testWorkspaceID,
		"user_id":      testUserID,
		"expires_at":   time.Now().Add(time.Hour),
	})

	_, router := withAIGatewayService(t, aigateway.Config{
		Enabled:        true,
		LLMBaseURL:     "http://127.0.0.1:1",
		LLMModels:      []aigateway.ModelDescriptor{{ID: "group/star-chat", Name: "Star Chat"}},
		EmbeddingModel: "vendor/embedding-4b",
		SearchProvider: aigateway.SearchProviderGenericHTTP,
		SearchEndpoint: "http://127.0.0.1:1/search",
		AdminEmails:    []string{handlerTestEmail},
	})

	routes := []struct {
		method string
		path   string
		body   any
	}{
		{http.MethodGet, "/api/desktop/managed-config", nil},
		{http.MethodGet, "/api/ai/v1/models", nil},
		{http.MethodPost, "/api/ai/v1/chat/completions", map[string]any{"model": "group/star-chat"}},
		{http.MethodPost, "/api/ai/v1/responses", map[string]any{"model": "group/star-chat"}},
		{http.MethodPost, "/api/ai/v1/messages", map[string]any{"model": "group/star-chat"}},
		{http.MethodPost, "/api/ai/v1/embeddings", map[string]any{"input": "hi"}},
		{http.MethodPost, "/api/ai/search", map[string]any{"query": "hi"}},
		{http.MethodGet, "/api/ai/search/health", nil},
		{http.MethodPost, "/api/ai/v1/images/generations", map[string]any{"prompt": "sample"}},
		{http.MethodPost, "/api/ai/v1/images/edits", map[string]any{"prompt": "sample"}},
		{http.MethodGet, "/api/ai/v1/images/health", nil},
		{http.MethodGet, "/api/ai/usage/me", nil},
		{http.MethodGet, "/api/admin/ai-gateway/policies", nil},
	}

	for _, tc := range routes {
		rec := doBearerRequest(router, tc.method, tc.path, matToken, tc.body)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("mat_ token %s %s: status = %d, want 403: %s", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}
}

func TestAIGateway_ModelAllowlistEnforcement(t *testing.T) {
	if testPool == nil {
		t.Skip("database not available")
	}

	var upstreamHits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"ok","usage":{"prompt_tokens":5,"completion_tokens":5,"total_tokens":10}}`))
	}))
	defer upstream.Close()

	userID, _, _, rawPAT := newAIGatewayTestUserAndPAT(t, "ai-allowlist")
	h, router := withAIGatewayService(t, aigateway.Config{
		Enabled:    true,
		LLMBaseURL: upstream.URL,
		LLMModels: []aigateway.ModelDescriptor{
			{ID: "group/star-chat", Name: "Star Chat", Default: true},
			{ID: "group/star-code", Name: "Star Code"},
		},
		EmbeddingModel: "vendor/embedding-4b",
	})

	// Model not in global allowlist -> 403 model_not_allowed, upstream never hit.
	rec := doBearerRequest(router, http.MethodPost, "/api/ai/v1/chat/completions", rawPAT, map[string]any{
		"model": "unapproved/other-model",
	})
	if rec.Code != http.StatusForbidden {
		t.Fatalf("unapproved model status = %d, want 403: %s", rec.Code, rec.Body.String())
	}
	var env aiGatewayErrorEnvelope
	_ = json.Unmarshal(rec.Body.Bytes(), &env)
	if env.Error.Code != "model_not_allowed" {
		t.Fatalf("error.code = %q, want model_not_allowed", env.Error.Code)
	}

	// Non-configured embedding model -> 403 model_not_allowed.
	embRec := doBearerRequest(router, http.MethodPost, "/api/ai/v1/embeddings", rawPAT, map[string]any{
		"model": "vendor/wrong-embedding",
		"input": "hello",
	})
	if embRec.Code != http.StatusForbidden {
		t.Fatalf("wrong embedding model status = %d, want 403", embRec.Code)
	}
	if upstreamHits.Load() != 0 {
		t.Fatalf("upstream must not be called for disallowed models, hits=%d", upstreamHits.Load())
	}

	// Restrict user policy to only group/star-code.
	if _, err := h.Queries.UpsertAIGatewayUserPolicy(context.Background(), db.UpsertAIGatewayUserPolicyParams{
		UserID:        parseUUID(userID),
		Enabled:       true,
		AllowedModels: []string{"group/star-code"},
		Note:          "code only",
	}); err != nil {
		t.Fatalf("upsert policy: %v", err)
	}

	// group/star-chat is now blocked for this user; group/star-code passes.
	blockedRec := doBearerRequest(router, http.MethodPost, "/api/ai/v1/chat/completions", rawPAT, map[string]any{
		"model": "group/star-chat",
	})
	if blockedRec.Code != http.StatusForbidden {
		t.Fatalf("policy-excluded model status = %d, want 403", blockedRec.Code)
	}
	okRec := doBearerRequest(router, http.MethodPost, "/api/ai/v1/chat/completions", rawPAT, map[string]any{
		"model": "bayclaw-managed/group/star-code",
	})
	if okRec.Code != http.StatusOK {
		t.Fatalf("policy-allowed model status = %d, want 200: %s", okRec.Code, okRec.Body.String())
	}
}

func TestAIGateway_QuotaExceededReturns429(t *testing.T) {
	if testPool == nil {
		t.Skip("database not available")
	}

	var llmHits, searchHits atomic.Int32
	upstreamLLM := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		llmHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"ok","usage":{"prompt_tokens":60,"completion_tokens":60,"total_tokens":120}}`))
	}))
	defer upstreamLLM.Close()

	upstreamSearch := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		searchHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"results":[{"title":"Hit","url":"https://example.org/hit","snippet":"text"}]}`))
	}))
	defer upstreamSearch.Close()

	userID, _, _, rawPAT := newAIGatewayTestUserAndPAT(t, "ai-quota")
	h, router := withAIGatewayService(t, aigateway.Config{
		Enabled:              true,
		LLMBaseURL:           upstreamLLM.URL,
		LLMModels:            []aigateway.ModelDescriptor{{ID: "group/star-chat", Name: "Star Chat"}},
		EmbeddingModel:       "vendor/embedding-4b",
		SearchProvider:       aigateway.SearchProviderGenericHTTP,
		SearchEndpoint:       upstreamSearch.URL,
		DefaultDailyTokens:   2000000,
		DefaultDailySearches: 200,
	})

	// Tight per-user daily limits: 100 tokens and 1 search.
	if _, err := h.Queries.UpsertAIGatewayUserPolicy(context.Background(), db.UpsertAIGatewayUserPolicyParams{
		UserID:           parseUUID(userID),
		Enabled:          true,
		DailyTokenLimit:  pgtype.Int8{Int64: 100, Valid: true},
		DailySearchLimit: pgtype.Int4{Int32: 1, Valid: true},
	}); err != nil {
		t.Fatalf("upsert policy: %v", err)
	}

	// First LLM call succeeds and records 120 tokens (>= 100 limit).
	r1 := doBearerRequest(router, http.MethodPost, "/api/ai/v1/chat/completions", rawPAT, map[string]any{"model": "group/star-chat"})
	if r1.Code != http.StatusOK {
		t.Fatalf("first LLM call status = %d, want 200", r1.Code)
	}
	// Second LLM call hits 429 quota_exceeded without calling upstream.
	r2 := doBearerRequest(router, http.MethodPost, "/api/ai/v1/chat/completions", rawPAT, map[string]any{"model": "group/star-chat"})
	if r2.Code != http.StatusTooManyRequests {
		t.Fatalf("second LLM call status = %d, want 429: %s", r2.Code, r2.Body.String())
	}
	var env aiGatewayErrorEnvelope
	_ = json.Unmarshal(r2.Body.Bytes(), &env)
	if env.Error.Code != "quota_exceeded" {
		t.Fatalf("error.code = %q, want quota_exceeded", env.Error.Code)
	}
	// Embeddings share token quota -> 429 too.
	rEmb := doBearerRequest(router, http.MethodPost, "/api/ai/v1/embeddings", rawPAT, map[string]any{"input": "hi"})
	if rEmb.Code != http.StatusTooManyRequests {
		t.Fatalf("embedding over token quota status = %d, want 429", rEmb.Code)
	}
	if llmHits.Load() != 1 {
		t.Fatalf("upstream LLM hits = %d, want 1", llmHits.Load())
	}

	// First Search succeeds (search_count = 1 >= 1 limit).
	s1 := doBearerRequest(router, http.MethodPost, "/api/ai/search", rawPAT, map[string]any{"query": "first"})
	if s1.Code != http.StatusOK {
		t.Fatalf("first search status = %d, want 200: %s", s1.Code, s1.Body.String())
	}
	// Second Search hits 429 quota_exceeded without calling upstream.
	s2 := doBearerRequest(router, http.MethodPost, "/api/ai/search", rawPAT, map[string]any{"query": "second"})
	if s2.Code != http.StatusTooManyRequests {
		t.Fatalf("second search status = %d, want 429: %s", s2.Code, s2.Body.String())
	}
	if searchHits.Load() != 1 {
		t.Fatalf("upstream search hits = %d, want 1", searchHits.Load())
	}
}

func TestAIGateway_DisabledUserReturns403(t *testing.T) {
	if testPool == nil {
		t.Skip("database not available")
	}

	userID, _, _, rawPAT := newAIGatewayTestUserAndPAT(t, "ai-user-disabled")
	h, router := withAIGatewayService(t, aigateway.Config{
		Enabled:        true,
		LLMBaseURL:     "http://127.0.0.1:1",
		LLMModels:      []aigateway.ModelDescriptor{{ID: "group/star-chat", Name: "Star Chat"}},
		EmbeddingModel: "vendor/embedding-4b",
		SearchProvider: aigateway.SearchProviderGenericHTTP,
		SearchEndpoint: "http://127.0.0.1:1/search",
	})

	if _, err := h.Queries.UpsertAIGatewayUserPolicy(context.Background(), db.UpsertAIGatewayUserPolicyParams{
		UserID:  parseUUID(userID),
		Enabled: false,
		Note:    "suspended",
	}); err != nil {
		t.Fatalf("upsert disabled policy: %v", err)
	}

	// managed-config returns 200 with userEnabled=false.
	cfgRec := doBearerRequest(router, http.MethodGet, "/api/desktop/managed-config", rawPAT, nil)
	if cfgRec.Code != http.StatusOK {
		t.Fatalf("managed-config status = %d, want 200", cfgRec.Code)
	}
	var cfgResp desktopManagedConfigResponse
	_ = json.Unmarshal(cfgRec.Body.Bytes(), &cfgResp)
	if !cfgResp.Enabled || cfgResp.UserEnabled || cfgResp.LLM.Enabled || cfgResp.Embedding.Enabled || cfgResp.WebSearch.Enabled {
		t.Fatalf("expected gateway enabled=true and userEnabled=false: %+v", cfgResp)
	}

	// Inference and search endpoints return 403 user_disabled.
	for _, tc := range []struct {
		method string
		path   string
		body   any
	}{
		{http.MethodGet, "/api/ai/v1/models", nil},
		{http.MethodPost, "/api/ai/v1/chat/completions", map[string]any{"model": "group/star-chat"}},
		{http.MethodPost, "/api/ai/v1/embeddings", map[string]any{"input": "hello"}},
		{http.MethodPost, "/api/ai/search", map[string]any{"query": "hello"}},
	} {
		rec := doBearerRequest(router, tc.method, tc.path, rawPAT, tc.body)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("%s %s: status = %d, want 403: %s", tc.method, tc.path, rec.Code, rec.Body.String())
		}
		var env aiGatewayErrorEnvelope
		_ = json.Unmarshal(rec.Body.Bytes(), &env)
		if env.Error.Code != "user_disabled" {
			t.Fatalf("%s %s: error.code = %q, want user_disabled", tc.method, tc.path, env.Error.Code)
		}
	}
}

func TestAIGateway_AdminPolicyCRUDAndAccessControl(t *testing.T) {
	if testPool == nil {
		t.Skip("database not available")
	}

	adminUserID, adminEmail, _, adminPAT := newAIGatewayTestUserAndPAT(t, "ai-admin")
	targetUserID, targetEmail, _, _ := newAIGatewayTestUserAndPAT(t, "ai-target")
	_, _, _, regularPAT := newAIGatewayTestUserAndPAT(t, "ai-regular")

	// 1. Fail-closed when AI_GATEWAY_ADMIN_EMAILS is empty.
	_, closedRouter := withAIGatewayService(t, aigateway.Config{
		Enabled:     true,
		AdminEmails: nil,
	})
	if rec := doBearerRequest(closedRouter, http.MethodGet, "/api/admin/ai-gateway/policies", adminPAT, nil); rec.Code != http.StatusForbidden {
		t.Fatalf("empty AdminEmails must fail closed with 403, got %d", rec.Code)
	}

	// 2. Configure adminEmail as AI gateway admin.
	h, router := withAIGatewayService(t, aigateway.Config{
		Enabled:              true,
		LLMModels:            []aigateway.ModelDescriptor{{ID: "group/star-chat", Name: "Star Chat"}},
		DefaultDailyTokens:   2000000,
		DefaultDailySearches: 200,
		AdminEmails:          []string{strings.ToUpper(adminEmail)},
	})

	// Non-admin user gets 403 on all admin routes.
	for _, tc := range []struct {
		method string
		path   string
		body   any
	}{
		{http.MethodGet, "/api/admin/ai-gateway/policies", nil},
		{http.MethodPut, "/api/admin/ai-gateway/policies/" + targetUserID, map[string]any{"enabled": false}},
		{http.MethodGet, "/api/admin/ai-gateway/usage?days=7", nil},
	} {
		rec := doBearerRequest(router, tc.method, tc.path, regularPAT, tc.body)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("non-admin %s %s: status = %d, want 403", tc.method, tc.path, rec.Code)
		}
	}

	// Admin creates policy via PUT.
	putRec := doBearerRequest(router, http.MethodPut, "/api/admin/ai-gateway/policies/"+targetUserID, adminPAT, map[string]any{
		"enabled":            true,
		"daily_token_limit":  500000,
		"daily_search_limit": 50,
		"allowed_models":     []string{"bayclaw-managed/group/star-chat"},
		"note":               "pilot tier",
	})
	if putRec.Code != http.StatusOK {
		t.Fatalf("admin PUT policy status = %d: %s", putRec.Code, putRec.Body.String())
	}
	var putResp adminAIGatewayPolicyResponse
	if err := json.Unmarshal(putRec.Body.Bytes(), &putResp); err != nil {
		t.Fatalf("decode PUT response: %v", err)
	}
	if putResp.UserID != targetUserID || !putResp.Enabled || putResp.DailyTokenLimit == nil || *putResp.DailyTokenLimit != 500000 ||
		putResp.DailySearchLimit == nil || *putResp.DailySearchLimit != 50 ||
		len(putResp.AllowedModels) != 1 || putResp.AllowedModels[0] != "group/star-chat" ||
		putResp.UpdatedBy == nil || *putResp.UpdatedBy != adminUserID {
		t.Fatalf("unexpected PUT policy response: %+v", putResp)
	}

	// Admin lists policies and finds the target user's policy.
	listRec := doBearerRequest(router, http.MethodGet, "/api/admin/ai-gateway/policies", adminPAT, nil)
	if listRec.Code != http.StatusOK {
		t.Fatalf("admin GET policies status = %d: %s", listRec.Code, listRec.Body.String())
	}
	var listResp adminListAIGatewayPoliciesResponse
	if err := json.Unmarshal(listRec.Body.Bytes(), &listResp); err != nil {
		t.Fatalf("decode list response: %v", err)
	}
	var found bool
	for _, p := range listResp.Policies {
		if p.UserID == targetUserID {
			found = true
			if p.UserEmail != targetEmail || p.Note != "pilot tier" {
				t.Fatalf("unexpected policy row: %+v", p)
			}
		}
	}
	if !found {
		t.Fatalf("target user policy not returned in list: %+v", listResp.Policies)
	}

	// Admin updates policy resetting allowed_models to null (unrestricted).
	put2Rec := doBearerRequest(router, http.MethodPut, "/api/admin/ai-gateway/policies/"+targetUserID, adminPAT, map[string]any{
		"enabled":        false,
		"allowed_models": nil,
		"note":           "paused",
	})
	if put2Rec.Code != http.StatusOK {
		t.Fatalf("admin second PUT status = %d: %s", put2Rec.Code, put2Rec.Body.String())
	}
	var put2Resp adminAIGatewayPolicyResponse
	_ = json.Unmarshal(put2Rec.Body.Bytes(), &put2Resp)
	if put2Resp.Enabled || put2Resp.AllowedModels != nil || put2Resp.DailyTokenLimit != nil {
		t.Fatalf("expected enabled=false and nil overrides, got: %+v", put2Resp)
	}

	// Record usage for target user and verify GET /api/admin/ai-gateway/usage?days=7.
	if _, err := h.Queries.InsertAIGatewayUsageLog(context.Background(), db.InsertAIGatewayUsageLogParams{
		UserID:           parseUUID(targetUserID),
		ServiceType:      "llm",
		Model:            "group/star-chat",
		PromptTokens:     300,
		CompletionTokens: 150,
		TotalTokens:      450,
		SearchCount:      0,
		StatusCode:       http.StatusOK,
		LatencyMs:        42,
	}); err != nil {
		t.Fatalf("insert usage log: %v", err)
	}

	usageRec := doBearerRequest(router, http.MethodGet, "/api/admin/ai-gateway/usage?days=7", adminPAT, nil)
	if usageRec.Code != http.StatusOK {
		t.Fatalf("admin usage status = %d: %s", usageRec.Code, usageRec.Body.String())
	}
	var usageResp adminAIGatewayUsageResponse
	if err := json.Unmarshal(usageRec.Body.Bytes(), &usageResp); err != nil {
		t.Fatalf("decode admin usage: %v", err)
	}
	if usageResp.Days != 7 {
		t.Fatalf("days = %d, want 7", usageResp.Days)
	}
	var foundUsage bool
	for _, u := range usageResp.Users {
		if u.UserID == targetUserID {
			foundUsage = true
			if u.UserEmail != targetEmail || u.TotalTokens != 450 || u.RequestCount != 1 {
				t.Fatalf("unexpected usage summary for target user: %+v", u)
			}
		}
	}
	if !foundUsage {
		t.Fatalf("target user missing from admin usage summary: %+v", usageResp.Users)
	}

	// Input validation: invalid userId and invalid days return 400.
	if badUUID := doBearerRequest(router, http.MethodPut, "/api/admin/ai-gateway/policies/not-a-uuid", adminPAT, map[string]any{"enabled": true}); badUUID.Code != http.StatusBadRequest {
		t.Fatalf("bad userId status = %d, want 400", badUUID.Code)
	}
	if badDays := doBearerRequest(router, http.MethodGet, "/api/admin/ai-gateway/usage?days=0", adminPAT, nil); badDays.Code != http.StatusBadRequest {
		t.Fatalf("bad days status = %d, want 400", badDays.Code)
	}
}

func TestAIGateway_UpstreamHeaderForwardingAndOverrides(t *testing.T) {
	// 1. Safe client protocol, agent, SDK, and session headers are forwarded
	// while sensitive auth/internal actor headers are strictly excluded.
	src := http.Header{}
	src.Set("Content-Type", "application/json")
	src.Set("Accept", "text/event-stream")
	src.Set("User-Agent", "openclaw/2026.11.1")
	src.Set("Anthropic-Version", "2023-06-01")
	src.Set("Anthropic-Beta", "interleaved-thinking-2025-05-14")
	src.Set("Anthropic-Dangerous-Direct-Browser-Access", "true")
	src.Set("OpenAI-Beta", "responses=v1")
	src.Set("X-App", "cli")
	src.Set("X-Session-Affinity", "sess-abc-123")
	src.Set("X-Session-Id", "sess-abc-123")
	src.Set("session_id", "sess-abc-123")
	src.Set("X-Client-Request-Id", "req-xyz-789")
	src.Set("X-Stainless-Lang", "js")
	src.Set("X-Stainless-Os", "MacOS")
	// Sensitive headers that MUST NOT leak upstream:
	src.Set("Authorization", "Bearer mul_client_secret_pat")
	src.Set("Cookie", "multica_auth=secret")
	src.Set("X-Api-Key", "client-api-key")
	src.Set("X-User-ID", "user-123")
	src.Set("X-Agent-ID", "agent-123")
	src.Set("X-Workspace-ID", "ws-123")
	src.Set("X-Actor-Source", "task_token")

	dst := http.Header{}
	applyUpstreamForwardHeaders(src, dst, aigateway.Config{}, "upstream-secret-key", true)

	for _, tc := range []struct {
		header string
		want   string
	}{
		{"Content-Type", "application/json"},
		{"Accept", "text/event-stream"},
		{"User-Agent", "openclaw/2026.11.1"},
		{"Anthropic-Version", "2023-06-01"},
		{"Anthropic-Beta", "interleaved-thinking-2025-05-14"},
		{"Anthropic-Dangerous-Direct-Browser-Access", "true"},
		{"OpenAI-Beta", "responses=v1"},
		{"X-App", "cli"},
		{"X-Session-Affinity", "sess-abc-123"},
		{"X-Session-Id", "sess-abc-123"},
		{"session_id", "sess-abc-123"},
		{"X-Client-Request-Id", "req-xyz-789"},
		{"X-Stainless-Lang", "js"},
		{"X-Stainless-Os", "MacOS"},
		{"Authorization", "Bearer upstream-secret-key"},
		{"x-api-key", "upstream-secret-key"},
	} {
		if got := dst.Get(tc.header); got != tc.want {
			t.Fatalf("header %s = %q, want %q", tc.header, got, tc.want)
		}
	}
	for _, forbidden := range []string{"Cookie", "X-User-ID", "X-Agent-ID", "X-Workspace-ID", "X-Actor-Source"} {
		if got := dst.Get(forbidden); got != "" {
			t.Fatalf("forbidden header %s leaked upstream: %q", forbidden, got)
		}
	}

	// 2. Server-configured UpstreamUserAgent & UpstreamHeaders override client values,
	// and non-Anthropic calls do not emit x-api-key.
	dstOverride := http.Header{}
	applyUpstreamForwardHeaders(src, dstOverride, aigateway.Config{
		UpstreamUserAgent: "claude-cli/2.1.330 (external, sdk-cli)",
		UpstreamHeaders: map[string]string{
			"X-App":            "server-cli",
			"X-Stainless-Arch": "arm64",
		},
	}, "upstream-secret-key", false)

	if got := dstOverride.Get("User-Agent"); got != "claude-cli/2.1.330 (external, sdk-cli)" {
		t.Fatalf("override User-Agent = %q", got)
	}
	if got := dstOverride.Get("X-App"); got != "server-cli" {
		t.Fatalf("override X-App = %q, want server-cli", got)
	}
	if got := dstOverride.Get("X-Stainless-Arch"); got != "arm64" {
		t.Fatalf("override X-Stainless-Arch = %q, want arm64", got)
	}
	if got := dstOverride.Get("x-api-key"); got != "" {
		t.Fatalf("non-Anthropic call unexpectedly set x-api-key: %q", got)
	}
	if got := dstOverride.Get("Authorization"); got != "Bearer upstream-secret-key" {
		t.Fatalf("Authorization = %q", got)
	}
}
