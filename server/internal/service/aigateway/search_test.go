package aigateway

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"
)

func TestSearchClientTokenHub(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/v1/responses" || r.Header.Get("Authorization") != "Bearer tokenhub-test-key" {
			t.Errorf("unexpected TokenHub request: %s %s", r.Method, r.URL.Path)
		}
		var req struct {
			Model        string              `json:"model"`
			Input        string              `json:"input"`
			Instructions string              `json:"instructions"`
			Tools        []map[string]string `json:"tools"`
			Include      []string            `json:"include"`
			Reasoning    map[string]string   `json:"reasoning"`
			MaxOutput    int                 `json:"max_output_tokens"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.Model != DefaultTokenHubSearchModel || req.Input != "测试 query" ||
			!strings.Contains(req.Instructions, "up to 5") || len(req.Tools) != 1 || req.Tools[0]["type"] != "web_search" ||
			len(req.Include) != 1 || req.Include[0] != "web_search_call.action.sources" || req.Reasoning["effort"] != "low" || req.MaxOutput != 1200 {
			t.Errorf("unexpected Responses payload: %+v (%v)", req, err)
		}
		fmt.Fprint(w, `{"output":[
			{"type":"web_search_call","action":{"sources":[{"url":"https://example.test/cn","title":"Duplicate","snippet":"duplicate"},{"url":"https://example.test/source","title":"Source","text":"Source text"},{"url":"file:///invalid"}]}},
			{"type":"message","content":[
				{"text":"Opening line\n中文 引文 [1]\nEnglish citation [2]","annotations":[{"type":"url_citation","url":"https://example.test/cn#ref","title":"中文","index":1},{"type":"url_citation","url":"https://example.test/en","title":"English","index":2}]},
				{"text":"[Markdown](https://example.test/link)","annotations":[{"title":"Missing URL"}]}]}]}`)
	}))
	defer upstream.Close()
	client := NewSearchClient(Config{SearchProvider: SearchProviderTencentTokenHub, SearchEndpoint: upstream.URL + "/v1/", SearchAPIKey: "tokenhub-test-key"}, upstream.Client())
	result, err := client.Search(t.Context(), SearchRequest{Query: "测试 query"})
	if err != nil || result.Count != 4 || result.Route != "primary" || result.UpstreamProvider != SearchProviderTencentTokenHub {
		t.Fatalf("unexpected response: %+v, %v", result, err)
	}
	for i, want := range []SearchResultItem{
		{Title: "中文", URL: "https://example.test/cn", Snippet: "中文 引文", SiteName: "example.test"},
		{Title: "English", URL: "https://example.test/en", Snippet: "English citation", SiteName: "example.test"},
		{Title: "Markdown", URL: "https://example.test/link", SiteName: "example.test"},
		{Title: "Source", URL: "https://example.test/source", Snippet: "Source text", SiteName: "example.test"},
	} {
		if got := result.Results[i]; got != want {
			t.Errorf("result %d: got %+v, want %+v", i, got, want)
		}
	}
}

func TestTokenHubCitationSnippetOffsets(t *testing.T) {
	const text = "Opening line\n中文 引文 [4]\nThird line"
	for _, test := range []struct {
		start, end int
		want       string
	}{
		{len("Opening line\n") + 1, 999999, "中文 引文"},
		{-888, -20, "Opening line"},
		{999, 99999, "Opening line"},
		{20, 13, "Opening line"},
	} {
		if got := tokenHubCitationSnippet(text, tokenHubCitation{Start: test.start, End: test.end}); got != test.want || !utf8.ValidString(got) {
			t.Errorf("offsets %d:%d: got %q, want %q", test.start, test.end, got, test.want)
		}
	}
}

func TestSearchClientTokenHubFailures(t *testing.T) {
	for _, test := range []struct{ reply, code string }{
		{`{"error":{"code":"invalid_key","message":"Invalid API key: private provider detail"}}`, "search_upstream_auth"},
		{`{"error":{"code":429,"message":"Rate limit exceeded"}}`, "search_upstream_quota"},
		{`{"error":{"message":"private provider detail"}}`, "search_upstream_error"},
		{`{"output":null}`, "search_upstream_invalid"},
	} {
		t.Run(test.code, func(t *testing.T) {
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				fmt.Fprint(w, test.reply)
			}))
			defer upstream.Close()
			client := NewSearchClient(Config{SearchProvider: SearchProviderTencentTokenHub, SearchEndpoint: upstream.URL, SearchAPIKey: "fixture"}, upstream.Client())
			_, err := client.Search(t.Context(), SearchRequest{Query: "sample"})
			var searchErr *SearchError
			if !errors.As(err, &searchErr) || searchErr.Code != test.code || strings.Contains(searchErr.Message, "private provider detail") {
				t.Fatalf("unexpected search error: %v", err)
			}
		})
	}
	client := NewSearchClient(Config{SearchProvider: SearchProviderTencentTokenHub, LLMAPIKey: "fixture"}, nil)
	_, err := client.Search(t.Context(), SearchRequest{Query: "sample"})
	var searchErr *SearchError
	if !errors.As(err, &searchErr) || searchErr.Code != "search_not_configured" {
		t.Fatalf("unexpected missing-key error: %v", err)
	}
}

func TestSearchClientMagpieFallbackToTokenHub(t *testing.T) {
	var magpieCalls, tokenHubCalls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/magpie":
			magpieCalls.Add(1)
			if r.Header.Get("Authorization") != "Bearer magpie-fixture-key" {
				t.Error("unexpected Magpie credentials")
			}
			w.WriteHeader(http.StatusBadGateway)
		case "/v1/responses":
			tokenHubCalls.Add(1)
			var body map[string]any
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body["model"] != "fallback-test-model" || r.Header.Get("Authorization") != "Bearer fallback-fixture-key" {
				t.Error("fallback did not use its own model and credentials")
			}
			fmt.Fprint(w, `{"output":[{"type":"web_search_call","action":{"sources":[{"title":"Fallback hit","url":"https://example.test","snippet":"A source"}]}}]}`)
		default:
			t.Errorf("unexpected path: %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer upstream.Close()
	client := NewSearchClient(Config{
		SearchProvider: SearchProviderMagpie, SearchEndpoint: upstream.URL + "/magpie", SearchModel: "primary-test-model", LLMAPIKey: "magpie-fixture-key",
		SearchFallbackProvider: SearchProviderTencentTokenHub, SearchFallbackEndpoint: upstream.URL + "/v1", SearchFallbackModel: "fallback-test-model", SearchFallbackAPIKey: "fallback-fixture-key",
	}, upstream.Client())
	result, err := client.Search(t.Context(), SearchRequest{Query: "sample", Count: 1})
	if err != nil || result.Count != 1 || result.Results[0].Snippet != "A source" || !result.FallbackUsed || result.Route != "fallback" ||
		result.UpstreamProvider != SearchProviderTencentTokenHub || magpieCalls.Load() != 1 || tokenHubCalls.Load() != 1 {
		t.Fatalf("unexpected fallback response: %+v, %v", result, err)
	}
}

func TestSearchClient_AliyunOpenSearchNormalization(t *testing.T) {
	var gotPath, gotAuth string
	var gotBody map[string]any

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		gotAuth = r.Header.Get("Authorization")
		if err := json.NewDecoder(r.Body).Decode(&gotBody); err != nil {
			t.Errorf("decode request: %v", err)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"request_id": "req-1",
			"result": {
				"search_result": [
					{
						"title": "  Result One  ",
						"link": "https://docs.example.org/a#section",
						"summary": "Summary one",
						"host_name": "docs.example.org",
						"publish_time": "2026-12-01"
					},
					{
						"title": "Duplicate URL",
						"link": "https://docs.example.org/a#other",
						"summary": "Should be deduplicated"
					},
					{
						"title": "Bad scheme",
						"link": "javascript:alert(1)",
						"summary": "Should be dropped"
					},
					{
						"title": "Result Two",
						"url": "http://news.example.org/b",
						"snippet": "Snippet two",
						"timestamp": 1765000000
					}
				]
			}
		}`))
	}))
	defer srv.Close()

	client := NewSearchClient(Config{
		Enabled:           true,
		SearchProvider:    SearchProviderAliyunOpenSearch,
		SearchEndpoint:    srv.URL,
		SearchAPIKey:      "test-secret-key",
		SearchWorkspace:   "default",
		SearchServiceID:   "ops-web-search-001",
		SearchContentType: "summary",
		SearchWay:         "pro",
	}, srv.Client())

	resp, err := client.Search(context.Background(), SearchRequest{Query: "golang streaming", Count: 5})
	if err != nil {
		t.Fatalf("Search error: %v", err)
	}
	if gotPath != "/v3/openapi/workspaces/default/web-search/ops-web-search-001" {
		t.Fatalf("path = %q", gotPath)
	}
	if gotAuth != "Bearer test-secret-key" {
		t.Fatalf("Authorization = %q", gotAuth)
	}
	if gotBody["query"] != "golang streaming" || gotBody["way"] != "pro" || gotBody["content_type"] != "summary" {
		t.Fatalf("unexpected upstream body: %+v", gotBody)
	}
	if resp.Provider != "managed" || resp.Count != 2 || len(resp.Results) != 2 {
		t.Fatalf("unexpected normalized response: %+v", resp)
	}
	if resp.Results[0].URL != "https://docs.example.org/a" || resp.Results[0].Title != "Result One" || resp.Results[0].SiteName != "docs.example.org" {
		t.Fatalf("unexpected first result: %+v", resp.Results[0])
	}
	if resp.Results[1].URL != "http://news.example.org/b" || resp.Results[1].SiteName != "news.example.org" || resp.Results[1].Published == "" {
		t.Fatalf("unexpected second result: %+v", resp.Results[1])
	}
}

