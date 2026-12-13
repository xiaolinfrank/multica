package aigateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/service/aimeter"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func TestSearchMeteringProviderEvidence(t *testing.T) {
	for _, tc := range []struct {
		provider, protocol, body, quality, receipt string
	}{
		{SearchProviderMagpie, "mcp", `{"id":1,"result":{"content":[]}}`, "unavailable", ""},
		{SearchProviderAliyunOpenSearch, "http-json", `{"request_id":"ali-receipt","result":{"search_result":[]}}`, "unavailable", "ali-receipt"},
		{SearchProviderGenericHTTP, "http-json", `[]`, "unavailable", ""},
		{SearchProviderTavily, "http-json", `{"request_id":"tavily-receipt","results":[],"usage":{"credits":0.125}}`, "reported", "tavily-receipt"},
		{SearchProviderTencentTokenHub, "responses", `{"id":"response-receipt","model":"actual-model","status":"completed",` +
			`"usage":{"input_tokens":7,"output_tokens":3,"total_tokens":10},` +
			`"output":[{"type":"web_search_call","id":"call-a"},{"type":"web_search_call","id":"call-a"},{"type":"web_search_call","id":"call-b"}]}`, "derived", "response-receipt"},
	} {
		t.Run(tc.provider, func(t *testing.T) {
			store := &searchMeterStore{t: t}
			client := NewSearchClient(Config{SearchProvider: tc.provider, SearchEndpoint: "https://example.test", SearchAPIKey: "fixture", SearchModel: "configured-model"},
				&http.Client{Transport: searchMeterTransport(func(req *http.Request) (*http.Response, error) {
					if len(store.routes) != 1 {
						t.Fatalf("expected an attempt before dispatch, got %v", store.routes)
					}
					return searchMeterReply(http.StatusAccepted, tc.body), nil
				})})
			resp, err := client.Search(store.operationContext(), SearchRequest{Query: "synthetic search query"})
			if err != nil || resp.Count != 0 || resp.Route != "primary" || resp.UpstreamProvider != tc.provider {
				t.Fatalf("response = %+v, error = %v", resp, err)
			}
			if got, want := store.routes[0], (aimeter.Route{Number: 1, Provider: tc.provider, Protocol: tc.protocol, Model: "configured-model"}); got != want {
				t.Fatalf("route = %+v, want %+v", got, want)
			}
			got := store.onlyResult()
			if got.Status != "completed" || got.Code != http.StatusAccepted || got.Values.Quality != tc.quality ||
				!bytes.Equal(got.ReceiptDigest, aimeter.ReceiptDigest(tc.receipt)) || got.Values.ResultCount != nil {
				t.Fatalf("attempt result = %+v", got)
			}
			assertSearchMeterCount(t, got.Values.SearchCalls, 1)
			if tc.provider == SearchProviderTencentTokenHub {
				assertSearchMeterCount(t, got.Values.ToolSearchCalls, 2)
				assertSearchMeterCount(t, got.Values.InputTokens, 7)
				assertSearchMeterCount(t, got.Values.OutputTokens, 3)
				assertSearchMeterCount(t, got.Values.TotalTokens, 10)
				if got.Model != "actual-model" || resp.UpstreamModel != "actual-model" {
					t.Fatalf("attempt model = %q, selected model = %q", got.Model, resp.UpstreamModel)
				}
			} else if got.Values.TotalTokens != nil || got.Values.ToolSearchCalls != nil || resp.UpstreamModel != "configured-model" {
				t.Fatalf("unexpected usage or model: %+v, %q", got.Values, resp.UpstreamModel)
			}
			if tc.provider == SearchProviderTavily && (got.Values.ProviderAmount != "0.125" || got.Values.ProviderUnit != "tavily_credit") {
				t.Fatalf("credit evidence = %+v", got.Values)
			}
			public, err := json.Marshal(resp)
			if err != nil || strings.Contains(string(public), "-model") {
				t.Fatalf("public response = %s, error = %v", public, err)
			}
		})
	}
}

