package tunnel

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"os"
	"slices"
	"strings"
	"sync"
	"time"

	"tailscale.com/client/local"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tsnet"
	"tailscale.com/types/logger"
)

const statusQueryTimeout = 500 * time.Millisecond

// TsnetTunnel implements TunnelDialer backed by an embedded userspace tsnet.Server.
// It uses gVisor netstack (no TUN interface, no root privileges, no system network changes).
type TsnetTunnel struct {
	stateDir string

	// opMu serializes Start, Reset, and Close so tsnet.Server.Close is never called
	// before or concurrently with tsnet.Server.Start.
	opMu sync.Mutex

	mu          sync.RWMutex
	srv         *tsnet.Server
	lc          *local.Client
	targetAddr  string
	enrolled    bool
	ready       bool
	mode        string
	relay       string
	tailscaleIP string
	lastError   string
	upCancel    context.CancelFunc
}

// NewTsnetTunnel creates an idle TsnetTunnel rooted at stateDir.
func NewTsnetTunnel(stateDir string) *TsnetTunnel {
	return &TsnetTunnel{
		stateDir: stateDir,
		mode:     ModeOffline,
	}
}

// SetTargetAddr updates the target tailnet address used when classifying P2P vs DERP mode.
func (t *TsnetTunnel) SetTargetAddr(addr string) {
	t.mu.Lock()
	t.targetAddr = strings.TrimSpace(addr)
	t.mu.Unlock()
}

// Start initializes and brings up the embedded tsnet.Server using cfg.
func (t *TsnetTunnel) Start(ctx context.Context, cfg EnrollConfig) error {
	t.opMu.Lock()
	defer t.opMu.Unlock()

	if err := EnsureStateDir(t.stateDir); err != nil {
		t.setError(err)
		return err
	}
	tsDir := TsnetDir(t.stateDir)
	// Shut down any existing instance cleanly before starting a new one.
	t.closeLocked()

	freshEnroll := strings.TrimSpace(cfg.PreAuthKey) != ""
	if freshEnroll {
		// Clear any stale revoked node state before enrolling with a fresh PreAuthKey.
		if err := os.RemoveAll(tsDir); err != nil {
			err = fmt.Errorf("reset tsnet dir: %w", err)
			t.setError(err)
			return err
		}
	}
	if err := os.MkdirAll(tsDir, 0o700); err != nil {
		err = fmt.Errorf("create tsnet dir: %w", err)
		t.setError(err)
		return err
	}

	srv := &tsnet.Server{
		Dir:        tsDir,
		Hostname:   strings.TrimSpace(cfg.Hostname),
		ControlURL: strings.TrimSpace(cfg.ControlURL),
		AuthKey:    cfg.PreAuthKey,
		Logf:       logger.Discard,
		UserLogf:   logger.Discard,
	}

	upCtx, upCancel := context.WithCancel(ctx)
	t.mu.Lock()
	t.srv = srv
	t.lc = nil
	if strings.TrimSpace(cfg.TailnetAddr) != "" {
		t.targetAddr = strings.TrimSpace(cfg.TailnetAddr)
	}
	t.enrolled = !freshEnroll
	t.ready = false
	t.mode = ModeStarting
	t.relay = ""
	t.tailscaleIP = ""
	t.lastError = ""
	t.upCancel = upCancel
	t.mu.Unlock()

	if err := srv.Start(); err != nil {
		upCancel()
		t.mu.Lock()
		t.srv = nil
		t.upCancel = nil
		if freshEnroll {
			t.enrolled = false
		}
		t.ready = false
		t.mode = ModeOffline
		t.lastError = err.Error()
		t.mu.Unlock()
		return fmt.Errorf("tsnet start: %w", err)
	}

	lc, err := srv.LocalClient()
	if err == nil {
		t.mu.Lock()
		t.lc = lc
		t.mu.Unlock()
	}

	ipnSt, err := srv.Up(upCtx)
	upCancel()

	if err != nil {
		if freshEnroll {
			_ = t.closeLocked()
			_ = os.RemoveAll(tsDir)
		}
		t.mu.Lock()
		t.upCancel = nil
		if freshEnroll {
			t.enrolled = false
		}
		t.ready = false
		t.mode = ModeOffline
		t.lastError = err.Error()
		t.mu.Unlock()
		return fmt.Errorf("tsnet up: %w", err)
	}

	t.mu.Lock()
	t.upCancel = nil
	t.enrolled = true
	target := t.targetAddr
	classified := classifyIPNStatus(ipnSt, target, true)
	t.ready = classified.Ready
	t.mode = classified.Mode
	t.relay = classified.Relay
	t.tailscaleIP = classified.TailscaleIP
	t.lastError = ""
	t.mu.Unlock()

	return nil
}

// DialContext dials addr over the userspace tailnet.
func (t *TsnetTunnel) DialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	t.mu.RLock()
	srv := t.srv
	enrolled := t.enrolled
	t.mu.RUnlock()

	if !enrolled || srv == nil {
		return nil, errors.New("tsnet tunnel not started")
	}

	conn, err := srv.Dial(ctx, network, addr)
	if err != nil {
		t.mu.Lock()
		t.lastError = err.Error()
		t.mu.Unlock()
		return nil, err
	}
	return conn, nil
}

