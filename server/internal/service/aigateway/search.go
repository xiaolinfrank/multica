package aigateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/multica-ai/multica/server/internal/service/aimeter"
)

const (
	defaultSearchCount        = 5
	minSearchCount            = 1
	maxSearchCount            = 10
	maxSearchQueryRunes       = 2000
	maxSearchTitleRunes       = 500
	maxSearchSnippetRunes     = 8000
	maxSearchResponseBytes    = 4 * 1024 * 1024
	defaultTavilyEndpoint     = "https://api.tavily.com/search"
	managedSearchProviderName = "managed"
	searchMeteringUnavailable = "metering_unavailable"
)

// SearchRequest is the normalized input to POST /api/ai/search.
type SearchRequest struct {
	Query string `json:"query"`
	Count int    `json:"count"`
}

// SearchResultItem is a normalized search hit returned to managed clients.
type SearchResultItem struct {
	Title     string `json:"title"`
	URL       string `json:"url"`
	Snippet   string `json:"snippet"`
	Published string `json:"published,omitempty"`
	SiteName  string `json:"siteName"`
}

// SearchResponse is the normalized output of POST /api/ai/search.
type SearchResponse struct {
	Provider         string             `json:"provider"`
	Count            int                `json:"count"`
	TookMs           int64              `json:"tookMs"`
	Results          []SearchResultItem `json:"results"`
	Route            string             `json:"route,omitempty"`
	FallbackUsed     bool               `json:"fallbackUsed,omitempty"`
	UpstreamProvider string             `json:"-"`
	UpstreamModel    string             `json:"-"`
}

// SearchError describes a structured failure from validation or upstream search.
type SearchError struct {
	StatusCode int
	Code       string
	Message    string
}

func (e *SearchError) Error() string {
	return fmt.Sprintf("%s: %s", e.Code, e.Message)
}

// ValidateSearchRequest validates and normalizes query and count.
func ValidateSearchRequest(req SearchRequest) (string, int, error) {
	q := strings.TrimSpace(req.Query)
	runeCount := utf8.RuneCountInString(q)
	if runeCount < 1 || runeCount > maxSearchQueryRunes {
		return "", 0, &SearchError{
			StatusCode: http.StatusBadRequest,
			Code:       "invalid_request",
			Message:    fmt.Sprintf("query must be between 1 and %d characters", maxSearchQueryRunes),
		}
	}
	count := req.Count
	if count == 0 {
		count = defaultSearchCount
	}
	if count < minSearchCount || count > maxSearchCount {
		return "", 0, &SearchError{
			StatusCode: http.StatusBadRequest,
			Code:       "invalid_request",
			Message:    fmt.Sprintf("count must be between %d and %d", minSearchCount, maxSearchCount),
		}
	}
	return q, count, nil
}

// SearchClient dispatches normalized search requests to the configured backend.
type SearchClient struct {
	cfg        Config
	httpClient *http.Client
}

// NewSearchClient constructs a SearchClient using cfg and httpClient.
func NewSearchClient(cfg Config, httpClient *http.Client) *SearchClient {
	if httpClient == nil {
		httpClient = &http.Client{Timeout: DefaultSearchTimeout}
	}
	client := *httpClient
	client.CheckRedirect = rejectUpstreamRedirect
	return &SearchClient{
		cfg:        cfg,
		httpClient: &client,
	}
}

