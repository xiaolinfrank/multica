package dialer

import (
	"context"
	"errors"
	"io"
	"net"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/multica-ai/multica/apps/desktop-shell/netd/internal/tunnel"
)

type fakeTunnel struct {
	mu           sync.Mutex
	status       tunnel.TunnelStatus
	dialFn       func(ctx context.Context, network, addr string) (net.Conn, error)
	startFn      func(ctx context.Context, cfg tunnel.EnrollConfig) error
	resetCalled  int
	startCalled  int
	lastEnroll   tunnel.EnrollConfig
	dialCalls    int
	targetAddr   string
}

func (f *fakeTunnel) SetTargetAddr(addr string) {
	f.mu.Lock()
	f.targetAddr = addr
	f.mu.Unlock()
}

func (f *fakeTunnel) Start(ctx context.Context, cfg tunnel.EnrollConfig) error {
	f.mu.Lock()
	f.startCalled++
	f.lastEnroll = cfg
	fn := f.startFn
	f.mu.Unlock()
	if fn != nil {
		return fn(ctx, cfg)
	}
	f.mu.Lock()
	f.status.Enrolled = true
	f.status.Ready = true
	if f.status.Mode == "" || f.status.Mode == tunnel.ModeOffline {
		f.status.Mode = tunnel.ModeDERP
	}
	f.mu.Unlock()
	return nil
}

func (f *fakeTunnel) DialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	f.mu.Lock()
	f.dialCalls++
	fn := f.dialFn
	f.mu.Unlock()
	if fn != nil {
		return fn(ctx, network, addr)
	}
	c1, c2 := net.Pipe()
	go func() {
		_, _ = io.Copy(io.Discard, c2)
		_ = c2.Close()
	}()
	return c1, nil
}

func (f *fakeTunnel) Status() tunnel.TunnelStatus {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.status
}

func (f *fakeTunnel) Reset(ctx context.Context) error {
	f.mu.Lock()
	f.resetCalled++
	f.status = tunnel.TunnelStatus{Mode: tunnel.ModeOffline}
	f.mu.Unlock()
	return nil
}

func (f *fakeTunnel) Close() error { return nil }

func TestSmartDialerLANFirstAndFallbackToTunnel(t *testing.T) {
	var lanAvailable atomic.Bool
	lanAvailable.Store(true)

	var lanDials atomic.Int32
	ft := &fakeTunnel{
		status: tunnel.TunnelStatus{
			Enrolled:    true,
			Ready:       true,
			Mode:        tunnel.ModeP2P,
			Relay:       "gz",
			TailscaleIP: "100.64.0.3",
		},
	}

	d := New(Config{
		CanonicalHost: "bayclaw.example.com",
		LanAddr:       "10.0.0.10:13000",
		TailnetAddr:   "100.64.0.2:13000",
		LanDialFunc: func(ctx context.Context, network, addr string) (net.Conn, error) {
			lanDials.Add(1)
			if !lanAvailable.Load() {
				return nil, errors.New("connection refused")
			}
			c1, c2 := net.Pipe()
			go func() {
				_, _ = io.Copy(io.Discard, c2)
				_ = c2.Close()
			}()
			return c1, nil
		},
	}, ft)

	// Step 1: LAN succeeds first.
	conn1, err := d.DialTarget(context.Background())
	if err != nil {
		t.Fatalf("DialTarget on LAN: %v", err)
	}
	st := d.Status()
	if st.State != StateLAN {
		t.Fatalf("state = %q, want %q", st.State, StateLAN)
	}
	if st.ActiveLanConns != 1 || st.ActiveTunnelConns != 0 {
		t.Fatalf("conns = (lan:%d, tunnel:%d), want (1, 0)", st.ActiveLanConns, st.ActiveTunnelConns)
	}
	_ = conn1.Close()
	if st := d.Status(); st.ActiveLanConns != 0 {
		t.Fatalf("activeLanConns after close = %d, want 0", st.ActiveLanConns)
	}

	// Step 2: LAN breaks -> immediately falls back to TunnelDialer.
	lanAvailable.Store(false)
	conn2, err := d.DialTarget(context.Background())
	if err != nil {
		t.Fatalf("DialTarget fallback to tunnel: %v", err)
	}
	st = d.Status()
	if st.State != StateTsnetP2P {
		t.Fatalf("state after fallback = %q, want %q", st.State, StateTsnetP2P)
	}
	if st.ActiveTunnelConns != 1 {
		t.Fatalf("activeTunnelConns = %d, want 1", st.ActiveTunnelConns)
	}
	if ft.dialCalls != 1 {
		t.Fatalf("tunnel dialCalls = %d, want 1", ft.dialCalls)
	}
	_ = conn2.Close()
	if st := d.Status(); st.ActiveTunnelConns != 0 {
		t.Fatalf("activeTunnelConns after close = %d, want 0", st.ActiveTunnelConns)
	}
}

