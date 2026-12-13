package handler

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/multica-ai/multica/server/internal/service/aigateway"
	"github.com/multica-ai/multica/server/internal/service/aimeter"
)

const (
	ingestionChat       = "/api/ai/v1/chat/completions"
	ingestionEmbedding  = "/api/ai/v1/embeddings"
	ingestionSearch     = "/api/ai/search"
	ingestionContext    = "X-BayClaw-Usage-Context"
	ingestionSecret     = "synthetic-ingestion-metering-signing-key"
	ingestionNewSecret  = "synthetic-ingestion-replacement-signing-key"
	ingestionProvider   = "synthetic-ingestion-provider-credential"
	ingestionRequestKey = "synthetic-ingestion-request-key"
	ingestionReceipt    = "synthetic-ingestion-provider-receipt"
	ingestionPrompt     = "synthetic-ingestion-prompt-marker"
	ingestionReply      = "synthetic-ingestion-reply-marker"
	ingestionChatBody   = `{"model":"example/chat","stream":true,"messages":[{"role":"user","content":"` + ingestionPrompt + `"}]}`
	ingestionEmbedBody  = `{"input":["` + ingestionPrompt + `"]}`
	ingestionEmbedReply = `{"object":"list","model":"example/embed","data":[{"embedding":[0.148231,0.991327]}],"usage":{"prompt_tokens":7,"total_tokens":7}}`
	ingestionChatDelta  = "data: {\"object\":\"chat.completion.chunk\",\"choices\":[{\"delta\":{\"content\":\"" + ingestionReply + "\"}}]}\n\n"
	ingestionChatUsage  = "data: {\"object\":\"chat.completion.chunk\",\"model\":\"example/chat\",\"choices\":[],\"usage\":{\"prompt_tokens\":9,\"completion_tokens\":4,\"total_tokens\":13,\"prompt_tokens_details\":{\"cached_tokens\":0}}}\n\n"
	ingestionChatDone   = "data: [DONE]\n\n"
)

type ingestionCaller struct{ id, pat string }

func newIngestionCaller(t *testing.T) ingestionCaller {
	t.Helper()
	id, _, _, pat := newAIGatewayTestUserAndPAT(t, "meter-ingestion")
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		for _, query := range []string{
			`DELETE FROM ai_gateway_measurement WHERE operation_id IN (SELECT id FROM ai_gateway_operation WHERE user_id=$1)`,
			`DELETE FROM ai_gateway_attempt WHERE operation_id IN (SELECT id FROM ai_gateway_operation WHERE user_id=$1)`,
			`DELETE FROM ai_gateway_operation WHERE user_id=$1`,
		} {
			_, err := testPool.Exec(ctx, query, id)
			if err != nil {
				t.Errorf("clean up ingestion fixture: %v", err)
			}
		}
	})
	return ingestionCaller{id, pat}
}

func ingestionConfig(upstream string) aigateway.Config {
	return aigateway.Config{
		Enabled: true, LLMBaseURL: upstream + "/v1", LLMAPIKey: ingestionProvider,
		LLMModels: []aigateway.ModelDescriptor{{ID: "example/chat", Default: true}}, EmbeddingModel: "example/embed",
		Metering: aigateway.MeteringConfig{Mode: "enabled", Secret: ingestionSecret},
	}
}

func (c ingestionCaller) request(ctx context.Context, path, body, key string) *http.Request {
	r := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body)).WithContext(ctx)
	r.Header.Set("Authorization", "Bearer "+c.pat)
	r.Header.Set("Content-Type", "application/json")
	if key != "" {
		r.Header.Set("Idempotency-Key", key)
	}
	return r
}

func serveIngestion(router http.Handler, r *http.Request) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, r)
	return rec
}

