package aigateway

import (
	"encoding/json"
	"regexp"
	"strconv"
	"strings"

	"github.com/multica-ai/multica/server/internal/service/aimeter"
)

func (c *searchRoute) meteringRoute() aimeter.Route {
	provider := c.cfg.SearchProvider
	protocol := "http-json"
	switch provider {
	case SearchProviderMagpie:
		protocol = "mcp"
	case SearchProviderTencentTokenHub:
		protocol = "responses"
	}
	return aimeter.Route{Number: c.number, Part: 0, Provider: provider, Protocol: protocol, Model: c.cfg.EffectiveSearchModel()}
}

func searchEvidenceQuality(provider string) string {
	switch provider {
	case SearchProviderTavily, SearchProviderTencentTokenHub:
		return "missing"
	default:
		return "unavailable"
	}
}

func searchHasBodyMetadata(provider string) bool {
	switch provider {
	case SearchProviderAliyunOpenSearch, SearchProviderTavily, SearchProviderTencentTokenHub:
		return true
	default:
		return false
	}
}

// captureSearchEvidence reads only typed usage and opaque receipt metadata from
// the raw reply. Search hits, citations, and result counts are delivery data.
func (c *searchRoute) captureSearchEvidence(body []byte, result *aimeter.Result) string {
	provider := c.cfg.SearchProvider
	if !searchHasBodyMetadata(provider) {
		return ""
	}
	var reply struct {
		RequestID json.RawMessage `json:"request_id"`
		ID        json.RawMessage `json:"id"`
		Usage     json.RawMessage `json:"usage"`
	}
	if json.Unmarshal(body, &reply) != nil {
		return ""
	}
	if len(result.ReceiptDigest) == 0 {
		receipt := reply.RequestID
		if provider == SearchProviderTencentTokenHub && len(reply.ID) > 0 {
			receipt = reply.ID
		}
		var id string
		if json.Unmarshal(receipt, &id) == nil {
			result.ReceiptDigest = aimeter.ReceiptDigest(id)
		}
	}
	switch provider {
	case SearchProviderTencentTokenHub:
		if len(body) <= maxFullJSONUsageBytes {
			report := ExtractUsageReport(body)
			c.actualModel = report.Model
			dispatches := result.Values.SearchCalls
			result.Values = MeterValues(report)
			result.Values.SearchCalls = dispatches
			return report.Outcome
		}
	case SearchProviderTavily:
		captureTavilyCredits(reply.Usage, &result.Values)
	}
	return ""
}

func captureTavilyCredits(usage json.RawMessage, values *aimeter.Values) {
	if len(usage) == 0 || string(usage) == "null" {
		return
	}
	var report struct {
		Credits json.RawMessage `json:"credits"`
	}
	if json.Unmarshal(usage, &report) != nil {
		values.Quality = "partial"
		return
	}
	if len(report.Credits) == 0 || string(report.Credits) == "null" {
		return
	}
	amount := string(report.Credits)
	if report.Credits[0] == '"' {
		if json.Unmarshal(report.Credits, &amount) != nil {
			values.Quality = "partial"
			return
		}
	}
	if !validSearchCreditAmount(amount) {
		values.Quality = "partial"
		return
	}
	values.ProviderUnit = "tavily_credit"
	values.ProviderAmount = amount
	values.Quality = "reported"
}

var searchCreditDecimal = regexp.MustCompile(`^[0-9]+(\.[0-9]+)?([eE][+-]?[0-9]+)?$`)

func validSearchCreditAmount(amount string) bool {
	if len(amount) > 128 || !searchCreditDecimal.MatchString(amount) {
		return false
	}
	if i := strings.IndexAny(amount, "eE"); i >= 0 {
		// Keep the exact decimal and bound its scale for numeric storage.
		exponent, err := strconv.Atoi(amount[i+1:])
		return err == nil && exponent >= -128 && exponent <= 128
	}
	return true
}
