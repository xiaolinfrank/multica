package aigateway

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"regexp"
	"strings"
)

type magpieSearchReply struct {
	Error *struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
	} `json:"error"`
	Result *struct {
		IsError bool `json:"isError"`
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
	} `json:"result"`
}

func (c *searchRoute) searchMagpie(ctx context.Context, query string, count int) ([]rawSearchItem, error) {
	payload := map[string]any{
		"jsonrpc": "2.0", "id": 1, "method": "tools/call",
		"params": map[string]any{
			"name": "web_search", "arguments": SearchRequest{Query: query, Count: count},
		},
	}
	headers := map[string]string{"Accept": "application/json, text/event-stream"}
	if key := c.cfg.EffectiveSearchAPIKey(); key != "" {
		headers["Authorization"] = "Bearer " + key
	}
	return c.postSearch(ctx, c.cfg.EffectiveSearchEndpoint(), payload, headers, readMagpieReply, decodeMagpieSearch)
}

func decodeMagpieSearch(body []byte) ([]rawSearchItem, error) {
	var reply magpieSearchReply
	if err := json.Unmarshal(body, &reply); err != nil {
		return nil, invalidSearchReply()
	}
	if reply.Error != nil {
		return nil, classifySearchFailure(reply.Error.Code, reply.Error.Message)
	}
	if reply.Result == nil {
		return nil, invalidSearchReply()
	}
	if reply.Result.IsError {
		var message string
		if len(reply.Result.Content) > 0 {
			message = reply.Result.Content[0].Text
		}
		return nil, classifySearchFailure(0, message)
	}
	items := []rawSearchItem{}
	for _, block := range reply.Result.Content {
		if block.Type == "" || block.Type == "text" {
			parsed, err := parseMagpieSearchText(block.Text)
			if err != nil {
				return nil, err
			}
			items = append(items, parsed...)
		}
	}
	return items, nil
}

func readMagpieReply(resp *http.Response) ([]byte, error) {
	if !IsEventStreamContentType(resp.Header.Get("Content-Type")) {
		return readSearchBody(resp)
	}
	limited := &io.LimitedReader{R: resp.Body, N: maxSearchResponseBytes + 1}
	scanner := bufio.NewScanner(limited)
	scanner.Buffer(make([]byte, 4096), maxSearchResponseBytes+1)
	var event bytes.Buffer
	for scanner.Scan() {
		line := scanner.Bytes()
		if len(line) == 0 {
			if isMagpieReply(event.Bytes()) {
				return event.Bytes(), nil
			}
			event.Reset()
			continue
		}
		data, ok := bytes.CutPrefix(line, []byte("data:"))
		if !ok {
			continue
		}
		data = bytes.TrimPrefix(data, []byte(" "))
		if isMagpieReply(data) {
			return bytes.Clone(data), nil
		}
		if event.Len() > 0 {
			event.WriteByte('\n')
		}
		event.Write(data)
	}
	if limited.N == 0 {
		return nil, &SearchError{http.StatusBadGateway, "search_upstream_too_large", "upstream search response exceeded maximum allowed size"}
	}
	if err := scanner.Err(); err != nil {
		return nil, err
	}
	if isMagpieReply(event.Bytes()) {
		return event.Bytes(), nil
	}
	return nil, invalidSearchReply()
}

func isMagpieReply(data []byte) bool {
	var envelope struct {
		ID     json.RawMessage `json:"id"`
		Error  json.RawMessage `json:"error"`
		Result json.RawMessage `json:"result"`
	}
	return len(data) > 0 && json.Unmarshal(data, &envelope) == nil &&
		(len(envelope.ID) == 0 || string(envelope.ID) == "1") && (envelope.Error != nil || envelope.Result != nil)
}

var (
	magpieAuthFailure  = regexp.MustCompile(`(?i)\b(401|403|auth\w*|unauthori[sz]ed|forbidden|permission|invalid[ _-]+api[ _-]+key|access denied)\b`)
	magpieQuotaFailure = regexp.MustCompile(`(?i)\b(429|rate|quota|limit\w*|too many requests)\b`)
	magpieErrorText    = regexp.MustCompile(`(?i)^(error\b|search (failed|error)\b|unauthori[sz]ed\b|forbidden\b|access denied\b|permission denied\b|invalid api key\b|authentication\b|rate limit\b|quota\b|too many requests\b|401\b|403\b|429\b)`)
	magpieHeading      = regexp.MustCompile(`^\s*\d+\.\s+(.+?)\s+(?:—|–|-)\s+(https?://\S+)\s*$`)
	magpieMarkdownLink = regexp.MustCompile(`\[([^\]\n]+)\]\((https?://[^\s<]+)`)
)