func TestSearchClient_TavilyNormalizationAndErrors(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		if body["query"] == "trigger-500" {
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(`{"detail":"upstream down"}`))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"results": [
				{
					"title": "` + strings.Repeat("T", 600) + `",
					"url": "https://tavily.example.org/item1",
					"content": "Concise answer body",
					"published_date": "2026-12-05"
				},
				{
					"title": "Second",
					"url": "https://tavily.example.org/item2",
					"content": "Second body"
				}
			]
		}`))
	}))
	defer srv.Close()

	client := NewSearchClient(Config{
		Enabled:        true,
		SearchProvider: SearchProviderTavily,
		SearchEndpoint: srv.URL,
		SearchAPIKey:   "tvly-test",
	}, srv.Client())

	resp, err := client.Search(context.Background(), SearchRequest{Query: "test query", Count: 1})
	if err != nil {
		t.Fatalf("Search error: %v", err)
	}
	if resp.Count != 1 || len(resp.Results) != 1 {
		t.Fatalf("expected 1 capped result, got %+v", resp)
	}
	if len([]rune(resp.Results[0].Title)) != maxSearchTitleRunes {
		t.Fatalf("expected title truncated to %d runes, got %d", maxSearchTitleRunes, len([]rune(resp.Results[0].Title)))
	}
	if resp.Results[0].SiteName != "tavily.example.org" {
		t.Fatalf("siteName = %q", resp.Results[0].SiteName)
	}

	_, err = client.Search(context.Background(), SearchRequest{Query: "trigger-500"})
	var searchErr *SearchError
	if !errors.As(err, &searchErr) || searchErr.StatusCode != http.StatusBadGateway {
		t.Fatalf("expected 502 SearchError, got %v", err)
	}
}

func TestSearchClient_GenericHTTP(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer gen-key" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"results":[{"title":"Generic Hit","url":"https://generic.example.org/p","snippet":"hello","site_name":"Generic"}]}`))
	}))
	defer srv.Close()

	client := NewSearchClient(Config{
		Enabled:        true,
		SearchProvider: SearchProviderGenericHTTP,
		SearchEndpoint: srv.URL,
		SearchAPIKey:   "gen-key",
	}, srv.Client())

	resp, err := client.Search(context.Background(), SearchRequest{Query: "hello"})
	if err != nil {
		t.Fatalf("generic-http Search error: %v", err)
	}
	if resp.Provider != "managed" || resp.Count != 1 || resp.Results[0].SiteName != "Generic" {
		t.Fatalf("unexpected generic-http response: %+v", resp)
	}
}