// Status returns the current tunnel status, querying LocalClient().Status() when active
// to distinguish direct P2P connections from DERP relay connections.
func (t *TsnetTunnel) Status() TunnelStatus {
	t.mu.RLock()
	lc := t.lc
	target := t.targetAddr
	enrolled := t.enrolled
	snapshot := TunnelStatus{
		Enrolled:    t.enrolled,
		Ready:       t.ready,
		Mode:        t.mode,
		Relay:       t.relay,
		TailscaleIP: t.tailscaleIP,
		LastError:   t.lastError,
	}
	t.mu.RUnlock()

	if !enrolled || lc == nil {
		return snapshot
	}

	ctx, cancel := context.WithTimeout(context.Background(), statusQueryTimeout)
	defer cancel()

	ipnSt, err := lc.Status(ctx)
	if err != nil || ipnSt == nil {
		return snapshot
	}

	live := classifyIPNStatus(ipnSt, target, enrolled)
	if live.LastError == "" {
		live.LastError = snapshot.LastError
	}

	t.mu.Lock()
	if t.enrolled {
		t.ready = live.Ready
		t.mode = live.Mode
		t.relay = live.Relay
		t.tailscaleIP = live.TailscaleIP
	}
	t.mu.Unlock()

	return live
}

// Reset stops the tsnet server and removes all persisted tsnet state and tunnel-meta.json.
func (t *TsnetTunnel) Reset(ctx context.Context) error {
	t.cancelInFlightUp()

	t.opMu.Lock()
	defer t.opMu.Unlock()

	closeErr := t.closeLocked()

	t.mu.Lock()
	t.enrolled = false
	t.ready = false
	t.mode = ModeOffline
	t.relay = ""
	t.tailscaleIP = ""
	t.lastError = ""
	t.mu.Unlock()

	var removeErr error
	if t.stateDir != "" {
		if err := os.RemoveAll(TsnetDir(t.stateDir)); err != nil {
			removeErr = fmt.Errorf("remove tsnet dir: %w", err)
		}
		if err := DeleteMeta(t.stateDir); err != nil {
			removeErr = errors.Join(removeErr, err)
		}
	}
	return errors.Join(closeErr, removeErr)
}

// Close stops the embedded tsnet.Server without deleting persisted state.
func (t *TsnetTunnel) Close() error {
	t.cancelInFlightUp()

	t.opMu.Lock()
	defer t.opMu.Unlock()

	return t.closeLocked()
}

func (t *TsnetTunnel) cancelInFlightUp() {
	t.mu.Lock()
	cancel := t.upCancel
	t.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

func (t *TsnetTunnel) closeLocked() error {
	t.mu.Lock()
	srv := t.srv
	cancel := t.upCancel
	t.srv = nil
	t.lc = nil
	t.upCancel = nil
	t.ready = false
	t.mode = ModeOffline
	t.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	if srv == nil {
		return nil
	}
	if err := srv.Close(); err != nil && !errors.Is(err, net.ErrClosed) {
		return err
	}
	return nil
}

func (t *TsnetTunnel) setError(err error) {
	if err == nil {
		return
	}
	t.mu.Lock()
	t.lastError = err.Error()
	t.mu.Unlock()
}

// classifyIPNStatus derives TunnelStatus from a Tailscale ipnstate.Status snapshot.
func classifyIPNStatus(st *ipnstate.Status, targetAddr string, enrolled bool) TunnelStatus {
	out := TunnelStatus{
		Enrolled: enrolled,
		Mode:     ModeOffline,
	}
	if st == nil {
		return out
	}

	out.TailscaleIP = pickTailscaleIP(st.TailscaleIPs)
	if st.Self != nil {
		out.Relay = st.Self.Relay
	}

	switch st.BackendState {
	case "Running":
		out.Ready = true
	case "Starting", "NeedsLogin":
		out.Ready = false
		out.Mode = ModeStarting
		return out
	default:
		out.Ready = false
		out.Mode = ModeOffline
		return out
	}

	peer := findTargetPeer(st, targetAddr)
	if peer != nil {
		if peer.Relay != "" {
			out.Relay = peer.Relay
		}
		if peer.CurAddr != "" {
			out.Mode = ModeP2P
		} else {
			out.Mode = ModeDERP
		}
		return out
	}

	// Node is running on the tailnet, but target peer has no active direct path yet.
	out.Mode = ModeDERP
	return out
}

func pickTailscaleIP(ips []netip.Addr) string {
	for _, ip := range ips {
		if ip.Is4() {
			return ip.String()
		}
	}
	if len(ips) > 0 {
		return ips[0].String()
	}
	return ""
}

func findTargetPeer(st *ipnstate.Status, targetAddr string) *ipnstate.PeerStatus {
	if st == nil || len(st.Peer) == 0 {
		return nil
	}
	targetHost := extractHost(targetAddr)
	if targetHost == "" {
		return nil
	}
	if ip, err := netip.ParseAddr(targetHost); err == nil {
		ip = ip.Unmap()
		for _, peer := range st.Peer {
			if peer == nil {
				continue
			}
			if slices.Contains(peer.TailscaleIPs, ip) {
				return peer
			}
		}
		return nil
	}

	normalized := strings.TrimSuffix(strings.ToLower(targetHost), ".")
	for _, peer := range st.Peer {
		if peer == nil {
			continue
		}
		dns := strings.TrimSuffix(strings.ToLower(peer.DNSName), ".")
		if dns != "" && dns == normalized {
			return peer
		}
		if strings.EqualFold(peer.HostName, normalized) {
			return peer
		}
	}
	return nil
}

func extractHost(addr string) string {
	addr = strings.TrimSpace(addr)
	if addr == "" {
		return ""
	}
	if host, _, err := net.SplitHostPort(addr); err == nil {
		return host
	}
	return addr
}