// Search executes the search against the configured provider and returns a
// normalized, deduplicated SearchResponse.
func (c *SearchClient) Search(ctx context.Context, req SearchRequest) (SearchResponse, error) {
	query, count, err := ValidateSearchRequest(req)
	if err != nil {
		return SearchResponse{}, err
	}
	start := time.Now()

	selected := &searchRoute{SearchClient: c, number: 1}
	rawItems, err := selected.searchProvider(ctx, query, count)
	var primaryErr *SearchError
	if errors.As(err, &primaryErr) && (strings.HasPrefix(primaryErr.Code, "search_upstream_") || primaryErr.Code == "search_not_configured") && ctx.Err() == nil && c.cfg.HasSearchFallback() {
		fallback := &SearchClient{cfg: c.cfg.searchFallbackConfig(), httpClient: c.httpClient}
		selected = &searchRoute{SearchClient: fallback, number: 2}
		rawItems, err = selected.searchProvider(ctx, query, count)
		if err != nil {
			var fallbackErr *SearchError
			if errors.As(err, &fallbackErr) {
				if fallbackErr.Code == searchMeteringUnavailable {
					return SearchResponse{}, err
				}
				return SearchResponse{}, &SearchError{fallbackErr.StatusCode, "search_fallback_failed",
					fmt.Sprintf("primary and fallback search failed (%s, %s)", primaryErr.Code, fallbackErr.Code)}
			}
			return SearchResponse{}, &SearchError{http.StatusBadGateway, "search_fallback_failed", "primary and fallback search failed"}
		}
	}
	if err != nil {
		return SearchResponse{}, err
	}

	results := normalizeSearchResults(rawItems, count)
	route := "primary"
	if selected.number == 2 {
		route = "fallback"
	}
	return SearchResponse{
		Provider:         managedSearchProviderName,
		Count:            len(results),
		TookMs:           time.Since(start).Milliseconds(),
		Results:          results,
		Route:            route,
		FallbackUsed:     route == "fallback",
		UpstreamProvider: selected.cfg.SearchProvider,
		UpstreamModel:    firstNonEmpty(selected.actualModel, selected.cfg.EffectiveSearchModel()),
	}, nil
}

type searchRoute struct {
	*SearchClient
	number      int
	actualModel string
}

func (c *searchRoute) searchProvider(ctx context.Context, query string, count int) ([]rawSearchItem, error) {
	if c.cfg.searchConfigured() {
		switch c.cfg.SearchProvider {
		case SearchProviderMagpie:
			return c.searchMagpie(ctx, query, count)
		case SearchProviderAliyunOpenSearch:
			return c.searchAliyunOpenSearch(ctx, query, count)
		case SearchProviderTavily:
			return c.searchTavily(ctx, query, count)
		case SearchProviderGenericHTTP:
			return c.searchGenericHTTP(ctx, query, count)
		case SearchProviderTencentTokenHub:
			return c.searchTencentTokenHub(ctx, query, count)
		}
	}
	return nil, &SearchError{http.StatusServiceUnavailable, "search_not_configured", "managed web search is not configured on this server"}
}

type rawSearchItem struct {
	Title     string
	URL       string
	Snippet   string
	Published string
	SiteName  string
}

func (c *searchRoute) searchAliyunOpenSearch(ctx context.Context, query string, count int) ([]rawSearchItem, error) {
	if c.cfg.SearchEndpoint == "" || c.cfg.SearchAPIKey == "" {
		return nil, &SearchError{
			StatusCode: http.StatusServiceUnavailable,
			Code:       "search_not_configured",
			Message:    "aliyun-opensearch search provider is not configured",
		}
	}
	endpoint := fmt.Sprintf("%s/v3/openapi/workspaces/%s/web-search/%s",
		strings.TrimRight(c.cfg.SearchEndpoint, "/"),
		url.PathEscape(defaultIfEmpty(c.cfg.SearchWorkspace, DefaultSearchWorkspace)),
		url.PathEscape(defaultIfEmpty(c.cfg.SearchServiceID, DefaultSearchServiceID)),
	)
	payload := map[string]any{
		"query":        query,
		"top_k":        count,
		"way":          defaultIfEmpty(c.cfg.SearchWay, DefaultSearchWay),
		"content_type": defaultIfEmpty(c.cfg.SearchContentType, DefaultSearchContent),
	}
	return c.postJSON(ctx, endpoint, payload, map[string]string{
		"Authorization": "Bearer " + c.cfg.SearchAPIKey,
	}, c.decodeAliyunSearch)
}