func TestValidateSearchRequest(t *testing.T) {
	if _, _, err := ValidateSearchRequest(SearchRequest{Query: "   "}); err == nil {
		t.Fatal("expected error for empty query")
	}
	if _, _, err := ValidateSearchRequest(SearchRequest{Query: strings.Repeat("a", 2001)}); err == nil {
		t.Fatal("expected error for >2000 char query")
	}
	if _, _, err := ValidateSearchRequest(SearchRequest{Query: "ok", Count: 11}); err == nil {
		t.Fatal("expected error for count > 10")
	}
	if _, _, err := ValidateSearchRequest(SearchRequest{Query: "ok", Count: -1}); err == nil {
		t.Fatal("expected error for negative count")
	}
	q, count, err := ValidateSearchRequest(SearchRequest{Query: "  hello  "})
	if err != nil || q != "hello" || count != 5 {
		t.Fatalf("unexpected default validation result: q=%q count=%d err=%v", q, count, err)
	}
}

func TestSearchClientMagpie(t *testing.T) {
	numbered := "1. 中文标题 — https://docs.example.test/wiki/Topic_(test)\nPublished: 2026-12-01; Crawled: today; 中文摘要\n\n" +
		"2. English title – http://example.test/article).\nCrawled: today; First line.\nSecond line.\n" +
		"3. Third title - https://example.test/third\nThird snippet."
	for _, protocol := range []string{"json", "sse"} {
		t.Run(protocol, func(t *testing.T) {
			reply := fmt.Sprintf(`{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":%q}]}}`, numbered)
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != http.MethodPost || r.URL.Path != "/prefix/mcp/magpie/web-search" ||
					r.Header.Get("Authorization") != "Bearer test-llm-key" || r.Header.Get("User-Agent") != "test-agent" ||
					r.Header.Get("Content-Type") != "application/json" || r.Header.Get("Accept") != "application/json, text/event-stream" {
					t.Error("unexpected Magpie request")
				}
				var request struct {
					JSONRPC string `json:"jsonrpc"`
					ID      int    `json:"id"`
					Method  string `json:"method"`
					Params  struct {
						Name      string        `json:"name"`
						Arguments SearchRequest `json:"arguments"`
					} `json:"params"`
				}
				if err := json.NewDecoder(r.Body).Decode(&request); err != nil || request.JSONRPC != "2.0" || request.ID != 1 || request.Method != "tools/call" ||
					request.Params.Name != "web_search" || request.Params.Arguments != (SearchRequest{Query: "example", Count: 3}) {
					t.Errorf("unexpected JSON-RPC request: %+v, %v", request, err)
				}
				if protocol == "sse" {
					w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
					fmt.Fprintf(w, ": keepalive\r\n\r\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\"}\r\n\r\nevent: message\r\ndata: %s\r\n\r\n", reply)
					w.(http.Flusher).Flush()
					<-r.Context().Done()
					return
				}
				w.Header().Set("Content-Type", "application/json")
				fmt.Fprint(w, reply)
			}))
			defer srv.Close()
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			client := NewSearchClient(Config{SearchProvider: SearchProviderMagpie, LLMBaseURL: srv.URL + "/prefix/v1/", LLMAPIKey: "test-llm-key", UpstreamUserAgent: "test-agent"}, srv.Client())
			got, err := client.Search(ctx, SearchRequest{Query: " example ", Count: 3})
			if err != nil || got.Count != 3 || got.Route != "primary" || got.Provider != "managed" || got.UpstreamProvider != "magpie" || got.FallbackUsed {
				t.Fatalf("unexpected response: %+v, %v", got, err)
			}
			if got.Results[0] != (SearchResultItem{"中文标题", "https://docs.example.test/wiki/Topic_(test)", "中文摘要", "2026-12-01", "docs.example.test"}) ||
				got.Results[1].URL != "http://example.test/article" || got.Results[1].Snippet != "First line.\nSecond line." || got.Results[2].Snippet != "Third snippet." {
				t.Fatalf("unexpected parsed results: %+v", got.Results)
			}
		})
	}
}