func TestSmartDialerMacOSLNPDetectionAndClearOnRecovery(t *testing.T) {
	var lanBlocked atomic.Bool
	lanBlocked.Store(true)

	ft := &fakeTunnel{
		status: tunnel.TunnelStatus{
			Enrolled:    true,
			Ready:       true,
			Mode:        tunnel.ModeDERP,
			Relay:       "gz",
			TailscaleIP: "100.64.0.3",
		},
	}

	d := New(Config{
		CanonicalHost: "bayclaw.example.com",
		LanAddr:       "192.168.1.50:13000", // RFC-1918
		TailnetAddr:   "100.64.0.2:13000",
		LNPThreshold:  15 * time.Millisecond,
		LanDialFunc: func(ctx context.Context, network, addr string) (net.Conn, error) {
			if lanBlocked.Load() {
				// Return syscall.EHOSTUNREACH immediately (< 15ms) simulating macOS Local Network Privacy.
				return nil, &net.OpError{
					Op:  "dial",
					Net: network,
					Err: syscall.EHOSTUNREACH,
				}
			}
			c1, c2 := net.Pipe()
			_ = c2.Close()
			return c1, nil
		},
	}, ft)

	conn, err := d.DialTarget(context.Background())
	if err != nil {
		t.Fatalf("DialTarget should fall back to tunnel on LNP EHOSTUNREACH: %v", err)
	}
	defer conn.Close()

	st := d.Status()
	if !st.LanBlockedByOSPermission {
		t.Fatalf("expected lanBlockedByOSPermission=true after <15ms EHOSTUNREACH on RFC-1918")
	}
	if st.State != StateTsnetDERP {
		t.Fatalf("state = %q, want %q", st.State, StateTsnetDERP)
	}

	// Once LAN succeeds on any probe, lanBlockedByOSPermission clears immediately.
	lanBlocked.Store(false)
	st = d.ProbeNow(context.Background())
	if st.LanBlockedByOSPermission {
		t.Fatalf("expected lanBlockedByOSPermission=false immediately after LAN probe succeeds")
	}
	// Still requires 2 consecutive successes to switch back from tsnet_derp to lan.
	if st.State != StateTsnetDERP {
		t.Fatalf("state after 1st probe = %q, want %q", st.State, StateTsnetDERP)
	}
}

func TestIsLNPBlockBoundaries(t *testing.T) {
	errHostUnreach := &net.OpError{Op: "dial", Net: "tcp", Err: syscall.EHOSTUNREACH}
	errPerm := &net.OpError{Op: "dial", Net: "tcp", Err: syscall.EPERM}

	if !isLNPBlock("10.0.0.10:13000", errHostUnreach, 2*time.Millisecond, 15*time.Millisecond) {
		t.Fatalf("expected 10.0.0.10 <15ms EHOSTUNREACH to be LNP block")
	}
	if !isLNPBlock("172.16.5.4:13000", errPerm, 5*time.Millisecond, 15*time.Millisecond) {
		t.Fatalf("expected 172.16.5.4 <15ms EPERM to be LNP block")
	}
	if isLNPBlock("10.0.0.10:13000", errHostUnreach, 20*time.Millisecond, 15*time.Millisecond) {
		t.Fatalf("expected >=15ms EHOSTUNREACH NOT to be LNP block")
	}
	if isLNPBlock("198.51.100.10:13000", errHostUnreach, 2*time.Millisecond, 15*time.Millisecond) {
		t.Fatalf("expected public IP NOT to be LNP block")
	}
}