func ingestionNoError(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func ingestionEqual(t *testing.T, field string, want, got any) {
	t.Helper()
	if !reflect.DeepEqual(want, got) {
		t.Fatalf("%s = %+v, want %+v", field, got, want)
	}
}

func assertIngestionStatus(t *testing.T, rec *httptest.ResponseRecorder, status int, code string) string {
	t.Helper()
	if rec.Code != status || code != "" && !strings.Contains(rec.Body.String(), `"code":"`+code+`"`) {
		t.Fatalf("HTTP status = %d, body = %s, want status %d and code %q", rec.Code, rec.Body.String(), status, code)
	}
	id := rec.Header().Get("X-BayClaw-Operation-ID")
	if id != "" {
		_, err := uuid.Parse(id)
		ingestionNoError(t, err)
	}
	return id
}

type ingestionCounts struct{ operations, attempts, snapshots, legacy int }

func assertIngestionCounts(t *testing.T, caller ingestionCaller, want ingestionCounts) {
	t.Helper()
	var got ingestionCounts
	err := testPool.QueryRow(t.Context(), `WITH ops AS (SELECT id FROM ai_gateway_operation WHERE user_id=$1)
SELECT (SELECT count(*) FROM ops),
       (SELECT count(*) FROM ai_gateway_attempt WHERE operation_id IN (SELECT id FROM ops)),
       (SELECT count(*) FROM ai_gateway_measurement WHERE operation_id IN (SELECT id FROM ops)),
       (SELECT count(*) FROM ai_gateway_usage_log WHERE user_id=$1)`, caller.id).
		Scan(&got.operations, &got.attempts, &got.snapshots, &got.legacy)
	ingestionNoError(t, err)
	ingestionEqual(t, "ledger row counts", want, got)
}

type ingestionOutcome struct {
	status, delivery string
	service, action  string
	code, route      int
}

func assertIngestionOutcome(t *testing.T, caller ingestionCaller, id string, want ingestionOutcome) {
	t.Helper()
	if id == "" {
		t.Fatal("missing operation ID")
	}
	var got ingestionOutcome
	var linked, finalized bool
	err := testPool.QueryRow(t.Context(), `SELECT o.status,o.delivery,o.service_type,o.action,o.status_code,
       coalesce(o.selected_route,0),l.id IS NOT NULL,o.finished_at IS NOT NULL
FROM ai_gateway_operation o LEFT JOIN ai_gateway_usage_log l
  ON l.id=o.legacy_log_id AND l.user_id=o.user_id AND l.service_type=o.service_type AND l.status_code=o.status_code
WHERE o.id=$1 AND o.user_id=$2`, id, caller.id).
		Scan(&got.status, &got.delivery, &got.service, &got.action, &got.code, &got.route, &linked, &finalized)
	ingestionNoError(t, err)
	ingestionEqual(t, "operation outcome", want, got)
	if !linked || !finalized {
		t.Fatalf("operation legacy row linked = %t, finalized = %t", linked, finalized)
	}
}

type ingestionSnapshot struct {
	quality                   string
	input, output, total      *int64
	cacheRead, calls, results *int64
	toolCalls                 *int64
}

type ingestionAttempt struct {
	route                      int
	provider, protocol, status string
	code                       int
	snapshot                   ingestionSnapshot
}

func assertIngestionSnapshots(t *testing.T, id string, user ingestionSnapshot, attempts ...ingestionAttempt) {
	t.Helper()
	var got ingestionSnapshot
	err := testPool.QueryRow(t.Context(), `SELECT quality,input_tokens,output_tokens,total_tokens,cache_read_tokens,search_calls,result_count,tool_search_calls
FROM ai_gateway_measurement WHERE operation_id=$1 AND subject_id=$1 AND revision=1`, id).
		Scan(&got.quality, &got.input, &got.output, &got.total, &got.cacheRead, &got.calls, &got.results, &got.toolCalls)
	ingestionNoError(t, err)
	ingestionEqual(t, "user measurement", user, got)

	rows, err := testPool.Query(t.Context(), `SELECT a.route_no,a.provider,a.protocol,a.status,coalesce(a.status_code,0),a.finished_at IS NOT NULL,
       m.quality,m.input_tokens,m.output_tokens,m.total_tokens,m.cache_read_tokens,m.search_calls,m.result_count,m.tool_search_calls
FROM ai_gateway_attempt a LEFT JOIN ai_gateway_measurement m ON m.operation_id=a.operation_id AND m.subject_id=a.id AND m.revision=1
WHERE a.operation_id=$1 ORDER BY a.route_no`, id)
	ingestionNoError(t, err)
	defer rows.Close()
	var recorded []ingestionAttempt
	for rows.Next() {
		var attempt ingestionAttempt
		var finalized bool
		m := &attempt.snapshot
		ingestionNoError(t, rows.Scan(&attempt.route, &attempt.provider, &attempt.protocol, &attempt.status, &attempt.code, &finalized,
			&m.quality, &m.input, &m.output, &m.total, &m.cacheRead, &m.calls, &m.results, &m.toolCalls))
		if !finalized {
			t.Fatalf("attempt for route %d was not finalized", attempt.route)
		}
		recorded = append(recorded, attempt)
	}
	ingestionNoError(t, rows.Err())
	ingestionEqual(t, "provider attempts and measurements", attempts, recorded)
}

func assertIngestionPrivacy(t *testing.T, caller ingestionCaller, rec *httptest.ResponseRecorder, extra ...string) {
	t.Helper()
	var stored string
	var digests [][]byte
	err := testPool.QueryRow(t.Context(), `WITH ops AS (SELECT * FROM ai_gateway_operation WHERE user_id=$1),
  attempts AS (SELECT * FROM ai_gateway_attempt WHERE operation_id IN (SELECT id FROM ops)),
  snapshots AS (SELECT * FROM ai_gateway_measurement WHERE operation_id IN (SELECT id FROM ops))
SELECT concat((SELECT jsonb_agg(to_jsonb(ops)) FROM ops), (SELECT jsonb_agg(to_jsonb(attempts)) FROM attempts),
              (SELECT jsonb_agg(to_jsonb(snapshots)) FROM snapshots),
              (SELECT jsonb_agg(to_jsonb(l)) FROM ai_gateway_usage_log l WHERE l.user_id=$1)),
       ARRAY(SELECT key_digest FROM ops WHERE key_digest IS NOT NULL
             UNION ALL SELECT payload_digest FROM ops WHERE payload_digest IS NOT NULL
             UNION ALL SELECT receipt_digest FROM attempts WHERE receipt_digest IS NOT NULL)`, caller.id).Scan(&stored, &digests)
	ingestionNoError(t, err)
	for _, private := range append([]string{ingestionPrompt, ingestionReply, ingestionReceipt}, extra...) {
		if strings.Contains(stored, private) {
			t.Error("usage ledger contains synthetic private content")
		}
	}
	response := fmt.Sprint(rec.Header()) + rec.Body.String()
	for _, private := range []string{ingestionSecret, ingestionNewSecret, ingestionProvider, ingestionRequestKey, caller.pat} {
		if strings.Contains(stored, private) || strings.Contains(response, private) {
			t.Error("usage ledger or response contains a credential or raw key")
		}
	}
	for _, digest := range digests {
		ingestionEqual(t, "digest size", sha256.Size, len(digest))
		if strings.Contains(response, hex.EncodeToString(digest)) || strings.Contains(response, base64.StdEncoding.EncodeToString(digest)) {
			t.Error("response exposes a digest")
		}
	}
}

func assertIngestionUpstreamHeaders(t *testing.T, r *http.Request) {
	t.Helper()
	for _, header := range []string{"Idempotency-Key", ingestionContext, gatewayTaskHeader, "X-Workspace-ID", "X-BayClaw-Operation-ID", "X-BayClaw-Scene", "X-User-ID", "Cookie"} {
		if r.Header.Get(header) != "" {
			t.Errorf("forwarded internal header %s", header)
		}
	}
	if r.Header.Get("Authorization") != "Bearer "+ingestionProvider {
		t.Error("provider did not receive its configured authentication")
	}
}

func TestGatewayIngestionConcurrentReceipts(t *testing.T) {
	caller := newIngestionCaller(t)
	other := newIngestionCaller(t)
	var calls atomic.Int32
	entered, release := make(chan struct{}), make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		assertIngestionUpstreamHeaders(t, r)
		if calls.Add(1) == 1 {
			close(entered)
		}
		select {
		case <-release:
		case <-r.Context().Done():
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("X-Request-ID", ingestionReceipt)
		// Provider headers must never replace the gateway-issued receipt.
		w.Header().Set("X-BayClaw-Operation-ID", "provider-overrides-operation")
		w.Header().Set("Idempotency-Key", ingestionRequestKey)
		w.Header().Set(ingestionContext, ingestionSecret)
		_, _ = io.WriteString(w, ingestionEmbedReply)
	}))
	defer upstream.Close()
	cfg := ingestionConfig(upstream.URL)
	cfg.DefaultDailyTokens = 7
	_, first := withAIGatewayService(t, cfg)
	_, second := withAIGatewayService(t, cfg)

	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	var requests sync.WaitGroup
	defer func() {
		cancel()
		requests.Wait()
	}()
	responses := make(chan *httptest.ResponseRecorder, 4)
	for _, router := range []http.Handler{first, second, first, second} {
		requests.Go(func() {
			responses <- serveIngestion(router, caller.request(ctx, ingestionEmbedding, ingestionEmbedBody, ingestionRequestKey))
		})
	}
	select {
	case <-entered:
	case <-ctx.Done():
		t.Fatal("no provider request reached the in-flight barrier")
	}
	var pendingID string
	for range 3 {
		select {
		case rec := <-responses:
			id := assertIngestionStatus(t, rec, http.StatusConflict, "operation_in_progress")
			if id == "" {
				t.Fatal("in-flight response omitted its operation ID")
			}
			if pendingID != "" {
				ingestionEqual(t, "in-flight receipt", pendingID, id)
			}
			pendingID = id
		case <-ctx.Done():
			t.Fatal("duplicate calls did not return while the provider was blocked")
		}
	}
	assertIngestionCounts(t, caller, ingestionCounts{1, 1, 0, 0})
	close(release)
	var completed *httptest.ResponseRecorder
	select {
	case completed = <-responses:
	case <-ctx.Done():
		t.Fatal("original call did not finish after provider release")
	}
	ingestionEqual(t, "original receipt", pendingID, assertIngestionStatus(t, completed, http.StatusOK, ""))
	ingestionEqual(t, "embedding response body", ingestionEmbedReply, completed.Body.String())
	assertIngestionOutcome(t, caller, pendingID, ingestionOutcome{"completed", "complete", "embedding", "embeddings", 200, 1})
	embedding := ingestionSnapshot{quality: "reported", input: aimeter.Count(7), total: aimeter.Count(7)}
	assertIngestionSnapshots(t, pendingID, embedding, ingestionAttempt{1, "example", "embeddings", "completed", 200, embedding})
	var receiptDigest []byte
	ingestionNoError(t, testPool.QueryRow(t.Context(), `SELECT receipt_digest FROM ai_gateway_attempt WHERE operation_id=$1`, pendingID).Scan(&receiptDigest))
	wantDigest := sha256.Sum256([]byte(ingestionReceipt))
	ingestionEqual(t, "provider receipt digest", wantDigest[:], receiptDigest)
	ingestionEqual(t, "response usage context", "", completed.Header().Get(ingestionContext))
	ingestionEqual(t, "response idempotency key", "", completed.Header().Get("Idempotency-Key"))
	assertIngestionPrivacy(t, caller, completed, "0.148231")

	call := func(router http.Handler, actor ingestionCaller, body, key string) *httptest.ResponseRecorder {
		return serveIngestion(router, actor.request(t.Context(), ingestionEmbedding, body, key))
	}
	quota := call(second, caller, ingestionEmbedBody, "fresh-key-after-quota")
	ingestionEqual(t, "quota rejection receipt", "", assertIngestionStatus(t, quota, http.StatusTooManyRequests, "quota_exceeded"))
	retry := call(second, caller, ingestionEmbedBody, ingestionRequestKey)
	ingestionEqual(t, "completed retry receipt", pendingID, assertIngestionStatus(t, retry, http.StatusConflict, "operation_finished"))
	if strings.Contains(retry.Body.String(), `"embedding"`) {
		t.Error("receipt replays the provider response body")
	}
	assertIngestionPrivacy(t, caller, retry)
	changed := call(second, caller, `{"input":["changed synthetic text"]}`, ingestionRequestKey)
	ingestionEqual(t, "changed-body receipt", "", assertIngestionStatus(t, changed, http.StatusConflict, "idempotency_conflict"))
	assertIngestionPrivacy(t, caller, changed)

	cfg.Metering.Secret, cfg.Metering.PreviousSecret = ingestionNewSecret, ingestionSecret
	_, rotated := withAIGatewayService(t, cfg)
	rotatedRetry := call(rotated, caller, ingestionEmbedBody, ingestionRequestKey)
	ingestionEqual(t, "rotated retry receipt", pendingID, assertIngestionStatus(t, rotatedRetry, http.StatusConflict, "operation_finished"))
	ingestionEqual(t, "rotated conflict receipt", "", assertIngestionStatus(t, call(rotated, caller, `{"input":["different after rotation"]}`, ingestionRequestKey), http.StatusConflict, "idempotency_conflict"))
	otherID := assertIngestionStatus(t, call(first, other, ingestionEmbedBody, ingestionRequestKey), http.StatusOK, "")
	if otherID == pendingID {
		t.Fatal("the second caller received the first caller's operation ID")
	}
	assertIngestionOutcome(t, other, otherID, ingestionOutcome{"completed", "complete", "embedding", "embeddings", 200, 1})
	ingestionEqual(t, "provider calls", int32(2), calls.Load())
	assertIngestionCounts(t, caller, ingestionCounts{1, 1, 2, 1})
	assertIngestionCounts(t, other, ingestionCounts{1, 1, 2, 1})
}

