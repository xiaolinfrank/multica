package proxy

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/multica-ai/multica/apps/desktop-shell/netd/internal/dialer"
	"github.com/multica-ai/multica/apps/desktop-shell/netd/internal/tunnel"
)

type mockTunnelDialer struct {
	backendAddr string
}

func (m *mockTunnelDialer) Start(ctx context.Context, cfg tunnel.EnrollConfig) error { return nil }
func (m *mockTunnelDialer) DialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	return (&net.Dialer{Timeout: 2 * time.Second}).DialContext(ctx, network, m.backendAddr)
}
func (m *mockTunnelDialer) Status() tunnel.TunnelStatus {
	return tunnel.TunnelStatus{Enrolled: true, Ready: true, Mode: tunnel.ModeDERP, Relay: "gz", TailscaleIP: "100.64.0.3"}
}
func (m *mockTunnelDialer) Reset(ctx context.Context) error { return nil }
func (m *mockTunnelDialer) Close() error                    { return nil }

func startEchoServer(t *testing.T) (string, func()) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen echo: %v", err)
	}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				_, _ = io.Copy(conn, conn)
			}(c)
		}
	}()
	return ln.Addr().String(), func() { _ = ln.Close() }
}

func sendRawRequest(t *testing.T, proxyAddr, rawReq string) (net.Conn, *http.Response) {
	t.Helper()
	conn, err := net.DialTimeout("tcp", proxyAddr, 2*time.Second)
	if err != nil {
		t.Fatalf("dial proxy: %v", err)
	}
	if _, err := io.WriteString(conn, rawReq); err != nil {
		_ = conn.Close()
		t.Fatalf("write request: %v", err)
	}
	br := bufio.NewReader(conn)
	req, err := http.ReadRequest(bufio.NewReader(strings.NewReader(rawReq)))
	if err != nil {
		req = &http.Request{Method: http.MethodConnect}
	}
	resp, err := http.ReadResponse(br, req)
	if err != nil {
		_ = conn.Close()
		t.Fatalf("read response: %v", err)
	}
	return conn, resp
}

func TestProxyWhitelistRejectsNonCanonicalAndNonConnect(t *testing.T) {
	echoAddr, stopEcho := startEchoServer(t)
	defer stopEcho()

	_, echoPort, err := net.SplitHostPort(echoAddr)
	if err != nil {
		t.Fatalf("split echo addr: %v", err)
	}

	sd := dialer.New(dialer.Config{
		CanonicalHost: "bayclaw.example.com",
		LanAddr:       echoAddr,
		TailnetAddr:   "100.64.0.2:14443",
	}, nil)

	srv, err := New(sd)
	if err != nil {
		t.Fatalf("proxy.New: %v", err)
	}
	go func() { _ = srv.Serve() }()
	defer srv.Close()

	// 1. Plain HTTP GET request -> 403 Forbidden.
	resp, err := http.Get("http://" + srv.Addr() + "/anything")
	if err != nil {
		t.Fatalf("http.Get: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("GET status = %d, want 403", resp.StatusCode)
	}

	// 2. Disallowed CONNECT targets -> 403 Forbidden.
	forbiddenTargets := []string{
		"other.example.com:443",
		"sub.bayclaw.example.com:443",
		"bayclaw.example.com.evil.com:443",
		"127.0.0.1:443",
		"bayclaw.example.com:80",
		"bayclaw.example.com:22",
	}
	for _, target := range forbiddenTargets {
		conn, resp := sendRawRequest(t, srv.Addr(), fmt.Sprintf("CONNECT %s HTTP/1.1\r\nHost: %s\r\n\r\n", target, target))
		_ = resp.Body.Close()
		_ = conn.Close()
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("CONNECT %s status = %d, want 403", target, resp.StatusCode)
		}
	}

	// 3. Allowed CONNECT targets (case-insensitive canonicalHost on 443, 13000, lanAddr port, tailnetAddr port) -> 200 & tunnels to echoAddr.
	allowedTargets := []string{
		"bayclaw.example.com:443",
		"BAYCLAW.EXAMPLE.COM:13000",
		"bayclaw.example.com:" + echoPort,
		"bayclaw.example.com:14443",
	}
	for _, target := range allowedTargets {
		conn, resp := sendRawRequest(t, srv.Addr(), fmt.Sprintf("CONNECT %s HTTP/1.1\r\nHost: %s\r\n\r\n", target, target))
		if resp.StatusCode != http.StatusOK {
			_ = conn.Close()
			t.Fatalf("CONNECT %s status = %d, want 200", target, resp.StatusCode)
		}
		payload := "hello-" + target
		if _, err := io.WriteString(conn, payload); err != nil {
			_ = conn.Close()
			t.Fatalf("write through tunnel %s: %v", target, err)
		}
		buf := make([]byte, len(payload))
		if _, err := io.ReadFull(conn, buf); err != nil {
			_ = conn.Close()
			t.Fatalf("read from tunnel %s: %v", target, err)
		}
		if string(buf) != payload {
			_ = conn.Close()
			t.Fatalf("echo mismatch for %s: got %q, want %q", target, string(buf), payload)
		}
		_ = conn.Close()
	}
}

