package dialer

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/multica-ai/multica/apps/desktop-shell/netd/internal/tunnel"
)

// State represents the active network transport state reported by bayclaw-netd.
type State string

const (
	StateStarting  State = "starting"
	StateLAN       State = "lan"
	StateTsnetP2P  State = "tsnet_p2p"
	StateTsnetDERP State = "tsnet_derp"
	StateOffline   State = "offline"
)

const (
	DefaultLanProbeTimeout  = 400 * time.Millisecond
	DefaultFailbackInterval = 30 * time.Second
	DefaultIdleReapDuration = 3 * time.Second
	DefaultReapInterval     = 1 * time.Second
	DefaultLNPThreshold     = 15 * time.Millisecond
	failbackRequiredOKs     = 2
)

var (
	rfc1918Prefixes = []netip.Prefix{
		netip.MustParsePrefix("10.0.0.0/8"),
		netip.MustParsePrefix("172.16.0.0/12"),
		netip.MustParsePrefix("192.168.0.0/16"),
	}
)

// NetworkStatus matches the /_local/status response schema.
type NetworkStatus struct {
	State                    State  `json:"state"`
	Enrolled                 bool   `json:"enrolled"`
	TunnelReady              bool   `json:"tunnelReady"`
	Relay                    string `json:"relay"`
	TailscaleIP              string `json:"tailscaleIp"`
	LanBlockedByOSPermission bool   `json:"lanBlockedByOSPermission"`
	CanonicalHost            string `json:"canonicalHost"`
	LanAddr                  string `json:"lanAddr"`
	TailnetAddr              string `json:"tailnetAddr"`
	ProxyPort                int    `json:"proxyPort"`
	ActiveLanConns           int    `json:"activeLanConns"`
	ActiveTunnelConns        int    `json:"activeTunnelConns"`
	RttMs                    int64  `json:"rttMs"`
	LastCheckedAt            string `json:"lastCheckedAt"`
	LastError                string `json:"lastError"`
}

// Config configures a SmartDialer instance.
type Config struct {
	CanonicalHost    string
	LanAddr          string
	TailnetAddr      string
	StateDir         string
	LanProbeTimeout  time.Duration
	FailbackInterval time.Duration
	IdleReapDuration time.Duration
	ReapInterval     time.Duration
	LNPThreshold     time.Duration
	LanDialFunc      func(ctx context.Context, network, addr string) (net.Conn, error)
	NowFunc          func() time.Time
}

// ConfigUpdate carries optional dynamic target updates from /_local/config.
type ConfigUpdate struct {
	CanonicalHost *string `json:"canonicalHost,omitempty"`
	LanAddr       *string `json:"lanAddr,omitempty"`
	TailnetAddr   *string `json:"tailnetAddr,omitempty"`
}

// EnrollRequest carries enrollment parameters from /_local/enroll.
type EnrollRequest struct {
	ControlURL    string `json:"controlUrl"`
	PreAuthKey    string `json:"preAuthKey"`
	Hostname      string `json:"hostname"`
	CanonicalHost string `json:"canonicalHost,omitempty"`
	LanAddr       string `json:"lanAddr,omitempty"`
	TailnetAddr   string `json:"tailnetAddr,omitempty"`
}

type targetAddrSetter interface {
	SetTargetAddr(addr string)
}

// SmartDialer implements LAN-first dialing with macOS Local Network Privacy detection,
// automatic fallback to TunnelDialer, hysteresis failback, and idle tunnel reaping.
type SmartDialer struct {
	tunnel           tunnel.TunnelDialer
	stateDir         string
	lanProbeTimeout  time.Duration
	failbackInterval time.Duration
	idleReapDuration time.Duration
	reapInterval     time.Duration
	lnpThreshold     time.Duration
	lanDial          func(ctx context.Context, network, addr string) (net.Conn, error)
	now              func() time.Time

	mu                       sync.RWMutex
	state                    State
	canonicalHost            string
	lanAddr                  string
	tailnetAddr              string
	proxyPort                int
	lanBlockedByOSPermission bool
	consecutiveLanOK         int
	rttMs                    int64
	lastCheckedAt            string
	lastError                string

	activeLanConns    map[*TrackedTunnel]struct{}
	activeTunnelConns map[*TrackedTunnel]struct{}

	loopMu     sync.Mutex
	loopCancel context.CancelFunc
	loopWG     sync.WaitGroup
}

