package aigateway

import (
	"errors"
	"fmt"
	"math"
	"net/url"
	"strconv"
	"strings"
)

const (
	ASRProviderTencentRealtime  = "tencent-realtime-v1"
	defaultASREndpoint          = "wss://asr.cloud.tencent.com/asr/v2"
	defaultASREngine            = "16k_zh_en_2.0"
	defaultASRMaxSessionSeconds = 1800
	defaultASRDailySeconds      = 7200
	defaultASRPacketMS          = 200
)

// ASRConfig holds server-side realtime speech recognition configuration.
type ASRConfig struct {
	Provider          string
	Endpoint          string
	AppID             string `json:"-"`
	SecretID          string `json:"-"`
	SecretKey         string `json:"-"`
	Engine            string
	Hotwords          string
	CustomizationID   string
	ReplaceTextID     string
	MaxSessionSeconds int
	DailySeconds      int
	PacketMS          int
}

// String omits credentials and upstream request parameters from formatted output.
func (c ASRConfig) String() string {
	return "ASRConfig{provider=" + c.Provider + "}"
}

func (c ASRConfig) GoString() string { return c.String() }

// ASREnabled reports whether the gateway can proxy realtime speech recognition.
func (c Config) ASREnabled() bool {
	return c.Enabled && c.ASR.configured()
}

func (c ASRConfig) configured() bool {
	return c.Provider == ASRProviderTencentRealtime && strings.TrimSpace(c.AppID) != "" &&
		strings.TrimSpace(c.SecretID) != "" && strings.TrimSpace(c.SecretKey) != ""
}

func (c ASRConfig) withDefaults() ASRConfig {
	c.Endpoint = defaultIfEmpty(c.Endpoint, defaultASREndpoint)
	c.Engine = defaultIfEmpty(c.Engine, defaultASREngine)
	if c.MaxSessionSeconds == 0 {
		c.MaxSessionSeconds = defaultASRMaxSessionSeconds
	}
	if c.DailySeconds == 0 {
		c.DailySeconds = defaultASRDailySeconds
	}
	if c.PacketMS == 0 {
		c.PacketMS = defaultASRPacketMS
	}
	return c
}

func loadASRConfig(getenv func(string) string) (ASRConfig, error) {
	get := func(suffix string) string { return strings.TrimSpace(getenv("AI_GATEWAY_ASR_" + suffix)) }
	cfg := ASRConfig{
		Provider:        get("PROVIDER"),
		Endpoint:        get("ENDPOINT"),
		AppID:           get("APP_ID"),
		SecretID:        get("SECRET_ID"),
		SecretKey:       get("SECRET_KEY"),
		Engine:          get("ENGINE"),
		Hotwords:        get("HOTWORDS"),
		CustomizationID: get("CUSTOMIZATION_ID"),
		ReplaceTextID:   get("REPLACE_TEXT_ID"),
	}.withDefaults()

	switch cfg.Provider {
	case "":
	case ASRProviderTencentRealtime:
		if !cfg.configured() {
			return ASRConfig{}, errors.New("AI_GATEWAY_ASR_PROVIDER requires AI_GATEWAY_ASR_APP_ID, AI_GATEWAY_ASR_SECRET_ID, and AI_GATEWAY_ASR_SECRET_KEY")
		}
	default:
		return ASRConfig{}, errors.New("unsupported AI_GATEWAY_ASR_PROVIDER")
	}
	if _, err := parseASREndpoint(cfg.Endpoint); err != nil {
		return ASRConfig{}, err
	}
	for _, setting := range []struct {
		suffix string
		value  *int
		max    int64
	}{
		{"MAX_SESSION_SECONDS", &cfg.MaxSessionSeconds, math.MaxInt32},
		{"DAILY_SECONDS", &cfg.DailySeconds, math.MaxInt32},
		// 16 kHz, 16-bit mono PCM uses 32 bytes per millisecond.
		{"PACKET_MS", &cfg.PacketMS, math.MaxInt32 / 32},
	} {
		if raw := get(setting.suffix); raw != "" {
			n, err := strconv.ParseInt(raw, 10, 32)
			if err != nil || n <= 0 || n > setting.max {
				return ASRConfig{}, fmt.Errorf("parse AI_GATEWAY_ASR_%s: must be an integer from 1 to %d", setting.suffix, setting.max)
			}
			*setting.value = int(n)
		}
	}
	return cfg, nil
}

func parseASREndpoint(raw string) (*url.URL, error) {
	endpoint, err := url.Parse(raw)
	if err != nil || (endpoint.Scheme != "ws" && endpoint.Scheme != "wss") || endpoint.Hostname() == "" ||
		endpoint.User != nil || endpoint.ForceQuery || endpoint.RawQuery != "" || strings.Contains(raw, "#") {
		return nil, errors.New("parse AI_GATEWAY_ASR_ENDPOINT: expected a ws or wss base URL without credentials, query, or fragment")
	}
	return endpoint, nil
}