func TestGatewayIngestionWorkspaceContext(t *testing.T) {
	workspace := dbfx.Workspace(t, "Metered workspace", "metered-"+uuid.NewString())
	otherWorkspace := dbfx.Workspace(t, "Other metered workspace", "metered-"+uuid.NewString())
	caller := newIngestionCaller(t)
	other := newIngestionCaller(t)
	dbfx.Member(t, workspace, caller.id, "member")
	dbfx.Member(t, otherWorkspace, caller.id, "member")
	var calls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		assertIngestionUpstreamHeaders(t, r)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, ingestionEmbedReply)
	}))
	defer upstream.Close()
	cfg := ingestionConfig(upstream.URL)
	cfg.Metering.Secret, cfg.Metering.PreviousSecret = ingestionNewSecret, ingestionSecret
	h, router := withAIGatewayService(t, cfg)
	now := time.Date(2026, time.January, 12, 12, 0, 0, 0, time.UTC)
	h.AIGateway.Now = func() time.Time { return now }
	sign := func(actor ingestionCaller, scope string, expiry time.Time) string {
		proof, err := aimeter.SignProof(ingestionSecret, aimeter.Proof{
			UserID: parseUUID(actor.id), WorkspaceID: parseUUID(scope), Scene: "issue_run", Expires: expiry.Unix(),
		})
		ingestionNoError(t, err)
		return proof
	}
	proof := sign(caller, workspace, now.Add(time.Minute))
	payload, signature, _ := strings.Cut(proof, ".")
	claims, err := base64.RawURLEncoding.DecodeString(payload)
	ingestionNoError(t, err)
	modifiedClaims := strings.ReplaceAll(string(claims), "issue_run", "automation")
	forged := base64.RawURLEncoding.EncodeToString([]byte(modifiedClaims)) + "." + signature
	for _, tc := range []struct {
		name, query, header string
		actor               ingestionCaller
		values              []string
		status              int
		code                string
	}{
		{"unsupported slug header", "", "X-Workspace-Slug", caller, []string{"metered-workspace"}, 400, "invalid_usage_context"},
		{"unsupported query scope", "?workspace_id=" + workspace, "", caller, nil, 400, "invalid_usage_context"},
		{"invalid workspace UUID", "", "X-Workspace-ID", caller, []string{"bad-workspace-id"}, 400, ""},
		{"multiple workspace values", "", "X-Workspace-ID", caller, []string{workspace, otherWorkspace}, 400, "invalid_usage_context"},
		{"missing workspace", "", "X-Workspace-ID", caller, []string{uuid.NewString()}, 403, "workspace_forbidden"},
		{"invalid key", "", "Idempotency-Key", caller, []string{"one,two"}, 400, "invalid_idempotency_key"},
		{"unsigned scene proof", "", ingestionContext, caller, []string{"issue_run"}, 400, "invalid_usage_context"},
		{"tampered proof scene", "", ingestionContext, caller, []string{forged}, 400, "invalid_usage_context"},
		{"proof for another caller", "", ingestionContext, other, []string{proof}, 400, "invalid_usage_context"},
		{"expired proof", "", ingestionContext, caller, []string{sign(caller, workspace, now)}, 400, "invalid_usage_context"},
		{"declared non-member", "", "X-Workspace-ID", other, []string{workspace}, 403, "workspace_forbidden"},
		{"signed non-member", "", ingestionContext, other, []string{sign(other, workspace, now.Add(time.Minute))}, 403, "workspace_forbidden"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := tc.actor.request(t.Context(), ingestionEmbedding+tc.query, ingestionEmbedBody, "")
			for _, value := range tc.values {
				r.Header.Add(tc.header, value)
			}
			ingestionEqual(t, "rejected request receipt", "", assertIngestionStatus(t, serveIngestion(router, r), tc.status, tc.code))
		})
	}
	r := caller.request(t.Context(), ingestionEmbedding, ingestionEmbedBody, "")
	r.Header.Set("X-Workspace-ID", otherWorkspace)
	r.Header.Set(ingestionContext, proof)
	ingestionEqual(t, "conflicting proof and header receipt", "", assertIngestionStatus(t, serveIngestion(router, r), 400, "invalid_usage_context"))
	ingestionEqual(t, "provider calls after rejected requests", int32(0), calls.Load())
	assertIngestionCounts(t, caller, ingestionCounts{})
	assertIngestionCounts(t, other, ingestionCounts{})

	for _, tc := range []struct{ attribution, scene, scope, proof string }{
		{"personal", "unknown", "", ""},
		{"declared", "unknown", workspace, ""},
		{"verified", "issue_run", workspace, proof},
	} {
		t.Run(tc.attribution, func(t *testing.T) {
			r := caller.request(t.Context(), ingestionEmbedding, ingestionEmbedBody, "workspace-context-"+tc.attribution)
			r.Header.Set("X-BayClaw-Scene", "automation")
			r.Header.Set("X-User-ID", other.id)
			r.Header.Set("Cookie", "session=synthetic-ingestion-cookie")
			if tc.scope != "" {
				r.Header.Set("X-Workspace-ID", tc.scope)
			}
			if tc.proof != "" {
				r.Header.Set(ingestionContext, tc.proof)
			}
			rec := serveIngestion(router, r)
			id := assertIngestionStatus(t, rec, http.StatusOK, "")
			var workspaceID pgtype.UUID
			var attribution, scene string
			ingestionNoError(t, testPool.QueryRow(t.Context(), `SELECT workspace_id,attribution,scene FROM ai_gateway_operation WHERE id=$1 AND user_id=$2`, id, caller.id).
				Scan(&workspaceID, &attribution, &scene))
			ingestionEqual(t, "workspace ID", tc.scope, workspaceID.String())
			ingestionEqual(t, "attribution", tc.attribution, attribution)
			ingestionEqual(t, "scene", tc.scene, scene)
			if rec.Header().Get(ingestionContext) != "" || strings.Contains(rec.Body.String(), proof) {
				t.Error("response reflects the usage context proof")
			}
			assertIngestionPrivacy(t, caller, rec, proof)
		})
	}
	changedScope := caller.request(t.Context(), ingestionEmbedding, ingestionEmbedBody, "workspace-context-declared")
	changedScope.Header.Set("X-Workspace-ID", otherWorkspace)
	ingestionEqual(t, "changed-workspace receipt", "", assertIngestionStatus(t, serveIngestion(router, changedScope), 409, "idempotency_conflict"))
	ingestionEqual(t, "provider calls after accepted requests", int32(3), calls.Load())
	assertIngestionCounts(t, caller, ingestionCounts{3, 3, 6, 3})
}