func TestSearchMeteringFallback(t *testing.T) {
	for _, tc := range []struct {
		name            string
		failedStart     int
		fallbackStatus  int
		wantError       string
		wantDispatches  int
		wantRouteStarts int
	}{
		{"fallback succeeds", 0, http.StatusOK, "", 2, 2},
		{"both fail", 0, http.StatusUnauthorized, "search_fallback_failed", 2, 2},
		{"primary metering fails", 1, http.StatusOK, "metering_unavailable", 0, 1},
		{"fallback metering fails", 2, http.StatusOK, "metering_unavailable", 1, 2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			store := &searchMeterStore{t: t, failedStart: tc.failedStart}
			dispatches := 0
			client := NewSearchClient(Config{
				SearchProvider: SearchProviderMagpie, SearchEndpoint: "https://primary.example.test",
				SearchFallbackProvider: SearchProviderGenericHTTP, SearchFallbackEndpoint: "https://fallback.example.test",
			}, &http.Client{Transport: searchMeterTransport(func(req *http.Request) (*http.Response, error) {
				dispatches++
				if len(store.routes) != dispatches || len(store.results) != dispatches-1 {
					t.Fatalf("dispatch %d with %d routes started and %d finished", dispatches, len(store.routes), len(store.results))
				}
				if req.URL.Host == "primary.example.test" {
					resp := searchMeterReply(http.StatusOK, `{"id":1,"result":{"isError":true,"content":[{"text":"synthetic failure"}]}}`)
					resp.Header.Set("X-Request-ID", "fixture-receipt")
					return resp, nil
				}
				return searchMeterReply(tc.fallbackStatus, `[]`), nil
			})})
			resp, err := client.Search(store.operationContext(), SearchRequest{Query: "fixture"})
			if tc.wantError == "" {
				if err != nil || resp.Route != "fallback" || !resp.FallbackUsed || resp.UpstreamProvider != SearchProviderGenericHTTP {
					t.Fatalf("response = %+v, error = %v", resp, err)
				}
			} else {
				var searchErr *SearchError
				if !errors.As(err, &searchErr) || searchErr.Code != tc.wantError ||
					(tc.failedStart > 0 && searchErr.StatusCode != http.StatusServiceUnavailable) {
					t.Fatalf("search error = %v, want %s", err, tc.wantError)
				}
			}
			if dispatches != tc.wantDispatches || len(store.results) != dispatches || len(store.routes) != tc.wantRouteStarts {
				t.Fatalf("dispatches = %d, attempts = %+v, finished = %+v", dispatches, store.routes, store.results)
			}
			for i, route := range store.routes {
				if route.Number != i+1 || route.Part != 0 {
					t.Fatalf("unexpected route %+v", route)
				}
			}
			if dispatches >= 1 {
				got := store.results[0]
				if got.Status != "failed" || got.Code != http.StatusOK || !bytes.Equal(got.ReceiptDigest, aimeter.ReceiptDigest("fixture-receipt")) {
					t.Fatalf("primary attempt = %+v", got)
				}
				assertSearchMeterCount(t, got.Values.SearchCalls, 1)
			}
			if dispatches == 2 {
				got := store.results[1]
				wantStatus := "completed"
				if tc.wantError != "" {
					wantStatus = "failed"
				}
				if got.Code != tc.fallbackStatus || got.Status != wantStatus {
					t.Fatalf("fallback attempt = %+v", got)
				}
				assertSearchMeterCount(t, got.Values.SearchCalls, 1)
			}
		})
	}
}