func TestSearchClientMagpieErrorsAndAlternateText(t *testing.T) {
	for _, tc := range []struct {
		name             string
		status           int
		body, code, link string
	}{
		{"http auth", 401, ``, "search_upstream_auth", ""},
		{"http permission", 403, ``, "search_upstream_auth", ""},
		{"http quota", 429, ``, "search_upstream_quota", ""},
		{"rpc auth", 200, `{"error":{"code":-32000,"message":"Permission denied: secret value"}}`, "search_upstream_auth", ""},
		{"rpc quota", 200, `{"error":{"code":429,"message":"secret value"}}`, "search_upstream_quota", ""},
		{"tool quota", 200, `{"result":{"isError":true,"content":[{"text":"Rate limit: secret value"}]}}`, "search_upstream_quota", ""},
		{"tool error", 200, `{"result":{"isError":true,"content":[{"text":"secret value"}]}}`, "search_upstream_error", ""},
		{"plain error", 200, `{"result":{"content":[{"text":"Error: unauthorized secret value"}]}}`, "search_upstream_auth", ""},
		{"invalid reply", 200, `{"jsonrpc":"2.0","id":1}`, "search_upstream_invalid", ""},
		{"markdown", 200, `{"result":{"content":[{"text":"[Title](https://example.test/one_(topic))."}]}}`, "", "https://example.test/one_(topic)"},
		{"object", 200, `{"result":{"content":[{"text":"{\"results\":[{\"link\":\"https://example.test/one\"}]}"}]}}`, "", "https://example.test/one"},
		{"array", 200, `{"result":{"content":[{"text":"[{\"url\":\"https://example.test/one\"}]"}]}}`, "", "https://example.test/one"},
		{"empty", 200, `{"result":{"content":[{"text":"No results found"}]}}`, "", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("Authorization") != "" {
					t.Error("unexpected authorization header")
				}
				w.WriteHeader(tc.status)
				fmt.Fprint(w, tc.body)
			}))
			defer srv.Close()
			result, err := NewSearchClient(Config{SearchProvider: SearchProviderMagpie, SearchEndpoint: srv.URL}, srv.Client()).Search(context.Background(), SearchRequest{Query: "example"})
			if tc.code != "" {
				var failure *SearchError
				if !errors.As(err, &failure) || failure.Code != tc.code || strings.Contains(err.Error(), "secret value") {
					t.Fatalf("unexpected error: %v", err)
				}
				return
			}
			if err != nil || result.Results == nil || (tc.link == "" && result.Count != 0) ||
				(tc.link != "" && (result.Count != 1 || result.Results[0].URL != tc.link)) {
				t.Fatalf("unexpected results: %+v, %v", result, err)
			}
		})
	}
}