func (c *searchRoute) decodeAliyunSearch(body []byte) ([]rawSearchItem, error) {
	var parsed struct {
		Code    any    `json:"code"`
		Message string `json:"message"`
		Result  *struct {
			SearchResult []struct {
				Title         string `json:"title"`
				Link          string `json:"link"`
				URL           string `json:"url"`
				Snippet       string `json:"snippet"`
				Summary       string `json:"summary"`
				Content       string `json:"content"`
				HostName      string `json:"host_name"`
				SiteName      string `json:"site_name"`
				SiteNameCamel string `json:"siteName"`
				PublishTime   any    `json:"publish_time"`
				PublishedTime any    `json:"published_time"`
				Published     any    `json:"published"`
				Timestamp     any    `json:"timestamp"`
			} `json:"search_result"`
		} `json:"result"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return nil, invalidSearchReply()
	}
	if parsed.Result == nil {
		if parsed.Code != nil || parsed.Message != "" {
			code, _ := strconv.Atoi(formatAnyTimestamp(parsed.Code))
			return nil, classifySearchFailure(code, parsed.Message)
		}
		return nil, invalidSearchReply()
	}

	items := make([]rawSearchItem, 0, len(parsed.Result.SearchResult))
	for _, r := range parsed.Result.SearchResult {
		var snippet string
		switch c.cfg.SearchContentType {
		case "mainText":
			snippet = firstNonEmpty(r.Content, r.Summary, r.Snippet)
		case "snippet":
			snippet = firstNonEmpty(r.Snippet, r.Summary, r.Content)
		default:
			snippet = firstNonEmpty(r.Summary, r.Snippet, r.Content)
		}
		items = append(items, rawSearchItem{
			Title:   r.Title,
			URL:     firstNonEmpty(r.Link, r.URL),
			Snippet: snippet,
			Published: firstNonEmpty(
				formatAnyTimestamp(r.PublishTime),
				formatAnyTimestamp(r.PublishedTime),
				formatAnyTimestamp(r.Published),
				formatAnyTimestamp(r.Timestamp),
			),
			SiteName: firstNonEmpty(r.SiteName, r.SiteNameCamel, r.HostName),
		})
	}
	return items, nil
}

func (c *searchRoute) searchTavily(ctx context.Context, query string, count int) ([]rawSearchItem, error) {
	endpoint := c.cfg.EffectiveSearchEndpoint()
	payload := map[string]any{
		"query":        query,
		"max_results":  count,
		"search_depth": "basic",
	}
	headers := map[string]string{}
	if c.cfg.SearchAPIKey != "" {
		payload["api_key"] = c.cfg.SearchAPIKey
		headers["Authorization"] = "Bearer " + c.cfg.SearchAPIKey
	}
	return c.postJSON(ctx, endpoint, payload, headers, decodeTavilySearch)
}

func decodeTavilySearch(body []byte) ([]rawSearchItem, error) {
	var parsed struct {
		Results []struct {
			Title         string `json:"title"`
			URL           string `json:"url"`
			Content       string `json:"content"`
			Snippet       string `json:"snippet"`
			PublishedDate string `json:"published_date"`
			Published     string `json:"published"`
			SiteName      string `json:"siteName"`
		} `json:"results"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return nil, invalidSearchReply()
	}

	items := make([]rawSearchItem, 0, len(parsed.Results))
	for _, r := range parsed.Results {
		items = append(items, rawSearchItem{
			Title:     r.Title,
			URL:       r.URL,
			Snippet:   firstNonEmpty(r.Content, r.Snippet),
			Published: firstNonEmpty(r.PublishedDate, r.Published),
			SiteName:  r.SiteName,
		})
	}
	return items, nil
}