func TestSearchMeteringCancellation(t *testing.T) {
	store := &searchMeterStore{t: t}
	ctx, cancel := context.WithCancel(store.operationContext())
	defer cancel()
	client := NewSearchClient(Config{SearchProvider: SearchProviderGenericHTTP, SearchEndpoint: "https://example.test"},
		&http.Client{Transport: searchMeterTransport(func(req *http.Request) (*http.Response, error) {
			cancel()
			return nil, req.Context().Err()
		})})
	_, err := client.Search(ctx, SearchRequest{Query: "fixture"})
	var searchErr *SearchError
	if !errors.As(err, &searchErr) || searchErr.Code != "search_upstream_timeout" {
		t.Fatalf("search error = %v", err)
	}
	got := store.onlyResult()
	if got.Status != "interrupted" || got.Code != 0 {
		t.Fatalf("cancelled attempt = %+v", got)
	}
	assertSearchMeterCount(t, got.Values.SearchCalls, 1)
}

func TestSearchTokenHubInterruptedReply(t *testing.T) {
	store := &searchMeterStore{t: t}
	client := NewSearchClient(Config{SearchProvider: SearchProviderTencentTokenHub, SearchEndpoint: "https://example.test", SearchAPIKey: "fixture"},
		&http.Client{Transport: searchMeterTransport(func(*http.Request) (*http.Response, error) {
			return searchMeterReply(http.StatusOK, `{"status":"cancelled","usage":{"input_tokens":7}}`), nil
		})})
	_, err := client.Search(store.operationContext(), SearchRequest{Query: "fixture"})
	var searchErr *SearchError
	if !errors.As(err, &searchErr) || searchErr.Code != "search_upstream_invalid" {
		t.Fatalf("search error = %v", err)
	}
	got := store.onlyResult()
	if got.Status != "interrupted" || got.Code != http.StatusOK || got.Values.Quality != "partial" || got.Values.OutputTokens != nil {
		t.Fatalf("interrupted attempt = %+v", got)
	}
	assertSearchMeterCount(t, got.Values.InputTokens, 7)
}

func TestSearchMeteringSkipsUnsentRequests(t *testing.T) {
	for _, tc := range []struct {
		name string
		cfg  Config
		req  SearchRequest
	}{
		{"disabled", Config{}, SearchRequest{Query: "fixture"}},
		{"invalid input", Config{SearchProvider: SearchProviderGenericHTTP, SearchEndpoint: "https://example.test"}, SearchRequest{}},
		{"invalid endpoint", Config{SearchProvider: SearchProviderGenericHTTP, SearchEndpoint: "://"}, SearchRequest{Query: "fixture"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			store := &searchMeterStore{t: t}
			client := NewSearchClient(tc.cfg, &http.Client{Transport: searchMeterTransport(func(*http.Request) (*http.Response, error) {
				t.Fatal("unexpected dispatch")
				return nil, nil
			})})
			if _, err := client.Search(store.operationContext(), tc.req); err == nil || len(store.routes) != 0 {
				t.Fatalf("error = %v, attempts = %+v", err, store.routes)
			}
		})
	}
}

func TestSearchTavilyCreditValidation(t *testing.T) {
	for _, tc := range []struct{ evidence, quality, amount string }{
		{`{}`, "missing", ""},
		{`{"credits":null}`, "missing", ""},
		{`{"credits":0}`, "reported", "0"},
		{`{"credits":"0.125"}`, "reported", "0.125"},
		{`{"credits":1e-9}`, "reported", "1e-9"},
		{`{"credits":1e999}`, "partial", ""},
		{`{"credits":-1}`, "partial", ""},
		{`{"credits":"NaN"}`, "partial", ""},
		{`{"credits":true}`, "partial", ""},
	} {
		t.Run(tc.evidence, func(t *testing.T) {
			values := aimeter.Values{Quality: "missing"}
			captureTavilyCredits(json.RawMessage(tc.evidence), &values)
			if values.Quality != tc.quality || values.ProviderAmount != tc.amount || (tc.amount == "") != (values.ProviderUnit == "") {
				t.Fatalf("credit evidence = %+v, want %s %q", values, tc.quality, tc.amount)
			}
		})
	}
}

func assertSearchMeterCount(t *testing.T, got *int64, want int64) {
	t.Helper()
	if got == nil {
		t.Fatalf("counter missing, want %d", want)
	}
	if *got != want {
		t.Fatalf("counter = %d, want %d", *got, want)
	}
}

