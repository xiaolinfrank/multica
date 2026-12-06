package tunnel

import (
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"
)

const (
	DefaultClientTag         = "tag:bayclaw-client"
	DefaultPreAuthTTLSeconds = 300
	MinPreAuthTTLSeconds     = 60
	MaxPreAuthTTLSeconds     = 3600
	DefaultHeadscaleTimeout  = 15 * time.Second
)

// Config holds immutable server-side settings for the optional desktop tunnel
// control plane. All fields are environment-driven and disabled by default.
type Config struct {
	Enabled           bool
	HeadscaleURL      string
	HeadscaleAPIKey   string
	HeadscaleUser     string
	ClientTag         string
	CanonicalHost     string
	LANAddr           string
	ServerTailnetAddr string
	BootstrapURL      string
	PreAuthTTLSeconds int
	AllowedEmails     []string
}

// Service pairs desktop tunnel configuration with its control-plane client.
type Service struct {
	Config Config
	Client ControlPlaneClient
}

// LoadConfigFromEnv loads desktop tunnel configuration from process env vars.
func LoadConfigFromEnv() (Config, error) {
	return LoadConfig(os.Getenv)
}

// LoadConfig loads desktop tunnel configuration using the provided lookup func.
func LoadConfig(getenv func(string) string) (Config, error) {
	cfg := Config{
		Enabled:           parseBoolEnv(getenv("DESKTOP_TUNNEL_ENABLED")),
		HeadscaleURL:      strings.TrimRight(strings.TrimSpace(getenv("DESKTOP_TUNNEL_HEADSCALE_URL")), "/"),
		HeadscaleAPIKey:   strings.TrimSpace(getenv("DESKTOP_TUNNEL_HEADSCALE_API_KEY")),
		HeadscaleUser:     strings.TrimSpace(getenv("DESKTOP_TUNNEL_HEADSCALE_USER")),
		ClientTag:         defaultIfEmpty(strings.TrimSpace(getenv("DESKTOP_TUNNEL_CLIENT_TAG")), DefaultClientTag),
		CanonicalHost:     strings.TrimSpace(getenv("DESKTOP_TUNNEL_CANONICAL_HOST")),
		LANAddr:           strings.TrimSpace(getenv("DESKTOP_TUNNEL_LAN_ADDR")),
		ServerTailnetAddr: strings.TrimSpace(getenv("DESKTOP_TUNNEL_SERVER_TAILNET_ADDR")),
		BootstrapURL:      strings.TrimRight(strings.TrimSpace(getenv("DESKTOP_TUNNEL_BOOTSTRAP_URL")), "/"),
		PreAuthTTLSeconds: DefaultPreAuthTTLSeconds,
		AllowedEmails:     parseEmailList(getenv("DESKTOP_TUNNEL_ALLOWED_EMAILS")),
	}

	if rawTTL := strings.TrimSpace(getenv("DESKTOP_TUNNEL_PREAUTH_TTL_SECONDS")); rawTTL != "" {
		v, err := strconv.Atoi(rawTTL)
		if err != nil || v < MinPreAuthTTLSeconds || v > MaxPreAuthTTLSeconds {
			return Config{}, fmt.Errorf(
				"parse DESKTOP_TUNNEL_PREAUTH_TTL_SECONDS: must be an integer between %d and %d",
				MinPreAuthTTLSeconds,
				MaxPreAuthTTLSeconds,
			)
		}
		cfg.PreAuthTTLSeconds = v
	}

	return cfg, nil
}

// NewService constructs a Service, instantiating a HeadscaleClient when tunnel
// enrollment is enabled and no custom ControlPlaneClient was injected.
func NewService(cfg Config, client ControlPlaneClient) *Service {
	cfg.HeadscaleURL = strings.TrimRight(strings.TrimSpace(cfg.HeadscaleURL), "/")
	cfg.HeadscaleAPIKey = strings.TrimSpace(cfg.HeadscaleAPIKey)
	cfg.HeadscaleUser = strings.TrimSpace(cfg.HeadscaleUser)
	cfg.ClientTag = defaultIfEmpty(strings.TrimSpace(cfg.ClientTag), DefaultClientTag)
	cfg.CanonicalHost = strings.TrimSpace(cfg.CanonicalHost)
	cfg.LANAddr = strings.TrimSpace(cfg.LANAddr)
	cfg.ServerTailnetAddr = strings.TrimSpace(cfg.ServerTailnetAddr)
	cfg.BootstrapURL = strings.TrimRight(strings.TrimSpace(cfg.BootstrapURL), "/")
	if cfg.PreAuthTTLSeconds <= 0 {
		cfg.PreAuthTTLSeconds = DefaultPreAuthTTLSeconds
	}

	if client == nil && cfg.Enabled && cfg.HeadscaleURL != "" && cfg.HeadscaleAPIKey != "" && cfg.HeadscaleUser != "" {
		client = NewHeadscaleClient(cfg.HeadscaleURL, cfg.HeadscaleAPIKey, cfg.HeadscaleUser, nil)
	}

	return &Service{
		Config: cfg,
		Client: client,
	}
}

// PreAuthTTL returns the configured one-time pre-auth key lifetime.
func (c Config) PreAuthTTL() time.Duration {
	ttl := c.PreAuthTTLSeconds
	if ttl < MinPreAuthTTLSeconds || ttl > MaxPreAuthTTLSeconds {
		ttl = DefaultPreAuthTTLSeconds
	}
	return time.Duration(ttl) * time.Second
}

// IsEmailAllowed reports whether email is permitted to enroll in the desktop
// tunnel. When AllowedEmails is empty, all active users are permitted.
func (c Config) IsEmailAllowed(email string) bool {
	if len(c.AllowedEmails) == 0 {
		return true
	}
	normalized := strings.ToLower(strings.TrimSpace(email))
	if normalized == "" {
		return false
	}
	for _, allowed := range c.AllowedEmails {
		if strings.ToLower(strings.TrimSpace(allowed)) == normalized {
			return true
		}
	}
	return false
}

func parseBoolEnv(raw string) bool {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "1", "true", "yes", "on":
		return true
	default:
		return false
	}
}

func defaultIfEmpty(value, fallback string) string {
	if value == "" {
		return fallback
	}
	return value
}

func parseEmailList(raw string) []string {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	parts := strings.Split(raw, ",")
	seen := make(map[string]struct{}, len(parts))
	out := make([]string, 0, len(parts))
	for _, part := range parts {
		email := strings.ToLower(strings.TrimSpace(part))
		if email == "" {
			continue
		}
		if _, dup := seen[email]; dup {
			continue
		}
		seen[email] = struct{}{}
		out = append(out, email)
	}
	return out
}
