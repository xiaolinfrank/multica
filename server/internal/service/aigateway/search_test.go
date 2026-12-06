package aigateway

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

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