// New creates a new SmartDialer with sensible defaults.
func New(cfg Config, tun tunnel.TunnelDialer) *SmartDialer {
	if cfg.LanProbeTimeout <= 0 {
		cfg.LanProbeTimeout = DefaultLanProbeTimeout
	}
	if cfg.FailbackInterval <= 0 {
		cfg.FailbackInterval = DefaultFailbackInterval
	}
	if cfg.IdleReapDuration <= 0 {
		cfg.IdleReapDuration = DefaultIdleReapDuration
	}
	if cfg.ReapInterval <= 0 {
		cfg.ReapInterval = DefaultReapInterval
	}
	if cfg.LNPThreshold <= 0 {
		cfg.LNPThreshold = DefaultLNPThreshold
	}
	if cfg.NowFunc == nil {
		cfg.NowFunc = time.Now
	}
	lanDial := cfg.LanDialFunc
	if lanDial == nil {
		// Direct net.Dialer bypasses HTTP_PROXY/HTTPS_PROXY environment variables.
		nd := &net.Dialer{Timeout: cfg.LanProbeTimeout}
		lanDial = nd.DialContext
	}

	d := &SmartDialer{
		tunnel:            tun,
		stateDir:          cfg.StateDir,
		lanProbeTimeout:   cfg.LanProbeTimeout,
		failbackInterval:  cfg.FailbackInterval,
		idleReapDuration:  cfg.IdleReapDuration,
		reapInterval:      cfg.ReapInterval,
		lnpThreshold:      cfg.LNPThreshold,
		lanDial:           lanDial,
		now:               cfg.NowFunc,
		state:             StateStarting,
		canonicalHost:     strings.TrimSpace(cfg.CanonicalHost),
		lanAddr:           strings.TrimSpace(cfg.LanAddr),
		tailnetAddr:       strings.TrimSpace(cfg.TailnetAddr),
		activeLanConns:    make(map[*TrackedTunnel]struct{}),
		activeTunnelConns: make(map[*TrackedTunnel]struct{}),
	}

	if setter, ok := tun.(targetAddrSetter); ok && d.tailnetAddr != "" {
		setter.SetTargetAddr(d.tailnetAddr)
	}
	return d
}

// StartBackground launches the failback probe loop and the idle tunnel reaper.
func (d *SmartDialer) StartBackground(parent context.Context) {
	d.loopMu.Lock()
	defer d.loopMu.Unlock()

	if d.loopCancel != nil {
		return
	}
	ctx, cancel := context.WithCancel(parent)
	d.loopCancel = cancel

	d.loopWG.Add(2)
	go func() {
		defer d.loopWG.Done()
		d.failbackLoop(ctx)
	}()
	go func() {
		defer d.loopWG.Done()
		d.reapLoop(ctx)
	}()
}

// Close stops background loops. It does not close the injected TunnelDialer
// so the caller retains ownership of tunnel lifecycle.
func (d *SmartDialer) Close() error {
	d.loopMu.Lock()
	cancel := d.loopCancel
	d.loopCancel = nil
	d.loopMu.Unlock()

	if cancel != nil {
		cancel()
		d.loopWG.Wait()
	}
	return nil
}

// SetProxyPort records the bound local CONNECT proxy port reported in Status().
func (d *SmartDialer) SetProxyPort(port int) {
	d.mu.Lock()
	d.proxyPort = port
	d.mu.Unlock()
}

// TargetConfig returns the current (canonicalHost, lanAddr, tailnetAddr).
func (d *SmartDialer) TargetConfig() (canonicalHost, lanAddr, tailnetAddr string) {
	d.mu.RLock()
	defer d.mu.RUnlock()
	return d.canonicalHost, d.lanAddr, d.tailnetAddr
}