func TestSearchClientFallback(t *testing.T) {
	for _, status := range []int{502, 429, 0, 403} {
		t.Run(fmt.Sprint(status), func(t *testing.T) {
			var primaryCalls, fallbackCalls atomic.Int32
			primary := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				primaryCalls.Add(1)
				if status == 0 {
					_, _ = io.Copy(io.Discard, r.Body)
					<-r.Context().Done()
					return
				}
				w.WriteHeader(status)
			}))
			defer primary.Close()
			fallback := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("Authorization") != "Bearer test-fallback-key" {
					t.Error("expected dedicated fallback credentials")
				}
				if fallbackCalls.Add(1) != 1 {
					http.Error(w, "private upstream detail", http.StatusBadGateway)
					return
				}
				fmt.Fprint(w, `{"results":[{"url":"https://example.test/fallback"}]}`)
			}))
			defer fallback.Close()
			client := NewSearchClient(Config{
				SearchProvider: SearchProviderMagpie, SearchEndpoint: primary.URL, SearchAPIKey: "test-primary-key",
				SearchFallbackProvider: SearchProviderGenericHTTP, SearchFallbackEndpoint: fallback.URL, SearchFallbackAPIKey: "test-fallback-key",
			}, &http.Client{Timeout: 100 * time.Millisecond})
			if _, err := client.Search(context.Background(), SearchRequest{Query: " "}); err == nil || primaryCalls.Load() != 0 || fallbackCalls.Load() != 0 {
				t.Fatal("invalid request reached an upstream")
			}
			got, err := client.Search(context.Background(), SearchRequest{Query: "example"})
			if err != nil || got.Count != 1 || got.Route != "fallback" || !got.FallbackUsed || got.UpstreamProvider != SearchProviderGenericHTTP || got.Provider != "managed" {
				t.Fatalf("unexpected fallback reply: %+v, %v", got, err)
			}
			_, err = client.Search(context.Background(), SearchRequest{Query: "example"})
			var failure *SearchError
			if !errors.As(err, &failure) || failure.Code != "search_fallback_failed" ||
				strings.Contains(err.Error(), "private upstream detail") || strings.Contains(err.Error(), fallback.URL) || fallbackCalls.Load() != 2 {
				t.Fatalf("unexpected combined error: %v", err)
			}
		})
	}
}
