package aigateway

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"unicode/utf8"
)

type tokenHubCitation struct {
	URL   string `json:"url"`
	Title string `json:"title"`
	Index int    `json:"index"`
	Start int    `json:"start_index"`
	End   int    `json:"end_index"`
}

func (c *searchRoute) searchTencentTokenHub(ctx context.Context, query string, count int) ([]rawSearchItem, error) {
	endpoint, apiKey := c.cfg.EffectiveSearchEndpoint(), c.cfg.EffectiveSearchAPIKey()
	if endpoint == "" || apiKey == "" {
		return nil, &SearchError{http.StatusServiceUnavailable, "search_not_configured", "tencent-tokenhub search provider is not configured"}
	}
	payload := map[string]any{
		"model": c.cfg.EffectiveSearchModel(),
		"instructions": fmt.Sprintf(
			"Search the web for the user query and summarize up to %d distinct, authoritative sources with concise factual bullets and inline citations.", count),
		"input":             query,
		"tools":             []map[string]any{{"type": "web_search"}},
		"include":           []string{"web_search_call.action.sources"},
		"reasoning":         map[string]any{"effort": "low"},
		"max_output_tokens": 1200,
	}
	return c.postJSON(ctx, endpoint, payload, map[string]string{"Authorization": "Bearer " + apiKey}, c.decodeTokenHubSearch)
}

func (c *searchRoute) decodeTokenHubSearch(body []byte) ([]rawSearchItem, error) {
	var parsed struct {
		Error *struct {
			Message string `json:"message"`
			Code    any    `json:"code"`
		} `json:"error"`
		Model  json.RawMessage `json:"model"`
		Output []struct {
			Type    string `json:"type"`
			Content []struct {
				Text        string             `json:"text"`
				Annotations []tokenHubCitation `json:"annotations"`
			} `json:"content"`
			Action struct {
				Sources []struct {
					URL     string `json:"url"`
					Title   string `json:"title"`
					Snippet string `json:"snippet"`
					Text    string `json:"text"`
				} `json:"sources"`
			} `json:"action"`
		} `json:"output"`
	}
	if json.Unmarshal(body, &parsed) != nil {
		return nil, invalidSearchReply()
	}
	if c.actualModel == "" {
		var model string
		if json.Unmarshal(parsed.Model, &model) == nil && validUsageIdentifier(model) {
			c.actualModel = model
		}
	}
	if parsed.Error != nil {
		return nil, classifySearchFailure(0, parsed.Error.Message)
	}
	if parsed.Output == nil {
		return nil, invalidSearchReply()
	}
	var items, sources []rawSearchItem
	for _, output := range parsed.Output {
		switch output.Type {
		case "message":
			for _, content := range output.Content {
				before := len(items)
				for _, citation := range content.Annotations {
					if link := strings.TrimSpace(citation.URL); link != "" {
						items = append(items, rawSearchItem{Title: citation.Title, URL: cleanMagpieURL(link), Snippet: tokenHubCitationSnippet(content.Text, citation)})
					}
				}
				if len(items) == before {
					for _, link := range magpieMarkdownLink.FindAllStringSubmatch(content.Text, -1) {
						items = append(items, rawSearchItem{Title: link[1], URL: cleanMagpieURL(link[2])})
					}
				}
			}
		case "web_search_call":
			for _, source := range output.Action.Sources {
				sources = append(sources, rawSearchItem{Title: source.Title, URL: cleanMagpieURL(strings.TrimSpace(source.URL)), Snippet: firstNonEmpty(source.Snippet, source.Text)})
			}
		}
	}
	return append(items, sources...), nil
}

var tokenHubCitationMarker = regexp.MustCompile(`\[[0-9]+\]`)

func tokenHubCitationSnippet(text string, citation tokenHubCitation) string {
	clean := func(line string) string {
		return truncateRunes(strings.TrimSpace(tokenHubCitationMarker.ReplaceAllString(line, "")), 500)
	}
	if citation.Index > 0 {
		marker := fmt.Sprintf("[%d]", citation.Index)
		for line := range strings.SplitSeq(text, "\n") {
			if strings.Contains(line, marker) {
				if snippet := clean(line); snippet != "" {
					return snippet
				}
			}
		}
	}
	if citation.Start < len(text) && citation.End > max(0, citation.Start) {
		// Select the cited line using bounded byte offsets, then cap the snippet by runes.
		start := tokenHubRuneBoundary(text, citation.Start)
		end := tokenHubRuneBoundary(text, citation.End)
		lineStart := strings.LastIndexByte(text[:start], '\n') + 1
		line, _, _ := strings.Cut(text[lineStart:end], "\n")
		if len(line) == end-lineStart {
			tail, _, _ := strings.Cut(text[end:], "\n")
			line += tail
		}
		if snippet := clean(line); snippet != "" {
			return snippet
		}
	}
	for line := range strings.SplitSeq(text, "\n") {
		if snippet := clean(line); snippet != "" {
			return snippet
		}
	}
	return ""
}

func tokenHubRuneBoundary(text string, offset int) int {
	offset = min(max(0, offset), len(text))
	for offset < len(text) && offset > 0 && !utf8.RuneStart(text[offset]) {
		offset--
	}
	return offset
}