func TestSmartDialerHysteresisFailbackRequiresTwoConsecutiveSuccesses(t *testing.T) {
	var lanOK atomic.Bool
	lanOK.Store(false)

	ft := &fakeTunnel{
		status: tunnel.TunnelStatus{
			Enrolled:    true,
			Ready:       true,
			Mode:        tunnel.ModeDERP,
			Relay:       "gz",
			TailscaleIP: "100.64.0.3",
		},
	}

	d := New(Config{
		CanonicalHost: "bayclaw.example.com",
		LanAddr:       "10.0.0.10:13000",
		TailnetAddr:   "100.64.0.2:13000",
		LanDialFunc: func(ctx context.Context, network, addr string) (net.Conn, error) {
			if !lanOK.Load() {
				return nil, errors.New("lan down")
			}
			c1, c2 := net.Pipe()
			_ = c2.Close()
			return c1, nil
		},
	}, ft)

	// Enter tsnet_derp via fallback.
	c, err := d.DialTarget(context.Background())
	if err != nil {
		t.Fatalf("DialTarget fallback: %v", err)
	}
	_ = c.Close()
	if got := d.Status().State; got != StateTsnetDERP {
		t.Fatalf("initial fallback state = %q, want %q", got, StateTsnetDERP)
	}

	// 1st LAN success -> must NOT switch to lan yet.
	lanOK.Store(true)
	if got := d.ProbeNow(context.Background()).State; got != StateTsnetDERP {
		t.Fatalf("after 1st LAN success state = %q, want %q", got, StateTsnetDERP)
	}

	// Single failure resets consecutive counter back to 0.
	lanOK.Store(false)
	if got := d.ProbeNow(context.Background()).State; got != StateTsnetDERP {
		t.Fatalf("after failure state = %q, want %q", got, StateTsnetDERP)
	}

	// 1st success after reset -> still tsnet_derp.
	lanOK.Store(true)
	if got := d.ProbeNow(context.Background()).State; got != StateTsnetDERP {
		t.Fatalf("after 1st post-reset success state = %q, want %q", got, StateTsnetDERP)
	}

	// Even if a tunnel dial happens between probe #1 and probe #2, consecutive count is preserved.
	c2, err := d.DialTarget(context.Background())
	if err != nil {
		t.Fatalf("intermediate tunnel dial: %v", err)
	}
	_ = c2.Close()

	// 2nd consecutive LAN success -> switches back to lan!
	if got := d.ProbeNow(context.Background()).State; got != StateLAN {
		t.Fatalf("after 2nd consecutive LAN success state = %q, want %q", got, StateLAN)
	}
}

