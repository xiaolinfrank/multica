package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/multica-ai/multica/apps/desktop-shell/netd/internal/control"
	"github.com/multica-ai/multica/apps/desktop-shell/netd/internal/dialer"
	"github.com/multica-ai/multica/apps/desktop-shell/netd/internal/proxy"
	"github.com/multica-ai/multica/apps/desktop-shell/netd/internal/tunnel"
)

const controlTokenEnv = "BAYCLAW_NETD_CONTROL_TOKEN"

type readyPayload struct {
	ProxyPort   int    `json:"proxyPort"`
	ControlPort int    `json:"controlPort"`
	StateDir    string `json:"stateDir"`
}

type cliOptions struct {
	canonicalHost     string
	lanAddr           string
	tailnetAddr       string
	controlURL        string
	hostname          string
	stateDir          string
	lanProbeTimeoutMs int
	failbackIntervalS int
	idleReapMs        int
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	if err := run(ctx, os.Args[1:], os.Stdout, os.Stderr, os.Getenv, nil); err != nil {
		fmt.Fprintf(os.Stderr, "bayclaw-netd: %v\n", err)
		os.Exit(1)
	}
}

func run(
	ctx context.Context,
	args []string,
	stdout io.Writer,
	stderr io.Writer,
	getenv func(string) string,
	tunFactory func(stateDir string) tunnel.TunnelDialer,
) error {
	opts, err := parseFlags(args, stderr)
	if err != nil {
		return err
	}
	if strings.TrimSpace(opts.stateDir) == "" {
		return errors.New("--state-dir is required")
	}
	if err := tunnel.EnsureStateDir(opts.stateDir); err != nil {
		return err
	}

	token, err := loadOrGenerateControlToken(getenv)
	if err != nil {
		return err
	}

	meta, hasMeta, err := tunnel.LoadMeta(opts.stateDir)
	if err != nil {
		fmt.Fprintf(stderr, "bayclaw-netd: warning: failed to load tunnel-meta.json: %v\n", err)
	}

	canonicalHost := firstNonEmpty(opts.canonicalHost, meta.CanonicalHost)
	lanAddr := firstNonEmpty(opts.lanAddr, meta.LanAddr)
	tailnetAddr := firstNonEmpty(opts.tailnetAddr, meta.TailnetAddr)
	controlURL := firstNonEmpty(opts.controlURL, meta.ControlURL)
	hostname := firstNonEmpty(opts.hostname, meta.Hostname)

	var tun tunnel.TunnelDialer
	if tunFactory != nil {
		tun = tunFactory(opts.stateDir)
	} else {
		tun = tunnel.NewTsnetTunnel(opts.stateDir)
	}

	smartDialer := dialer.New(dialer.Config{
		CanonicalHost:    canonicalHost,
		LanAddr:          lanAddr,
		TailnetAddr:      tailnetAddr,
		StateDir:         opts.stateDir,
		LanProbeTimeout:  time.Duration(opts.lanProbeTimeoutMs) * time.Millisecond,
		FailbackInterval: time.Duration(opts.failbackIntervalS) * time.Second,
		IdleReapDuration: time.Duration(opts.idleReapMs) * time.Millisecond,
	}, tun)

	proxySrv, err := proxy.New(smartDialer)
	if err != nil {
		return fmt.Errorf("start proxy listener: %w", err)
	}
	smartDialer.SetProxyPort(proxySrv.Port())

	controlSrv, err := control.New(smartDialer, token)
	if err != nil {
		_ = proxySrv.Close()
		return fmt.Errorf("start control listener: %w", err)
	}

	runCtx, cancelRun := context.WithCancel(ctx)
	defer cancelRun()

	smartDialer.StartBackground(runCtx)

	var wg sync.WaitGroup
	errCh := make(chan error, 2)

	wg.Add(2)
	go func() {
		defer wg.Done()
		if err := proxySrv.Serve(); err != nil {
			errCh <- fmt.Errorf("proxy server: %w", err)
		}
	}()
	go func() {
		defer wg.Done()
		if err := controlSrv.Serve(); err != nil {
			errCh <- fmt.Errorf("control server: %w", err)
		}
	}()

	// Auto-resume existing tsnet enrollment in the background without blocking NETD_READY.
	if hasMeta && tunnel.HasPersistedTsnetState(opts.stateDir) && controlURL != "" && hostname != "" {
		wg.Add(1)
		go func() {
			defer wg.Done()
			cfg := tunnel.EnrollConfig{
				ControlURL:  controlURL,
				Hostname:    hostname,
				TailnetAddr: tailnetAddr,
			}
			if err := tun.Start(runCtx, cfg); err != nil && !errors.Is(err, context.Canceled) {
				fmt.Fprintf(stderr, "bayclaw-netd: background tunnel resume failed: %v\n", err)
			}
		}()
	}

	readyBytes, err := json.Marshal(readyPayload{
		ProxyPort:   proxySrv.Port(),
		ControlPort: controlSrv.Port(),
		StateDir:    opts.stateDir,
	})
	if err != nil {
		cancelRun()
		_ = controlSrv.Close()
		_ = proxySrv.Close()
		_ = smartDialer.Close()
		_ = tun.Close()
		wg.Wait()
		return fmt.Errorf("marshal ready payload: %w", err)
	}
	if _, err := fmt.Fprintf(stdout, "NETD_READY %s\n", readyBytes); err != nil {
		cancelRun()
		_ = controlSrv.Close()
		_ = proxySrv.Close()
		_ = smartDialer.Close()
		_ = tun.Close()
		wg.Wait()
		return fmt.Errorf("write ready line: %w", err)
	}

	var serveErr error
	select {
	case <-runCtx.Done():
	case serveErr = <-errCh:
	}

	cancelRun()

	shutdownCtx, shutdownCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer shutdownCancel()

	_ = controlSrv.Shutdown(shutdownCtx)
	_ = proxySrv.Shutdown(shutdownCtx)
	_ = smartDialer.Close()
	_ = tun.Close()
	wg.Wait()

	return serveErr
}

