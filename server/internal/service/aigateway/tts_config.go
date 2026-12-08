package aigateway

import (
	"errors"
	"net/url"
	"strconv"
	"strings"
)

const TTSProviderTencent = "tencent-tts"

// TTSConfig holds server-side speech synthesis settings.
type TTSConfig struct {
	Provider       string
	Endpoint       string
	Region         string
	SecretID       string `json:"-"`
	SecretKey      string `json:"-"`
	Voice          string
	Voices         []string
	SampleRate     int
	Speed          float64
	DailyChars     int64
	TimeoutSeconds int
}

func (c TTSConfig) String() string { return "TTSConfig{provider=" + c.Provider + "}" }

func (c TTSConfig) GoString() string { return c.String() }

func (c TTSConfig) Configured() bool {
	return c.Provider == TTSProviderTencent && c.SecretID != "" && c.SecretKey != ""
}

func (c TTSConfig) withDefaults() TTSConfig {
	c.Endpoint = defaultIfEmpty(c.Endpoint, "https://tts.tencentcloudapi.com")
	c.Region = defaultIfEmpty(c.Region, "ap-shanghai")
	c.Voice = defaultIfEmpty(c.Voice, "403010")
	if c.SampleRate == 0 {
		c.SampleRate = 24000
	}
	if c.DailyChars == 0 {
		c.DailyChars = 5000
	}
	if c.TimeoutSeconds == 0 {
		c.TimeoutSeconds = 15
	}
	return c
}

func loadTTSConfig(getenv func(string) string) (TTSConfig, error) {
	get := func(suffix string) string { return strings.TrimSpace(getenv("AI_GATEWAY_TTS_" + suffix)) }
	cfg := TTSConfig{
		Provider: get("PROVIDER"), Endpoint: get("ENDPOINT"), Region: get("REGION"),
		SecretID: get("SECRET_ID"), SecretKey: get("SECRET_KEY"), Voice: get("VOICE"),
	}.withDefaults()
	switch cfg.Provider {
	case "":
	case TTSProviderTencent:
		if !cfg.Configured() {
			return TTSConfig{}, errors.New("AI_GATEWAY_TTS_PROVIDER requires AI_GATEWAY_TTS_SECRET_ID and AI_GATEWAY_TTS_SECRET_KEY")
		}
	default:
		return TTSConfig{}, errors.New("unsupported AI_GATEWAY_TTS_PROVIDER")
	}
	endpoint, err := url.Parse(cfg.Endpoint)
	if err != nil || (endpoint.Scheme != "http" && endpoint.Scheme != "https") || endpoint.Hostname() == "" ||
		endpoint.User != nil || endpoint.ForceQuery || endpoint.RawQuery != "" || strings.Contains(cfg.Endpoint, "#") ||
		(endpoint.EscapedPath() != "" && endpoint.EscapedPath() != "/") {
		return TTSConfig{}, errors.New("parse AI_GATEWAY_TTS_ENDPOINT: expected an HTTP or HTTPS origin")
	}
	if !validTTSVoice(cfg.Voice) {
		return TTSConfig{}, errors.New("AI_GATEWAY_TTS_VOICE must be a positive decimal integer")
	}
	if raw := get("VOICES"); raw != "" {
		for _, voice := range strings.Split(raw, ",") {
			voice = strings.TrimSpace(voice)
			if !validTTSVoice(voice) {
				return TTSConfig{}, errors.New("AI_GATEWAY_TTS_VOICES must contain positive decimal integers")
			}
			cfg.Voices = append(cfg.Voices, voice)
		}
	}
	if raw := get("SAMPLE_RATE"); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || (n != 8000 && n != 16000 && n != 24000) {
			return TTSConfig{}, errors.New("AI_GATEWAY_TTS_SAMPLE_RATE must be 8000, 16000, or 24000")
		}
		cfg.SampleRate = n
	}
	if raw := get("SPEED"); raw != "" {
		n, err := strconv.ParseFloat(raw, 64)
		if err != nil || !ValidTTSSpeed(n) {
			return TTSConfig{}, errors.New("AI_GATEWAY_TTS_SPEED must be between -2 and 6")
		}
		cfg.Speed = n
	}
	if raw := get("DAILY_CHARS"); raw != "" {
		n, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || n <= 0 {
			return TTSConfig{}, errors.New("AI_GATEWAY_TTS_DAILY_CHARS must be a positive integer")
		}
		cfg.DailyChars = n
	}
	if raw := get("TIMEOUT_SECONDS"); raw != "" {
		n, err := strconv.ParseInt(raw, 10, 32)
		if err != nil || n <= 0 {
			return TTSConfig{}, errors.New("AI_GATEWAY_TTS_TIMEOUT_SECONDS must be a positive integer within the 32-bit range")
		}
		cfg.TimeoutSeconds = int(n)
	}
	return cfg, nil
}

func validTTSVoice(voice string) bool {
	n, err := strconv.ParseInt(voice, 10, 64)
	return err == nil && n > 0 && voice[0] != '+'
}

func ValidTTSSpeed(speed float64) bool { return speed >= -2 && speed <= 6 }