type searchMeterTransport func(*http.Request) (*http.Response, error)

func (f searchMeterTransport) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

func searchMeterReply(code int, body string) *http.Response {
	return &http.Response{StatusCode: code, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(body))}
}

// The in-memory recorder exercises the real attempt lifecycle without a database.
type searchMeterStore struct {
	db.DBTX
	t           *testing.T
	failedStart int
	routes      []aimeter.Route
	results     []aimeter.Result
}

func (s *searchMeterStore) operationContext() context.Context {
	s.t.Helper()
	ctx := context.Background()
	op, _, err := (aimeter.Store{DBTX: s, Tx: s}).Start(ctx, aimeter.Request{Strict: true, AcceptedAt: time.Now()})
	if err != nil {
		s.t.Fatal(err)
	}
	return op.Context(ctx)
}

func (s *searchMeterStore) onlyResult() aimeter.Result {
	s.t.Helper()
	if len(s.results) != 1 {
		s.t.Fatalf("finished attempts = %+v", s.results)
	}
	return s.results[0]
}

type searchMeterRow func(...any) error

func (r searchMeterRow) Scan(dest ...any) error { return r(dest...) }

func (s *searchMeterStore) QueryRow(_ context.Context, sql string, args ...any) pgx.Row {
	return searchMeterRow(func(dest ...any) error {
		var id byte
		switch {
		case strings.Contains(sql, "INSERT INTO ai_gateway_operation"):
			id = 1
		case strings.Contains(sql, "INSERT INTO ai_gateway_attempt"):
			route := aimeter.Route{Number: args[1].(int), Part: args[2].(int), Provider: args[3].(string), Protocol: args[4].(string), Model: args[5].(string)}
			s.routes = append(s.routes, route)
			if route.Number == s.failedStart {
				return errors.New("synthetic attempt insert failure")
			}
			id = byte(route.Number + 1)
		default:
			s.t.Fatalf("unexpected query: %s", sql)
		}
		*dest[0].(*pgtype.UUID) = pgtype.UUID{Bytes: [16]byte{id}, Valid: true}
		return nil
	})
}

func (s *searchMeterStore) Begin(ctx context.Context) (pgx.Tx, error) {
	if err := ctx.Err(); err != nil {
		s.t.Fatalf("attempt finalization context = %v", err)
	}
	return &searchMeterTx{store: s}, nil
}

type searchMeterTx struct {
	pgx.Tx
	store  *searchMeterStore
	result aimeter.Result
}

func (tx *searchMeterTx) Exec(_ context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	switch {
	case strings.Contains(sql, "UPDATE ai_gateway_attempt"):
		tx.result.Status, tx.result.Code, tx.result.Model = args[1].(string), args[2].(int), args[3].(string)
		tx.result.ReceiptDigest = args[5].([]byte)
	case strings.Contains(sql, "INSERT INTO ai_gateway_usage_day"):
		if id, ok := args[0].(pgtype.UUID); !ok || id.Bytes[0] != 1 {
			tx.store.t.Fatal("invalidated the wrong usage day")
		}
	case strings.Contains(sql, "INSERT INTO ai_gateway_measurement"):
		tx.result.Values = aimeter.Values{Quality: args[4].(string), InputTokens: args[7].(*int64), OutputTokens: args[8].(*int64),
			TotalTokens: args[9].(*int64), SearchCalls: args[13].(*int64), ResultCount: args[14].(*int64), ToolSearchCalls: args[15].(*int64),
			ProviderUnit: args[20].(string), ProviderAmount: args[21].(string)}
	default:
		tx.store.t.Fatalf("unexpected statement: %s", sql)
	}
	return pgconn.NewCommandTag("UPDATE 1"), nil
}

func (tx *searchMeterTx) Commit(context.Context) error {
	tx.store.results = append(tx.store.results, tx.result)
	return nil
}

func (tx *searchMeterTx) Rollback(context.Context) error { return nil }