func parseFlags(args []string, stderr io.Writer) (cliOptions, error) {
	var opts cliOptions
	fs := flag.NewFlagSet("bayclaw-netd", flag.ContinueOnError)
	fs.SetOutput(stderr)
	fs.StringVar(&opts.canonicalHost, "canonical-host", "", "Canonical host allowed by CONNECT proxy")
	fs.StringVar(&opts.lanAddr, "lan-addr", "", "Direct LAN target address (host:port)")
	fs.StringVar(&opts.tailnetAddr, "tailnet-addr", "", "Tailnet target address (host:port)")
	fs.StringVar(&opts.controlURL, "control-url", "", "Headscale control plane URL")
	fs.StringVar(&opts.hostname, "hostname", "", "Tailnet device hostname")
	fs.StringVar(&opts.stateDir, "state-dir", "", "Required 0700 directory for tsnet state and metadata")
	fs.IntVar(&opts.lanProbeTimeoutMs, "lan-probe-timeout-ms", 400, "LAN probe timeout in milliseconds")
	fs.IntVar(&opts.failbackIntervalS, "failback-interval-s", 30, "Background LAN failback probe interval in seconds")
	fs.IntVar(&opts.idleReapMs, "idle-reap-ms", 3000, "Idle duration in milliseconds before reaping stale tsnet tunnels on LAN")
	if err := fs.Parse(args); err != nil {
		return opts, err
	}
	if opts.lanProbeTimeoutMs <= 0 {
		opts.lanProbeTimeoutMs = 400
	}
	if opts.failbackIntervalS <= 0 {
		opts.failbackIntervalS = 30
	}
	if opts.idleReapMs <= 0 {
		opts.idleReapMs = 3000
	}
	return opts, nil
}

func loadOrGenerateControlToken(getenv func(string) string) (string, error) {
	if getenv != nil {
		if tok := strings.TrimSpace(getenv(controlTokenEnv)); tok != "" {
			return tok, nil
		}
	}
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", fmt.Errorf("generate control token: %w", err)
	}
	return hex.EncodeToString(buf), nil
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if trimmed := strings.TrimSpace(v); trimmed != "" {
			return trimmed
		}
	}
	return ""
}