// DialTarget dials the configured backend (LAN-first when in lan/starting state,
// falling back immediately to TunnelDialer on failure, or dialing TunnelDialer
// directly when in tsnet_* state). The returned net.Conn is a *TrackedTunnel.
func (d *SmartDialer) DialTarget(ctx context.Context) (net.Conn, error) {
	d.mu.RLock()
	state := d.state
	lanAddr := d.lanAddr
	tailnetAddr := d.tailnetAddr
	d.mu.RUnlock()

	var lanErr error
	tryLANFirst := lanAddr != "" && (state == StateLAN || state == StateStarting)
	if tryLANFirst {
		conn, elapsed, err := d.dialLAN(ctx, lanAddr)
		if err == nil {
			d.mu.Lock()
			d.state = StateLAN
			d.lanBlockedByOSPermission = false
			d.consecutiveLanOK = failbackRequiredOKs
			d.rttMs = elapsed.Milliseconds()
			d.lastCheckedAt = d.now().UTC().Format(time.RFC3339)
			d.lastError = ""
			d.mu.Unlock()
			return d.trackConn(conn, RouteLAN), nil
		}

		lanErr = err
		blocked := isLNPBlock(lanAddr, err, elapsed, d.lnpThreshold)
		d.mu.Lock()
		d.consecutiveLanOK = 0
		if blocked {
			d.lanBlockedByOSPermission = true
		}
		d.lastCheckedAt = d.now().UTC().Format(time.RFC3339)
		d.lastError = err.Error()
		d.mu.Unlock()
	}

	// Fall back to userspace tunnel (or use it directly when in tsnet_* / offline).
	var tunnelErr error
	if d.tunnel != nil && tailnetAddr != "" {
		ts := d.tunnelStatus()
		if ts.Enrolled {
			start := d.now()
			conn, err := d.tunnel.DialContext(ctx, "tcp", tailnetAddr)
			elapsed := d.now().Sub(start)
			if err == nil {
				tsAfter := d.tunnelStatus()
				nextState := stateFromTunnelStatus(tsAfter)
				d.mu.Lock()
				d.state = nextState
				d.rttMs = elapsed.Milliseconds()
				d.lastCheckedAt = d.now().UTC().Format(time.RFC3339)
				d.lastError = ""
				d.mu.Unlock()
				return d.trackConn(conn, RouteTunnel), nil
			}
			tunnelErr = err
		}
	}

	// If we didn't try LAN first (e.g. tunnel dropped after returning to office LAN, or offline), try LAN now.
	if !tryLANFirst && lanAddr != "" {
		conn, elapsed, err := d.dialLAN(ctx, lanAddr)
		if err == nil {
			d.mu.Lock()
			d.state = StateLAN
			d.lanBlockedByOSPermission = false
			d.consecutiveLanOK = failbackRequiredOKs
			d.rttMs = elapsed.Milliseconds()
			d.lastCheckedAt = d.now().UTC().Format(time.RFC3339)
			d.lastError = ""
			d.mu.Unlock()
			return d.trackConn(conn, RouteLAN), nil
		}
		lanErr = err
		blocked := isLNPBlock(lanAddr, err, elapsed, d.lnpThreshold)
		d.mu.Lock()
		d.consecutiveLanOK = 0
		if blocked {
			d.lanBlockedByOSPermission = true
		}
		d.state = StateOffline
		d.lastCheckedAt = d.now().UTC().Format(time.RFC3339)
		d.lastError = err.Error()
		d.mu.Unlock()
	}

	d.mu.Lock()
	d.state = StateOffline
	d.lastCheckedAt = d.now().UTC().Format(time.RFC3339)
	switch {
	case tunnelErr != nil:
		d.lastError = tunnelErr.Error()
	case lanErr != nil:
		d.lastError = lanErr.Error()
	case d.lastError == "":
		d.lastError = "no reachable LAN or tailnet target"
	}
	d.mu.Unlock()

	if lanErr != nil && tunnelErr != nil {
		return nil, fmt.Errorf("lan dial failed (%v); tunnel dial failed: %w", lanErr, tunnelErr)
	}
	if tunnelErr != nil {
		return nil, fmt.Errorf("tunnel dial failed: %w", tunnelErr)
	}
	if lanErr != nil {
		return nil, fmt.Errorf("lan dial failed and tunnel unavailable: %w", lanErr)
	}
	return nil, errors.New("no reachable LAN or tailnet target")
}

// ProbeNow immediately probes LAN reachability (if configured) and returns the updated status.
func (d *SmartDialer) ProbeNow(ctx context.Context) NetworkStatus {
	d.probeOnce(ctx)
	return d.Status()
}

