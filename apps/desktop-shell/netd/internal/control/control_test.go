package control

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/multica-ai/multica/apps/desktop-shell/netd/internal/dialer"
	"github.com/multica-ai/multica/apps/desktop-shell/netd/internal/tunnel"
)

type stubTunnel struct {
	mu           sync.Mutex
	status       tunnel.TunnelStatus
	startErr     error
	lastEnroll   tunnel.EnrollConfig
	resetCount   int
}

func (s *stubTunnel) Start(ctx context.Context, cfg tunnel.EnrollConfig) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.lastEnroll = cfg
	if s.startErr != nil {
		return s.startErr
	}
	s.status = tunnel.TunnelStatus{
		Enrolled:    true,
		Ready:       true,
		Mode:        tunnel.ModeDERP,
		Relay:       "gz",
		TailscaleIP: "100.64.0.3",
	}
	return nil
}

func (s *stubTunnel) DialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	c1, c2 := net.Pipe()
	_ = c2.Close()
	return c1, nil
}

func (s *stubTunnel) Status() tunnel.TunnelStatus {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.status
}

func (s *stubTunnel) Reset(ctx context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.resetCount++
	s.status = tunnel.TunnelStatus{Mode: tunnel.ModeOffline}
	return nil
}

func (s *stubTunnel) Close() error { return nil }