type ingestionShortWriter struct {
	*httptest.ResponseRecorder
	bodySize int
}

func (w ingestionShortWriter) Write(data []byte) (int, error) {
	// Shorten the final write after the gateway has seen the complete JSON evidence.
	if w.Body.Len()+len(data) == w.bodySize {
		data = data[:len(data)/2]
	}
	return w.ResponseRecorder.Write(data)
}

func TestGatewayIngestionResponseEvidence(t *testing.T) {
	chat := ingestionSnapshot{quality: "reported", input: aimeter.Count(9), output: aimeter.Count(4), total: aimeter.Count(13), cacheRead: aimeter.Count(0)}
	partial := chat
	partial.quality = "partial"
	missing := ingestionSnapshot{quality: "missing"}
	unavailable := ingestionSnapshot{quality: "unavailable"}
	for _, tc := range []struct {
		name, path, contentType, body string
		code                          int
		shortWrite                    bool
		outcome                       ingestionOutcome
		user                          ingestionSnapshot
		attempt                       ingestionAttempt
	}{
		{"duplicate final SSE usage", ingestionChat, "text/event-stream", ingestionChatDelta + ingestionChatUsage + ingestionChatUsage + ingestionChatDone, 200, false,
			ingestionOutcome{"completed", "complete", "llm", "chat_completions", 200, 1}, chat, ingestionAttempt{1, "example", "chat_completions", "completed", 200, chat}},
		{"completed SSE without usage", ingestionChat, "text/event-stream", ingestionChatDelta + ingestionChatDone, 200, false,
			ingestionOutcome{"completed", "complete", "llm", "chat_completions", 200, 1}, missing, ingestionAttempt{1, "example", "chat_completions", "completed", 200, missing}},
		{"SSE without terminal event", ingestionChat, "text/event-stream", ingestionChatDelta + ingestionChatUsage, 200, false,
			ingestionOutcome{"interrupted", "interrupted", "llm", "chat_completions", 200, 0}, unavailable, ingestionAttempt{1, "example", "chat_completions", "interrupted", 200, partial}},
		{"upstream non-2xx", ingestionChat, "application/json", `{"error":{"message":"` + ingestionReply + `"}}`, 422, false,
			ingestionOutcome{"failed", "complete", "llm", "chat_completions", 422, 0}, unavailable, ingestionAttempt{1, "example", "chat_completions", "failed", 422, unavailable}},
		{"partial downstream write", ingestionEmbedding, "application/json", ingestionEmbedReply, 200, true,
			ingestionOutcome{"interrupted", "interrupted", "embedding", "embeddings", 200, 0}, unavailable,
			ingestionAttempt{1, "example", "embeddings", "completed", 200, ingestionSnapshot{quality: "reported", input: aimeter.Count(7), total: aimeter.Count(7)}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			caller := newIngestionCaller(t)
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", tc.contentType)
				w.WriteHeader(tc.code)
				if tc.contentType != "text/event-stream" {
					_, _ = io.WriteString(w, tc.body)
					return
				}
				for _, event := range strings.SplitAfter(tc.body, "\n\n") {
					_, _ = io.WriteString(w, event)
					w.(http.Flusher).Flush()
				}
			}))
			defer upstream.Close()
			_, router := withAIGatewayService(t, ingestionConfig(upstream.URL))
			body := ingestionChatBody
			if tc.path == ingestionEmbedding {
				body = ingestionEmbedBody
			}
			rec := httptest.NewRecorder()
			var w http.ResponseWriter = rec
			if tc.shortWrite {
				w = ingestionShortWriter{rec, len(tc.body)}
			}
			router.ServeHTTP(w, caller.request(t.Context(), tc.path, body, ingestionRequestKey))
			id := assertIngestionStatus(t, rec, tc.code, "")
			if tc.shortWrite {
				if rec.Body.Len() == 0 || rec.Body.Len() >= len(tc.body) {
					t.Fatalf("short writer delivered %d of %d bytes", rec.Body.Len(), len(tc.body))
				}
			} else {
				ingestionEqual(t, "response body", tc.body, rec.Body.String())
			}
			assertIngestionOutcome(t, caller, id, tc.outcome)
			assertIngestionSnapshots(t, id, tc.user, tc.attempt)
			assertIngestionCounts(t, caller, ingestionCounts{1, 1, 2, 1})
			assertIngestionPrivacy(t, caller, rec, "0.148231")
		})
	}
}