// UpdateConfig dynamically updates target configuration and triggers a probe.
func (d *SmartDialer) UpdateConfig(ctx context.Context, update ConfigUpdate) NetworkStatus {
	d.mu.Lock()
	lanChanged := false
	tailnetChanged := false
	if update.CanonicalHost != nil {
		d.canonicalHost = strings.TrimSpace(*update.CanonicalHost)
	}
	if update.LanAddr != nil {
		next := strings.TrimSpace(*update.LanAddr)
		if next != d.lanAddr {
			d.lanAddr = next
			d.consecutiveLanOK = 0
			d.lanBlockedByOSPermission = false
			lanChanged = true
		}
	}
	if update.TailnetAddr != nil {
		next := strings.TrimSpace(*update.TailnetAddr)
		if next != d.tailnetAddr {
			d.tailnetAddr = next
			tailnetChanged = true
		}
	}
	canonicalHost := d.canonicalHost
	lanAddr := d.lanAddr
	tailnetAddr := d.tailnetAddr
	if lanChanged && lanAddr == "" && d.state == StateLAN {
		d.state = StateOffline
	}
	d.mu.Unlock()

	if tailnetChanged {
		if setter, ok := d.tunnel.(targetAddrSetter); ok {
			setter.SetTargetAddr(tailnetAddr)
		}
	}

	// Keep non-secret metadata in sync if tunnel-meta.json already exists.
	if d.stateDir != "" {
		if meta, ok, err := tunnel.LoadMeta(d.stateDir); err == nil && ok {
			meta.CanonicalHost = canonicalHost
			meta.LanAddr = lanAddr
			meta.TailnetAddr = tailnetAddr
			_ = tunnel.SaveMeta(d.stateDir, meta)
		}
	}

	d.probeOnce(ctx)
	return d.Status()
}

// Enroll persists non-secret metadata to tunnel-meta.json (never writing PreAuthKey)
// and starts the underlying TunnelDialer.
func (d *SmartDialer) Enroll(ctx context.Context, req EnrollRequest) (NetworkStatus, error) {
	controlURL := strings.TrimSpace(req.ControlURL)
	hostname := strings.TrimSpace(req.Hostname)
	if controlURL == "" {
		return d.Status(), errors.New("controlUrl is required")
	}
	if hostname == "" {
		return d.Status(), errors.New("hostname is required")
	}
	if d.tunnel == nil {
		return d.Status(), errors.New("tunnel dialer not configured")
	}

	d.mu.Lock()
	if strings.TrimSpace(req.CanonicalHost) != "" {
		d.canonicalHost = strings.TrimSpace(req.CanonicalHost)
	}
	if strings.TrimSpace(req.LanAddr) != "" {
		d.lanAddr = strings.TrimSpace(req.LanAddr)
	}
	if strings.TrimSpace(req.TailnetAddr) != "" {
		d.tailnetAddr = strings.TrimSpace(req.TailnetAddr)
	}
	canonicalHost := d.canonicalHost
	lanAddr := d.lanAddr
	tailnetAddr := d.tailnetAddr
	d.mu.Unlock()

	if setter, ok := d.tunnel.(targetAddrSetter); ok && tailnetAddr != "" {
		setter.SetTargetAddr(tailnetAddr)
	}

	enrollCfg := tunnel.EnrollConfig{
		ControlURL:  controlURL,
		PreAuthKey:  req.PreAuthKey,
		Hostname:    hostname,
		TailnetAddr: tailnetAddr,
	}
	if err := d.tunnel.Start(ctx, enrollCfg); err != nil {
		safeErr := sanitizeError(err, req.PreAuthKey)
		d.mu.Lock()
		d.lastError = safeErr
		d.mu.Unlock()
		return d.Status(), errors.New(safeErr)
	}

	// Persist ONLY non-secret metadata once enrollment succeeds. PreAuthKey is never written to disk.
	if d.stateDir != "" {
		meta := tunnel.Meta{
			ControlURL:    controlURL,
			Hostname:      hostname,
			CanonicalHost: canonicalHost,
			LanAddr:       lanAddr,
			TailnetAddr:   tailnetAddr,
		}
		if err := tunnel.SaveMeta(d.stateDir, meta); err != nil {
			d.mu.Lock()
			d.lastError = err.Error()
			d.mu.Unlock()
			return d.Status(), err
		}
	}

	ts := d.tunnelStatus()
	d.mu.Lock()
	if d.state != StateLAN && ts.Ready && d.tailnetAddr != "" {
		d.state = stateFromTunnelStatus(ts)
	}
	d.lastError = ""
	d.mu.Unlock()

	return d.Status(), nil
}