func (c *searchRoute) searchGenericHTTP(ctx context.Context, query string, count int) ([]rawSearchItem, error) {
	if c.cfg.SearchEndpoint == "" {
		return nil, &SearchError{
			StatusCode: http.StatusServiceUnavailable,
			Code:       "search_not_configured",
			Message:    "generic-http search provider endpoint is not configured",
		}
	}
	payload := map[string]any{
		"query": query,
		"count": count,
	}
	headers := map[string]string{}
	if c.cfg.SearchAPIKey != "" {
		headers["Authorization"] = "Bearer " + c.cfg.SearchAPIKey
	}
	return c.postJSON(ctx, c.cfg.SearchEndpoint, payload, headers, decodeGenericSearch)
}

func decodeGenericSearch(body []byte) ([]rawSearchItem, error) {
	items, ok := decodeSearchItems(bytes.TrimSpace(body))
	if !ok {
		return nil, invalidSearchReply()
	}
	return items, nil
}

func (c *searchRoute) postJSON(ctx context.Context, endpoint string, payload any, headers map[string]string, decode func([]byte) ([]rawSearchItem, error)) ([]rawSearchItem, error) {
	return c.postSearch(ctx, endpoint, payload, headers, readSearchBody, decode)
}

func (c *searchRoute) postSearch(ctx context.Context, endpoint string, payload any, headers map[string]string, readBody func(*http.Response) ([]byte, error), decode func([]byte) ([]rawSearchItem, error)) ([]rawSearchItem, error) {
	encoded, err := json.Marshal(payload)
	if err != nil {
		return nil, &SearchError{
			StatusCode: http.StatusInternalServerError,
			Code:       "search_encode_failed",
			Message:    "failed to encode search request",
		}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(encoded))
	if err != nil {
		return nil, &SearchError{
			StatusCode: http.StatusBadGateway,
			Code:       "search_upstream_error",
			Message:    "failed to create upstream search request",
		}
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	if c.cfg.UpstreamUserAgent != "" {
		req.Header.Set("User-Agent", c.cfg.UpstreamUserAgent)
	}
	if err := ctx.Err(); err != nil {
		return nil, searchTransportError(err)
	}

	route := c.meteringRoute()
	attempt, err := aimeter.BeginAttempt(ctx, route)
	if err != nil {
		return nil, &SearchError{http.StatusServiceUnavailable, searchMeteringUnavailable, "usage metering is unavailable"}
	}
	resp, err := c.httpClient.Do(req)
	var result aimeter.Result
	if attempt != nil {
		result.Status = "failed"
		result.Values.Quality = searchEvidenceQuality(route.Provider)
		result.Values.SearchCalls = aimeter.Count(1)
		defer func() {
			result.Model = c.actualModel
			attempt.Finish(result)
		}()
	}
	if err != nil {
		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) || ctx.Err() != nil {
			result.Status = "interrupted"
		}
		return nil, searchTransportError(err)
	}
	defer resp.Body.Close()
	result.Code = resp.StatusCode
	var providerOutcome string
	if attempt != nil {
		result.ReceiptDigest = aimeter.ReceiptDigest(firstNonEmpty(resp.Header.Get("X-Request-ID"), resp.Header.Get("X-Acs-Request-ID")))
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		if attempt != nil && searchHasBodyMetadata(route.Provider) {
			if body, readErr := readSearchBody(resp); readErr == nil {
				c.captureSearchEvidence(body, &result)
			}
		}
		switch resp.StatusCode {
		case http.StatusUnauthorized, http.StatusForbidden:
			return nil, searchUpstreamAuthError()
		case http.StatusTooManyRequests:
			return nil, searchUpstreamQuotaError()
		}
		return nil, &SearchError{
			StatusCode: http.StatusBadGateway,
			Code:       "search_upstream_status",
			Message:    fmt.Sprintf("upstream search provider returned HTTP %d", resp.StatusCode),
		}
	}
	body, err := readBody(resp)
	if err != nil {
		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) || ctx.Err() != nil {
			result.Status = "interrupted"
		}
		var searchErr *SearchError
		if errors.As(err, &searchErr) {
			return nil, err
		}
		return nil, searchTransportError(err)
	}
	if attempt != nil {
		providerOutcome = c.captureSearchEvidence(body, &result)
	}
	items, err := decode(body)
	if err == nil || providerOutcome == "interrupted" {
		result.Status = firstNonEmpty(providerOutcome, "completed")
	}
	return items, err
}