func TestControlAPIAuthAndEndpoints(t *testing.T) {
	const token = "test-secret-control-token-123456"
	const preAuthKey = "tskey-auth-must-never-touch-disk"

	stateDir := filepath.Join(t.TempDir(), "state")
	var lanReachable atomic.Bool
	lanReachable.Store(true)

	stTun := &stubTunnel{status: tunnel.TunnelStatus{Mode: tunnel.ModeOffline}}
	sd := dialer.New(dialer.Config{
		CanonicalHost: "bayclaw.example.com",
		LanAddr:       "10.0.0.10:13000",
		TailnetAddr:   "100.64.0.2:13000",
		StateDir:      stateDir,
		LanDialFunc: func(ctx context.Context, network, addr string) (net.Conn, error) {
			if !lanReachable.Load() {
				return nil, errors.New("lan offline")
			}
			c1, c2 := net.Pipe()
			_ = c2.Close()
			return c1, nil
		},
	}, stTun)
	sd.SetProxyPort(54131)

	srv, err := New(sd, token)
	if err != nil {
		t.Fatalf("control.New: %v", err)
	}
	go func() { _ = srv.Serve() }()
	defer srv.Close()

	baseURL := "http://" + srv.Addr()
	client := &http.Client{}

	doReq := func(method, path, authToken string, body any) *http.Response {
		t.Helper()
		var rdr *bytes.Reader
		if body != nil {
			b, err := json.Marshal(body)
			if err != nil {
				t.Fatalf("marshal body: %v", err)
			}
			rdr = bytes.NewReader(b)
		} else {
			rdr = bytes.NewReader(nil)
		}
		req, err := http.NewRequest(method, baseURL+path, rdr)
		if err != nil {
			t.Fatalf("new request: %v", err)
		}
		if authToken != "" {
			req.Header.Set(TokenHeader, authToken)
		}
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", method, path, err)
		}
		return resp
	}

	// 1. /_local/health requires no auth.
	resp := doReq(http.MethodGet, "/_local/health", "", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("health status = %d, want 200", resp.StatusCode)
	}
	var healthBody map[string]bool
	if err := json.NewDecoder(resp.Body).Decode(&healthBody); err != nil {
		t.Fatalf("decode health: %v", err)
	}
	_ = resp.Body.Close()
	if !healthBody["ok"] {
		t.Fatalf("health ok = false, want true")
	}

	// 2. Missing or wrong token returns 401 on all protected endpoints.
	protected := []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/_local/status"},
		{http.MethodPost, "/_local/config"},
		{http.MethodPost, "/_local/enroll"},
		{http.MethodPost, "/_local/probe-now"},
		{http.MethodPost, "/_local/reset-tunnel"},
	}
	for _, ep := range protected {
		for _, badTok := range []string{"", "wrong-token", token + "x"} {
			r := doReq(ep.method, ep.path, badTok, map[string]any{})
			_ = r.Body.Close()
			if r.StatusCode != http.StatusUnauthorized {
				t.Fatalf("%s %s with token %q: status = %d, want 401", ep.method, ep.path, badTok, r.StatusCode)
			}
		}
	}

	// 3. /_local/probe-now probes LAN and updates status.
	resp = doReq(http.MethodPost, "/_local/probe-now", token, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("probe-now status = %d, want 200", resp.StatusCode)
	}
	var netSt dialer.NetworkStatus
	if err := json.NewDecoder(resp.Body).Decode(&netSt); err != nil {
		t.Fatalf("decode probe-now: %v", err)
	}
	_ = resp.Body.Close()
	if netSt.State != dialer.StateLAN || netSt.ProxyPort != 54131 {
		t.Fatalf("unexpected probe-now status: %+v", netSt)
	}

	// 4. /_local/config dynamically updates targets.
	resp = doReq(http.MethodPost, "/_local/config", token, map[string]string{
		"canonicalHost": "app.example.com",
		"lanAddr":       "10.0.0.20:13000",
		"tailnetAddr":   "100.64.0.9:13000",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("config status = %d, want 200", resp.StatusCode)
	}
	if err := json.NewDecoder(resp.Body).Decode(&netSt); err != nil {
		t.Fatalf("decode config: %v", err)
	}
	_ = resp.Body.Close()
	if netSt.CanonicalHost != "app.example.com" || netSt.LanAddr != "10.0.0.20:13000" || netSt.TailnetAddr != "100.64.0.9:13000" {
		t.Fatalf("config did not apply: %+v", netSt)
	}

	// 5. /_local/enroll starts tunnel and persists non-secret tunnel-meta.json (NO preAuthKey on disk!).
	resp = doReq(http.MethodPost, "/_local/enroll", token, map[string]string{
		"controlUrl":    "https://headscale.example.com",
		"preAuthKey":    preAuthKey,
		"hostname":      "macbook-test",
		"canonicalHost": "bayclaw.example.com",
		"tailnetAddr":   "100.64.0.2:13000",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("enroll status = %d, want 200", resp.StatusCode)
	}
	if err := json.NewDecoder(resp.Body).Decode(&netSt); err != nil {
		t.Fatalf("decode enroll: %v", err)
	}
	_ = resp.Body.Close()
	if !netSt.Enrolled || !netSt.TunnelReady || netSt.TailscaleIP != "100.64.0.3" || netSt.Relay != "gz" {
		t.Fatalf("unexpected status after enroll: %+v", netSt)
	}

	// Verify NO file under stateDir contains preAuthKey.
	err = filepath.WalkDir(stateDir, func(path string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		data, readErr := os.ReadFile(path)
		if readErr != nil {
			return readErr
		}
		if strings.Contains(string(data), preAuthKey) {
			t.Fatalf("file %s contains preAuthKey!", path)
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walk stateDir: %v", err)
	}
	meta, ok, err := tunnel.LoadMeta(stateDir)
	if err != nil || !ok || meta.ControlURL != "https://headscale.example.com" || meta.Hostname != "macbook-test" {
		t.Fatalf("unexpected persisted meta: (%+v, %v, %v)", meta, ok, err)
	}

	// 6. /_local/status returns full schema with valid token.
	resp = doReq(http.MethodGet, "/_local/status", token, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status code = %d, want 200", resp.StatusCode)
	}
	if err := json.NewDecoder(resp.Body).Decode(&netSt); err != nil {
		t.Fatalf("decode status: %v", err)
	}
	_ = resp.Body.Close()
	if !netSt.Enrolled || netSt.CanonicalHost != "bayclaw.example.com" {
		t.Fatalf("unexpected /_local/status: %+v", netSt)
	}

	// 7. /_local/reset-tunnel clears tunnel state and deletes tunnel-meta.json.
	lanReachable.Store(false)
	resp = doReq(http.MethodPost, "/_local/reset-tunnel", token, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("reset-tunnel status = %d, want 200", resp.StatusCode)
	}
	if err := json.NewDecoder(resp.Body).Decode(&netSt); err != nil {
		t.Fatalf("decode reset-tunnel: %v", err)
	}
	_ = resp.Body.Close()
	if netSt.Enrolled || netSt.TunnelReady {
		t.Fatalf("expected enrolled=false, tunnelReady=false after reset: %+v", netSt)
	}
	if _, err := os.Stat(tunnel.MetaPath(stateDir)); !os.IsNotExist(err) {
		t.Fatalf("expected tunnel-meta.json to be deleted after reset-tunnel")
	}
}
