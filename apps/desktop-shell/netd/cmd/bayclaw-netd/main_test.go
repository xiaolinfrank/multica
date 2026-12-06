package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/multica-ai/multica/apps/desktop-shell/netd/internal/tunnel"
)

type blockingResumeTunnel struct {
	startedCh chan tunnel.EnrollConfig
}

func (b *blockingResumeTunnel) Start(ctx context.Context, cfg tunnel.EnrollConfig) error {
	select {
	case b.startedCh <- cfg:
	default:
	}
	<-ctx.Done()
	return ctx.Err()
}

func (b *blockingResumeTunnel) DialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	return nil, context.Canceled
}

func (b *blockingResumeTunnel) Status() tunnel.TunnelStatus {
	return tunnel.TunnelStatus{Enrolled: true, Ready: false, Mode: tunnel.ModeStarting}
}

func (b *blockingResumeTunnel) Reset(ctx context.Context) error { return nil }
func (b *blockingResumeTunnel) Close() error                    { return nil }

func TestRunEmitsNetdReadyWithoutBlockingOnTsnetResume(t *testing.T) {
	stateDir := filepath.Join(t.TempDir(), "state")
	if err := tunnel.SaveMeta(stateDir, tunnel.Meta{
		ControlURL:    "https://headscale.example.com",
		Hostname:      "saved-node",
		CanonicalHost: "bayclaw.example.com",
		TailnetAddr:   "100.64.0.2:13000",
	}); err != nil {
		t.Fatalf("SaveMeta: %v", err)
	}
	if err := os.MkdirAll(tunnel.TsnetDir(stateDir), 0o700); err != nil {
		t.Fatalf("mkdir tsnet: %v", err)
	}
	if err := os.WriteFile(filepath.Join(tunnel.TsnetDir(stateDir), "tailscaled.state"), []byte("persisted"), 0o600); err != nil {
		t.Fatalf("write fake tsnet state: %v", err)
	}

	const envToken = "super-secret-env-token-xyz"
	pr, pw := io.Pipe()
	var stderrBuf bytes.Buffer
	resumeTun := &blockingResumeTunnel{startedCh: make(chan tunnel.EnrollConfig, 1)}

	ctx, cancel := context.WithCancel(context.Background())
	doneCh := make(chan error, 1)
	go func() {
		err := run(
			ctx,
			[]string{"--state-dir", stateDir, "--canonical-host", "bayclaw.example.com"},
			pw,
			&stderrBuf,
			func(k string) string {
				if k == controlTokenEnv {
					return envToken
				}
				return ""
			},
			func(string) tunnel.TunnelDialer { return resumeTun },
		)
		_ = pw.Close()
		doneCh <- err
	}()

	// NETD_READY must arrive immediately even though resumeTun.Start blocks until ctx cancel.
	lineCh := make(chan string, 1)
	go func() {
		line, _ := bufio.NewReader(pr).ReadString('\n')
		lineCh <- line
	}()

	var line string
	select {
	case line = <-lineCh:
	case <-time.After(2 * time.Second):
		cancel()
		t.Fatalf("timed out waiting for NETD_READY")
	}

	if !strings.HasPrefix(line, "NETD_READY ") {
		cancel()
		t.Fatalf("unexpected stdout line: %q", line)
	}
	if strings.Contains(line, envToken) || strings.Contains(stderrBuf.String(), envToken) {
		cancel()
		t.Fatalf("control token leaked to stdout/stderr")
	}

	var ready readyPayload
	if err := json.Unmarshal([]byte(strings.TrimPrefix(strings.TrimSpace(line), "NETD_READY ")), &ready); err != nil {
		cancel()
		t.Fatalf("unmarshal ready payload: %v", err)
	}
	if ready.ProxyPort <= 0 || ready.ControlPort <= 0 || ready.StateDir != stateDir {
		cancel()
		t.Fatalf("invalid ready payload: %+v", ready)
	}

	// Verify background tunnel auto-resume was triggered.
	select {
	case cfg := <-resumeTun.startedCh:
		if cfg.ControlURL != "https://headscale.example.com" || cfg.Hostname != "saved-node" {
			cancel()
			t.Fatalf("unexpected auto-resume cfg: %+v", cfg)
		}
	case <-time.After(2 * time.Second):
		cancel()
		t.Fatalf("expected background tunnel resume to be started")
	}

	// Verify control server is serving /_local/health.
	resp, err := http.Get(fmt.Sprintf("http://127.0.0.1:%d/_local/health", ready.ControlPort))
	if err != nil {
		cancel()
		t.Fatalf("GET health: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		cancel()
		t.Fatalf("health status = %d, want 200", resp.StatusCode)
	}

	cancel()
	select {
	case err := <-doneCh:
		if err != nil {
			t.Fatalf("run returned error on shutdown: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for graceful shutdown")
	}
}