func TestProxyIdleTunnelReapingPreservesActiveStreamingConnect(t *testing.T) {
	echoAddr, stopEcho := startEchoServer(t)
	defer stopEcho()

	var lanUp atomic.Bool
	lanUp.Store(false)

	sd := dialer.New(dialer.Config{
		CanonicalHost:    "bayclaw.example.com",
		LanAddr:          echoAddr,
		TailnetAddr:      "100.64.0.2:13000",
		FailbackInterval: time.Hour,
		IdleReapDuration: 150 * time.Millisecond,
		ReapInterval:     25 * time.Millisecond,
		LanDialFunc: func(ctx context.Context, network, addr string) (net.Conn, error) {
			if !lanUp.Load() {
				return nil, errors.New("lan offline")
			}
			return (&net.Dialer{Timeout: time.Second}).DialContext(ctx, network, addr)
		},
	}, &mockTunnelDialer{backendAddr: echoAddr})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	sd.StartBackground(ctx)
	defer sd.Close()

	srv, err := New(sd)
	if err != nil {
		t.Fatalf("proxy.New: %v", err)
	}
	go func() { _ = srv.Serve() }()
	defer srv.Close()

	connectReq := "CONNECT bayclaw.example.com:443 HTTP/1.1\r\nHost: bayclaw.example.com:443\r\n\r\n"

	// Open two CONNECT tunnels over tsnet while LAN is down.
	idleConn, resp1 := sendRawRequest(t, srv.Addr(), connectReq)
	defer idleConn.Close()
	if resp1.StatusCode != http.StatusOK {
		t.Fatalf("idle CONNECT status = %d, want 200", resp1.StatusCode)
	}

	activeConn, resp2 := sendRawRequest(t, srv.Addr(), connectReq)
	defer activeConn.Close()
	if resp2.StatusCode != http.StatusOK {
		t.Fatalf("active CONNECT status = %d, want 200", resp2.StatusCode)
	}

	if st := sd.Status(); st.State != dialer.StateTsnetDERP || st.ActiveTunnelConns != 2 {
		t.Fatalf("unexpected pre-failback status: %+v", st)
	}

	// Continuously stream through activeConn.
	stopStream := make(chan struct{})
	streamErr := make(chan error, 1)
	go func() {
		buf := make([]byte, 5)
		for {
			select {
			case <-stopStream:
				streamErr <- nil
				return
			case <-time.After(30 * time.Millisecond):
				if _, err := activeConn.Write([]byte("chunk")); err != nil {
					streamErr <- err
					return
				}
				if _, err := io.ReadFull(activeConn, buf); err != nil {
					streamErr <- err
					return
				}
			}
		}
	}()

	// Recover LAN with 2 consecutive probes.
	lanUp.Store(true)
	sd.ProbeNow(ctx)
	if st := sd.ProbeNow(ctx); st.State != dialer.StateLAN {
		t.Fatalf("expected StateLAN after 2 probes, got %q", st.State)
	}

	// Wait for idleConn to be closed by reaper.
	_ = idleConn.SetReadDeadline(time.Now().Add(500 * time.Millisecond))
	one := make([]byte, 1)
	_, readErr := idleConn.Read(one)
	if readErr == nil {
		t.Fatalf("expected idle CONNECT tunnel to be closed by reaper")
	}

	// Confirm activeConn stayed alive through multiple reap cycles.
	time.Sleep(200 * time.Millisecond)
	close(stopStream)
	if err := <-streamErr; err != nil {
		t.Fatalf("active streaming CONNECT tunnel was interrupted: %v", err)
	}
	if st := sd.Status(); st.ActiveTunnelConns != 1 {
		t.Fatalf("expected 1 active tunnel conn right after stream stops, got %d", st.ActiveTunnelConns)
	}
}