func TestGatewayIngestionSearchFailover(t *testing.T) {
	caller := newIngestionCaller(t)
	var primary, fallback atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		assertIngestionUpstreamHeaders(t, r)
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/primary":
			primary.Add(1)
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = io.WriteString(w, `{"error":{"message":"`+ingestionReply+`"}}`)
		case "/fallback/v1/responses":
			fallback.Add(1)
			_, _ = io.WriteString(w, `{"id":"`+ingestionReceipt+`","model":"example/search","status":"completed",
"output":[{"type":"web_search_call","id":"synthetic-search-tool-id","action":{"sources":[]}},{"type":"message","content":[{"text":"`+ingestionReply+`"}]}],
"usage":{"input_tokens":14,"output_tokens":6,"total_tokens":20,"web_search_calls":1}}`)
		default:
			t.Errorf("unexpected provider path %q", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer upstream.Close()
	cfg := ingestionConfig(upstream.URL)
	cfg.SearchProvider, cfg.SearchEndpoint, cfg.SearchAPIKey = aigateway.SearchProviderGenericHTTP, upstream.URL+"/primary", ingestionProvider
	cfg.SearchFallbackProvider, cfg.SearchFallbackEndpoint = aigateway.SearchProviderTencentTokenHub, upstream.URL+"/fallback/v1"
	cfg.SearchFallbackAPIKey, cfg.SearchFallbackModel = ingestionProvider, "example/search"
	_, router := withAIGatewayService(t, cfg)
	rec := serveIngestion(router, caller.request(t.Context(), ingestionSearch, `{"query":"`+ingestionPrompt+`","count":2}`, ingestionRequestKey))
	id := assertIngestionStatus(t, rec, http.StatusOK, "")
	if body := rec.Body.String(); !strings.Contains(body, `"count":0`) || !strings.Contains(body, `"results":[]`) ||
		!strings.Contains(body, `"fallbackUsed":true`) || strings.Contains(body, ingestionReply) {
		t.Fatalf("expected a normalized zero-result fallback response, got %s", body)
	}
	assertIngestionOutcome(t, caller, id, ingestionOutcome{"completed", "complete", "search", "web_search", 200, 2})
	assertIngestionSnapshots(t, id, ingestionSnapshot{quality: "reported", calls: aimeter.Count(1), results: aimeter.Count(0)},
		ingestionAttempt{1, aigateway.SearchProviderGenericHTTP, "http-json", "failed", 503, ingestionSnapshot{quality: "unavailable", calls: aimeter.Count(1)}},
		ingestionAttempt{2, aigateway.SearchProviderTencentTokenHub, "responses", "completed", 200,
			ingestionSnapshot{quality: "reported", input: aimeter.Count(14), output: aimeter.Count(6), total: aimeter.Count(20), calls: aimeter.Count(1), toolCalls: aimeter.Count(1)}})
	var searches, tokens int
	ingestionNoError(t, testPool.QueryRow(t.Context(), `SELECT search_count,total_tokens FROM ai_gateway_usage_log WHERE user_id=$1`, caller.id).Scan(&searches, &tokens))
	ingestionEqual(t, "legacy search calls", 1, searches)
	ingestionEqual(t, "legacy search tokens", 0, tokens)
	ingestionEqual(t, "primary upstream calls", int32(1), primary.Load())
	ingestionEqual(t, "fallback upstream calls", int32(1), fallback.Load())
	assertIngestionCounts(t, caller, ingestionCounts{1, 2, 3, 1})
	assertIngestionPrivacy(t, caller, rec, "synthetic-search-tool-id")
}

func TestGatewayIngestionMeteringModes(t *testing.T) {
	caller := newIngestionCaller(t)
	var calls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		assertIngestionUpstreamHeaders(t, r)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, ingestionEmbedReply)
	}))
	defer upstream.Close()
	cfg := ingestionConfig(upstream.URL)
	call := func(router http.Handler, key string) *httptest.ResponseRecorder {
		return serveIngestion(router, caller.request(t.Context(), ingestionEmbedding, ingestionEmbedBody, key))
	}
	_, strict := withAIGatewayService(t, cfg)
	strictID := assertIngestionStatus(t, call(strict, ingestionRequestKey), 200, "")
	if strictID == "" {
		t.Fatal("strict mode omitted its operation ID")
	}

	cfg.Metering.Mode = "observe"
	_, observe := withAIGatewayService(t, cfg)
	observedID := assertIngestionStatus(t, call(observe, ""), 200, "")
	assertIngestionOutcome(t, caller, observedID, ingestionOutcome{"completed", "complete", "embedding", "embeddings", 200, 1})
	ingestionEqual(t, "observe retry receipt", strictID, assertIngestionStatus(t, call(observe, ingestionRequestKey), 409, "operation_finished"))
	ingestionEqual(t, "observe rejection receipt", "", assertIngestionStatus(t, call(observe, "new-observe-key"), 503, "metering_unavailable"))
	assertIngestionCounts(t, caller, ingestionCounts{2, 2, 4, 2})

	cfg.Metering.Mode = "off"
	_, off := withAIGatewayService(t, cfg)
	for range 2 {
		ingestionEqual(t, "off-mode receipt", "", assertIngestionStatus(t, call(off, "off-mode-key"), 200, ""))
	}
	assertIngestionCounts(t, caller, ingestionCounts{2, 2, 4, 4})
	ingestionEqual(t, "provider calls across metering modes", int32(4), calls.Load())
}