func classifySearchFailure(code int, message string) *SearchError {
	// Classify bounded upstream text without returning it to the client.
	message = message[:min(len(message), 4096)]
	switch {
	case code == 401 || code == 403:
		return searchUpstreamAuthError()
	case code == 429:
		return searchUpstreamQuotaError()
	case magpieAuthFailure.MatchString(message):
		return searchUpstreamAuthError()
	case magpieQuotaFailure.MatchString(message):
		return searchUpstreamQuotaError()
	default:
		return &SearchError{http.StatusBadGateway, "search_upstream_error", "upstream search provider reported an error"}
	}
}

func parseMagpieSearchText(text string) ([]rawSearchItem, error) {
	text = strings.TrimSpace(text)
	if items, ok := decodeSearchItems([]byte(text)); ok {
		return items, nil
	}
	items := []rawSearchItem{}
	var lines []string
	finish := func() {
		if len(items) == 0 {
			return
		}
		item := &items[len(items)-1]
		snippet := strings.TrimSpace(strings.Join(lines, "\n"))
		item.Published, snippet = cutMagpieMetadata(snippet, "Published:")
		_, item.Snippet = cutMagpieMetadata(snippet, "Crawled:")
	}
	for line := range strings.SplitSeq(text, "\n") {
		if heading := magpieHeading.FindStringSubmatch(line); heading != nil {
			finish()
			items = append(items, rawSearchItem{Title: heading[1], URL: cleanMagpieURL(heading[2])})
			lines = lines[:0]
		} else if len(items) > 0 {
			lines = append(lines, line)
		}
	}
	finish()
	if len(items) == 0 {
		if magpieErrorText.MatchString(text) {
			return nil, classifySearchFailure(0, text)
		}
		for _, link := range magpieMarkdownLink.FindAllStringSubmatch(text, -1) {
			items = append(items, rawSearchItem{Title: link[1], URL: cleanMagpieURL(link[2])})
		}
	}
	return items, nil
}

func cutMagpieMetadata(text, prefix string) (string, string) {
	value, ok := strings.CutPrefix(text, prefix)
	if !ok {
		return "", text
	}
	end := strings.IndexAny(value, ";；\r\n")
	if end < 0 {
		return strings.TrimSpace(value), ""
	}
	return strings.TrimSpace(value[:end]), strings.TrimSpace(strings.TrimLeft(value[end:], ";；\r\n"))
}

func cleanMagpieURL(raw string) string {
	raw = strings.TrimRight(raw, ".,;。；")
	for excess := strings.Count(raw, ")") - strings.Count(raw, "("); excess > 0 && strings.HasSuffix(raw, ")"); excess-- {
		raw = strings.TrimSuffix(raw, ")")
	}
	return raw
}

type searchJSONItem struct {
	Title     string `json:"title"`
	URL       string `json:"url"`
	Link      string `json:"link"`
	Snippet   string `json:"snippet"`
	Content   string `json:"content"`
	Summary   string `json:"summary"`
	Published string `json:"published"`
	SiteName  string `json:"siteName"`
	SiteSnake string `json:"site_name"`
}

func decodeSearchItems(body []byte) ([]rawSearchItem, bool) {
	var hits []searchJSONItem
	if len(body) > 0 && body[0] == '[' {
		if json.Unmarshal(body, &hits) != nil {
			return nil, false
		}
	} else {
		var wrapper struct {
			Results json.RawMessage `json:"results"`
		}
		if json.Unmarshal(body, &wrapper) != nil || json.Unmarshal(wrapper.Results, &hits) != nil {
			return nil, false
		}
	}
	items := make([]rawSearchItem, 0, len(hits))
	for _, hit := range hits {
		items = append(items, rawSearchItem{
			Title: hit.Title, URL: firstNonEmpty(hit.URL, hit.Link),
			Snippet:   firstNonEmpty(hit.Snippet, hit.Summary, hit.Content),
			Published: hit.Published, SiteName: firstNonEmpty(hit.SiteName, hit.SiteSnake),
		})
	}
	return items, true
}