// ResetTunnel resets the underlying tunnel, deletes local tsnet state and metadata,
// and closes any active tunnel connections.
func (d *SmartDialer) ResetTunnel(ctx context.Context) (NetworkStatus, error) {
	var resetErr error
	if d.tunnel != nil {
		resetErr = d.tunnel.Reset(ctx)
	}
	if d.stateDir != "" {
		if err := tunnel.DeleteMeta(d.stateDir); err != nil {
			resetErr = errors.Join(resetErr, err)
		}
	}

	// Close all active tunnel connections since the tunnel identity was reset.
	d.mu.Lock()
	toClose := make([]*TrackedTunnel, 0, len(d.activeTunnelConns))
	for c := range d.activeTunnelConns {
		toClose = append(toClose, c)
	}
	if d.state == StateTsnetP2P || d.state == StateTsnetDERP {
		d.state = StateOffline
	}
	if resetErr != nil {
		d.lastError = resetErr.Error()
	} else {
		d.lastError = ""
	}
	d.mu.Unlock()

	for _, c := range toClose {
		_ = c.Close()
	}

	return d.Status(), resetErr
}

// Status returns a consistent snapshot of the current NetworkStatus.
func (d *SmartDialer) Status() NetworkStatus {
	ts := d.tunnelStatus()

	d.mu.RLock()
	state := d.state
	lanAddr := d.lanAddr
	tailnetAddr := d.tailnetAddr
	lastErr := d.lastError
	status := NetworkStatus{
		State:                    state,
		Enrolled:                 ts.Enrolled,
		TunnelReady:              ts.Ready,
		Relay:                    ts.Relay,
		TailscaleIP:              ts.TailscaleIP,
		LanBlockedByOSPermission: d.lanBlockedByOSPermission,
		CanonicalHost:            d.canonicalHost,
		LanAddr:                  lanAddr,
		TailnetAddr:              tailnetAddr,
		ProxyPort:                d.proxyPort,
		ActiveLanConns:           len(d.activeLanConns),
		ActiveTunnelConns:        len(d.activeTunnelConns),
		RttMs:                    d.rttMs,
		LastCheckedAt:            d.lastCheckedAt,
		LastError:                lastErr,
	}
	d.mu.RUnlock()

	// Dynamically reflect P2P/DERP changes while on tunnel transport.
	if (status.State == StateTsnetP2P || status.State == StateTsnetDERP) && ts.Ready {
		status.State = stateFromTunnelStatus(ts)
	} else if status.State == StateStarting && lanAddr == "" && ts.Ready && tailnetAddr != "" {
		status.State = stateFromTunnelStatus(ts)
	}
	if status.LastError == "" && ts.LastError != "" && status.State != StateLAN {
		status.LastError = ts.LastError
	}
	return status
}

func (d *SmartDialer) failbackLoop(ctx context.Context) {
	ticker := time.NewTicker(d.failbackInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			d.mu.RLock()
			shouldProbe := d.lanAddr != "" && (d.state == StateStarting || d.state == StateTsnetP2P || d.state == StateTsnetDERP || d.state == StateOffline)
			d.mu.RUnlock()
			if shouldProbe {
				d.probeOnce(ctx)
			}
		}
	}
}

func (d *SmartDialer) reapLoop(ctx context.Context) {
	ticker := time.NewTicker(d.reapInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			d.reapIdleTunnels()
		}
	}
}

// reapIdleTunnels closes only tsnet-routed tunnels that have been idle for at least
// idleReapDuration while the active mode is LAN. Active streaming tunnels are never closed.
func (d *SmartDialer) reapIdleTunnels() int {
	now := d.now()

	d.mu.RLock()
	if d.state != StateLAN || len(d.activeTunnelConns) == 0 {
		d.mu.RUnlock()
		return 0
	}
	var stale []*TrackedTunnel
	for c := range d.activeTunnelConns {
		if c.IdleDuration(now) >= d.idleReapDuration {
			stale = append(stale, c)
		}
	}
	d.mu.RUnlock()

	for _, c := range stale {
		_ = c.Close()
	}
	return len(stale)
}

