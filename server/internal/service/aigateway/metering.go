package aigateway

import (
	"bytes"
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"

	"github.com/multica-ai/multica/server/internal/service/aimeter"
)

// Observe keeps admission and existing quotas independent of the new ledger.
// Enabled additionally negotiates replay protection with capable clients.
type MeteringConfig struct {
	VerifiedRetentionDir string `json:"-"`
	Mode                 string
	Secret               string `json:"-"`
	PreviousSecret       string `json:"-"`
}

func loadMeteringConfig(getenv func(string) string) (MeteringConfig, error) {
	m := MeteringConfig{
		Mode:           strings.ToLower(strings.TrimSpace(getenv("AI_GATEWAY_METERING_MODE"))),
		Secret:         strings.TrimSpace(getenv("AI_GATEWAY_METERING_SECRET")),
		PreviousSecret: strings.TrimSpace(getenv("AI_GATEWAY_METERING_PREVIOUS_SECRET")),
	}
	switch m.Mode {
	case "":
		m.Mode = "observe"
	case "off", "observe", "enabled":
	default:
		return MeteringConfig{}, errors.New("invalid AI gateway metering mode")
	}
	if (m.Mode == "enabled" || m.Secret != "") && len(m.Secret) < 32 || m.PreviousSecret != "" && len(m.PreviousSecret) < 32 {
		return MeteringConfig{}, errors.New("AI gateway metering requires secrets of at least 32 bytes")
	}
	switch strings.ToLower(strings.TrimSpace(getenv("AI_GATEWAY_METERING_PRUNE_VERIFIED"))) {
	case "", "false", "0":
	case "true", "1":
		dir := strings.TrimSpace(getenv("AI_GATEWAY_METERING_ARCHIVE_DIR"))
		if !filepath.IsAbs(dir) || filepath.Clean(dir) != dir || filepath.Dir(dir) == dir {
			return MeteringConfig{}, errors.New("verified retention requires an absolute private archive directory")
		}
		m.VerifiedRetentionDir = dir
	default:
		return MeteringConfig{}, errors.New("invalid AI gateway retention setting")
	}
	return m, nil
}

func (m MeteringConfig) Active() bool { return m.Mode == "observe" || m.Mode == "enabled" }
func (m MeteringConfig) Strict() bool { return m.Mode == "enabled" }

// MeterValues copies only numeric provider evidence, including explicit zeros.
func MeterValues(r UsageReport) aimeter.Values {
	return aimeter.Values{Quality: r.Quality, InputTokens: r.InputTokens, OutputTokens: r.OutputTokens,
		TotalTokens: r.TotalTokens, CacheReadTokens: r.CacheReadTokens, CacheWriteTokens: r.CacheWriteTokens,
		ReasoningTokens: r.ReasoningTokens, ToolSearchCalls: r.ToolSearchCalls}
}

func (m MeteringConfig) String() string   { return "MeteringConfig{mode=" + m.Mode + "}" }
func (m MeteringConfig) GoString() string { return m.String() }

// RequestStreamUsage applies only to explicitly compatible Chat Completions
// routes. Preserve all caller choices and never try a second paid request.
func RequestStreamUsage(body []byte) []byte {
	var fields map[string]json.RawMessage
	if json.Unmarshal(body, &fields) != nil || !bytes.Equal(bytes.TrimSpace(fields["stream"]), []byte("true")) {
		return body
	}
	options := map[string]json.RawMessage{}
	if raw, exists := fields["stream_options"]; exists {
		if json.Unmarshal(raw, &options) != nil || options == nil {
			return body
		}
		if _, set := options["include_usage"]; set {
			return body
		}
	}
	options["include_usage"] = json.RawMessage("true")
	raw, err := json.Marshal(options)
	if err != nil {
		return body
	}
	fields["stream_options"] = raw
	out, err := json.Marshal(fields)
	if err != nil {
		return body
	}
	return out
}