func readSearchBody(resp *http.Response) ([]byte, error) {
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxSearchResponseBytes+1))
	if err != nil {
		return nil, err
	}
	if len(body) > maxSearchResponseBytes {
		return nil, &SearchError{
			StatusCode: http.StatusBadGateway,
			Code:       "search_upstream_too_large",
			Message:    "upstream search response exceeded maximum allowed size",
		}
	}
	return body, nil
}

func invalidSearchReply() *SearchError {
	return &SearchError{http.StatusBadGateway, "search_upstream_invalid", "failed to decode upstream search response"}
}

func searchTransportError(err error) *SearchError {
	var netErr net.Error
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &netErr) && netErr.Timeout()) {
		return &SearchError{http.StatusGatewayTimeout, "search_upstream_timeout", "upstream search request timed out"}
	}
	return &SearchError{http.StatusBadGateway, "search_upstream_error", "upstream search request failed"}
}

func searchUpstreamAuthError() *SearchError {
	return &SearchError{http.StatusBadGateway, "search_upstream_auth", "upstream search authentication failed"}
}

func searchUpstreamQuotaError() *SearchError {
	return &SearchError{http.StatusTooManyRequests, "search_upstream_quota", "upstream search quota or rate limit exceeded"}
}

func normalizeSearchResults(raw []rawSearchItem, limit int) []SearchResultItem {
	results := make([]SearchResultItem, 0, min(len(raw), limit))
	seen := make(map[string]struct{}, len(raw))
	for _, item := range raw {
		if len(results) >= limit {
			break
		}
		parsedURL, ok := normalizeHTTPURL(item.URL)
		if !ok {
			continue
		}
		canonicalURL := parsedURL.String()
		if _, dup := seen[canonicalURL]; dup {
			continue
		}
		seen[canonicalURL] = struct{}{}

		title := truncateRunes(strings.TrimSpace(item.Title), maxSearchTitleRunes)
		snippet := truncateRunes(strings.TrimSpace(item.Snippet), maxSearchSnippetRunes)
		siteName := strings.TrimSpace(item.SiteName)
		if siteName == "" {
			siteName = parsedURL.Hostname()
		}
		results = append(results, SearchResultItem{
			Title:     title,
			URL:       canonicalURL,
			Snippet:   snippet,
			Published: strings.TrimSpace(item.Published),
			SiteName:  siteName,
		})
	}
	return results
}

func normalizeHTTPURL(raw string) (*url.URL, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, false
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return nil, false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return nil, false
	}
	if strings.TrimSpace(u.Host) == "" {
		return nil, false
	}
	u.Scheme = scheme
	u.Fragment = ""
	return u, true
}

func truncateRunes(s string, maxRunes int) string {
	if maxRunes <= 0 || utf8.RuneCountInString(s) <= maxRunes {
		return s
	}
	runes := []rune(s)
	return string(runes[:maxRunes])
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if trimmed := strings.TrimSpace(v); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

func formatAnyTimestamp(v any) string {
	switch val := v.(type) {
	case nil:
		return ""
	case string:
		return strings.TrimSpace(val)
	case float64:
		n := int64(val)
		if n <= 0 {
			return ""
		}
		// Treat values >= 1e12 as epoch milliseconds, otherwise epoch seconds.
		if n >= 1_000_000_000_000 {
			return time.UnixMilli(n).UTC().Format(time.RFC3339)
		}
		if n >= 1_000_000_000 {
			return time.Unix(n, 0).UTC().Format(time.RFC3339)
		}
		return strconv.FormatInt(n, 10)
	default:
		return ""
	}
}