func TestSmartDialerIdleReaperClosesIdleTunnelPreservesActiveStream(t *testing.T) {
	var lanOK atomic.Bool
	lanOK.Store(false)

	var peersMu sync.Mutex
	var serverPeers []net.Conn

	ft := &fakeTunnel{
		status: tunnel.TunnelStatus{
			Enrolled:    true,
			Ready:       true,
			Mode:        tunnel.ModeDERP,
			Relay:       "gz",
			TailscaleIP: "100.64.0.3",
		},
		dialFn: func(ctx context.Context, network, addr string) (net.Conn, error) {
			clientSide, serverSide := net.Pipe()
			peersMu.Lock()
			serverPeers = append(serverPeers, serverSide)
			peersMu.Unlock()
			return clientSide, nil
		},
	}

	d := New(Config{
		CanonicalHost:    "bayclaw.example.com",
		LanAddr:          "10.0.0.10:13000",
		TailnetAddr:      "100.64.0.2:13000",
		FailbackInterval: time.Hour, // driven explicitly via ProbeNow
		IdleReapDuration: 150 * time.Millisecond,
		ReapInterval:     25 * time.Millisecond,
		LanDialFunc: func(ctx context.Context, network, addr string) (net.Conn, error) {
			if !lanOK.Load() {
				return nil, errors.New("lan unreachable")
			}
			c1, c2 := net.Pipe()
			_ = c2.Close()
			return c1, nil
		},
	}, ft)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	d.StartBackground(ctx)
	defer d.Close()

	// Open two tunnels while on tsnet_derp:
	// 1. idleTunnel: completely idle after establishment.
	// 2. activeTunnel: continuously streaming bytes.
	idleTunnel, err := d.DialTarget(ctx)
	if err != nil {
		t.Fatalf("dial idleTunnel: %v", err)
	}
	activeTunnel, err := d.DialTarget(ctx)
	if err != nil {
		t.Fatalf("dial activeTunnel: %v", err)
	}

	peersMu.Lock()
	idleServer := serverPeers[0]
	activeServer := serverPeers[1]
	peersMu.Unlock()
	defer idleServer.Close()
	defer activeServer.Close()

	if st := d.Status(); st.ActiveTunnelConns != 2 {
		t.Fatalf("activeTunnelConns = %d, want 2", st.ActiveTunnelConns)
	}

	// Keep activeTunnel streaming bytes every 30ms (well below 150ms idle threshold).
	// Use a dedicated server writer goroutine because net.Pipe() is synchronous/unbuffered.
	streamStop := make(chan struct{})
	streamErrCh := make(chan error, 1)
	go func() {
		for {
			select {
			case <-streamStop:
				return
			case <-time.After(30 * time.Millisecond):
				if _, err := activeServer.Write([]byte("ping")); err != nil {
					return
				}
			}
		}
	}()
	go func() {
		buf := make([]byte, 4)
		for {
			if _, err := io.ReadFull(activeTunnel, buf); err != nil {
				select {
				case <-streamStop:
					streamErrCh <- nil
				default:
					streamErrCh <- err
				}
				return
			}
		}
	}()

	// Fail back to LAN (2 consecutive probes).
	lanOK.Store(true)
	d.ProbeNow(ctx)
	st := d.ProbeNow(ctx)
	if st.State != StateLAN {
		t.Fatalf("state after 2 probes = %q, want %q", st.State, StateLAN)
	}

	// Wait for > 2x idleReapDuration so reaper runs multiple cycles.
	time.Sleep(350 * time.Millisecond)

	// Idle tunnel MUST have been closed by reaper.
	if _, err := idleTunnel.Write([]byte("x")); err == nil {
		t.Fatalf("expected idleTunnel to be closed by reaper, but write succeeded")
	}

	// Active streaming tunnel MUST still be alive and uninterrupted!
	select {
	case err := <-streamErrCh:
		t.Fatalf("active stream was interrupted prematurely: %v", err)
	default:
	}
	if st := d.Status(); st.ActiveTunnelConns != 1 {
		t.Fatalf("activeTunnelConns while stream active = %d, want 1", st.ActiveTunnelConns)
	}

	// Stop sending bytes; once idle >= idleReapDuration, the reaper closes activeTunnel cleanly.
	close(streamStop)

	deadline := time.Now().Add(500 * time.Millisecond)
	for time.Now().Before(deadline) {
		if d.Status().ActiveTunnelConns == 0 {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if st := d.Status(); st.ActiveTunnelConns != 0 {
		t.Fatalf("activeTunnelConns after stream went idle = %d, want 0", st.ActiveTunnelConns)
	}
	if err := <-streamErrCh; err != nil {
		t.Fatalf("active stream error: %v", err)
	}
	_ = activeTunnel.Close()
}