func (d *SmartDialer) probeOnce(ctx context.Context) {
	d.mu.RLock()
	lanAddr := d.lanAddr
	tailnetAddr := d.tailnetAddr
	d.mu.RUnlock()

	if lanAddr == "" {
		ts := d.tunnelStatus()
		d.mu.Lock()
		d.lastCheckedAt = d.now().UTC().Format(time.RFC3339)
		if ts.Ready && tailnetAddr != "" {
			d.state = stateFromTunnelStatus(ts)
			d.lastError = ""
		} else if ts.Mode == tunnel.ModeStarting {
			d.state = StateStarting
		} else {
			d.state = StateOffline
		}
		d.mu.Unlock()
		return
	}

	conn, elapsed, err := d.dialLAN(ctx, lanAddr)
	if err == nil {
		_ = conn.Close()
		d.mu.Lock()
		d.lanBlockedByOSPermission = false
		d.rttMs = elapsed.Milliseconds()
		d.lastCheckedAt = d.now().UTC().Format(time.RFC3339)
		d.lastError = ""
		switch d.state {
		case StateTsnetP2P, StateTsnetDERP:
			d.consecutiveLanOK++
			if d.consecutiveLanOK >= failbackRequiredOKs {
				d.state = StateLAN
			}
		case StateStarting, StateOffline, StateLAN:
			d.consecutiveLanOK = failbackRequiredOKs
			d.state = StateLAN
		}
		d.mu.Unlock()
		return
	}

	blocked := isLNPBlock(lanAddr, err, elapsed, d.lnpThreshold)
	ts := d.tunnelStatus()

	d.mu.Lock()
	d.consecutiveLanOK = 0
	d.lastCheckedAt = d.now().UTC().Format(time.RFC3339)
	d.lastError = err.Error()
	if blocked {
		d.lanBlockedByOSPermission = true
	}
	if ts.Ready && d.tailnetAddr != "" {
		d.state = stateFromTunnelStatus(ts)
	} else if d.state == StateStarting && ts.Mode == tunnel.ModeStarting {
		// Remain in starting while tunnel is still coming up.
	} else {
		d.state = StateOffline
	}
	d.mu.Unlock()
}

func (d *SmartDialer) dialLAN(ctx context.Context, addr string) (net.Conn, time.Duration, error) {
	probeCtx, cancel := context.WithTimeout(ctx, d.lanProbeTimeout)
	defer cancel()

	start := d.now()
	conn, err := d.lanDial(probeCtx, "tcp", addr)
	elapsed := d.now().Sub(start)
	return conn, elapsed, err
}

func (d *SmartDialer) trackConn(conn net.Conn, route RouteKind) *TrackedTunnel {
	var tracked *TrackedTunnel
	tracked = NewTrackedTunnel(conn, route, d.now, func() {
		d.mu.Lock()
		switch route {
		case RouteLAN:
			delete(d.activeLanConns, tracked)
		case RouteTunnel:
			delete(d.activeTunnelConns, tracked)
		}
		d.mu.Unlock()
	})

	d.mu.Lock()
	switch route {
	case RouteLAN:
		d.activeLanConns[tracked] = struct{}{}
	case RouteTunnel:
		d.activeTunnelConns[tracked] = struct{}{}
	}
	d.mu.Unlock()

	return tracked
}

func (d *SmartDialer) tunnelStatus() tunnel.TunnelStatus {
	if d.tunnel == nil {
		return tunnel.TunnelStatus{Mode: tunnel.ModeOffline}
	}
	return d.tunnel.Status()
}

func stateFromTunnelStatus(ts tunnel.TunnelStatus) State {
	if ts.Mode == tunnel.ModeP2P {
		return StateTsnetP2P
	}
	return StateTsnetDERP
}

// isLNPBlock detects macOS Local Network Privacy immediate rejections:
// RFC-1918 private target failing in < threshold (15ms) with EHOSTUNREACH or EPERM.
func isLNPBlock(addr string, err error, elapsed, threshold time.Duration) bool {
	if err == nil || elapsed >= threshold {
		return false
	}
	if !isRFC1918Addr(addr) {
		return false
	}
	return errors.Is(err, syscall.EHOSTUNREACH) || errors.Is(err, syscall.EPERM)
}

func isRFC1918Addr(addr string) bool {
	host := strings.TrimSpace(addr)
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	ip, err := netip.ParseAddr(host)
	if err != nil {
		return false
	}
	ip = ip.Unmap()
	for _, prefix := range rfc1918Prefixes {
		if prefix.Contains(ip) {
			return true
		}
	}
	return false
}

func sanitizeError(err error, secret string) string {
	if err == nil {
		return ""
	}
	msg := err.Error()
	if secret != "" {
		msg = strings.ReplaceAll(msg, secret, "[REDACTED]")
	}
	return msg
}
