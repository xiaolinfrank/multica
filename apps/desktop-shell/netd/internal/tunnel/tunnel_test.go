package tunnel

import (
	"context"
	"encoding/json"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"tailscale.com/ipn/ipnstate"
	"tailscale.com/types/key"
)

func TestMetaPersistenceNeverStoresPreAuthKey(t *testing.T) {
	stateDir := filepath.Join(t.TempDir(), "state")

	cfg := EnrollConfig{
		ControlURL:  "https://headscale.example.com",
		PreAuthKey:  "tskey-auth-super-secret-value",
		Hostname:    "dev-laptop",
		TailnetAddr: "100.64.0.2:13000",
	}
	encodedCfg, err := json.Marshal(cfg)
	if err != nil {
		t.Fatalf("marshal EnrollConfig: %v", err)
	}
	if strings.Contains(string(encodedCfg), cfg.PreAuthKey) {
		t.Fatalf("EnrollConfig JSON unexpectedly leaked PreAuthKey: %s", string(encodedCfg))
	}

	meta := Meta{
		ControlURL:    cfg.ControlURL,
		Hostname:      cfg.Hostname,
		CanonicalHost: "bayclaw.example.com",
		LanAddr:       "10.0.0.10:13000",
		TailnetAddr:   cfg.TailnetAddr,
	}
	if err := SaveMeta(stateDir, meta); err != nil {
		t.Fatalf("SaveMeta: %v", err)
	}

	dirInfo, err := os.Stat(stateDir)
	if err != nil {
		t.Fatalf("stat stateDir: %v", err)
	}
	if perm := dirInfo.Mode().Perm(); perm != 0o700 {
		t.Fatalf("stateDir perm = %o, want 0700", perm)
	}

	fileInfo, err := os.Stat(MetaPath(stateDir))
	if err != nil {
		t.Fatalf("stat meta file: %v", err)
	}
	if perm := fileInfo.Mode().Perm(); perm != 0o600 {
		t.Fatalf("meta file perm = %o, want 0600", perm)
	}

	raw, err := os.ReadFile(MetaPath(stateDir))
	if err != nil {
		t.Fatalf("read meta file: %v", err)
	}
	if strings.Contains(string(raw), cfg.PreAuthKey) || strings.Contains(strings.ToLower(string(raw)), "preauthkey") {
		t.Fatalf("tunnel-meta.json must not contain preAuthKey: %s", string(raw))
	}

	loaded, ok, err := LoadMeta(stateDir)
	if err != nil || !ok {
		t.Fatalf("LoadMeta = (%+v, %v, %v), want ok", loaded, ok, err)
	}
	if loaded != meta {
		t.Fatalf("loaded meta = %+v, want %+v", loaded, meta)
	}

	if err := DeleteMeta(stateDir); err != nil {
		t.Fatalf("DeleteMeta: %v", err)
	}
	_, ok, err = LoadMeta(stateDir)
	if err != nil || ok {
		t.Fatalf("LoadMeta after delete = (%v, %v), want (false, nil)", ok, err)
	}
}

func TestClassifyIPNStatusP2PAndDERP(t *testing.T) {
	peerKey := key.NewNode().Public()
	targetIP := netip.MustParseAddr("100.64.0.2")
	selfIP := netip.MustParseAddr("100.64.0.3")

	t.Run("p2p when peer has CurAddr", func(t *testing.T) {
		st := &ipnstate.Status{
			BackendState: "Running",
			TailscaleIPs: []netip.Addr{selfIP},
			Self:         &ipnstate.PeerStatus{Relay: "gz"},
			Peer: map[key.NodePublic]*ipnstate.PeerStatus{
				peerKey: {
					HostName:     "gateway",
					TailscaleIPs: []netip.Addr{targetIP},
					CurAddr:      "198.51.100.10:41641",
					Relay:        "gz",
				},
			},
		}
		got := classifyIPNStatus(st, "100.64.0.2:13000", true)
		if !got.Enrolled || !got.Ready || got.Mode != ModeP2P || got.TailscaleIP != "100.64.0.3" || got.Relay != "gz" {
			t.Fatalf("unexpected P2P status: %+v", got)
		}
	})

	t.Run("derp when peer has empty CurAddr and non-empty Relay", func(t *testing.T) {
		st := &ipnstate.Status{
			BackendState: "Running",
			TailscaleIPs: []netip.Addr{selfIP},
			Self:         &ipnstate.PeerStatus{Relay: "sh"},
			Peer: map[key.NodePublic]*ipnstate.PeerStatus{
				peerKey: {
					HostName:     "gateway",
					DNSName:      "gateway.tailnet.example.",
					TailscaleIPs: []netip.Addr{targetIP},
					CurAddr:      "",
					Relay:        "gz",
				},
			},
		}
		got := classifyIPNStatus(st, "gateway.tailnet.example:13000", true)
		if !got.Enrolled || !got.Ready || got.Mode != ModeDERP || got.Relay != "gz" {
			t.Fatalf("unexpected DERP status: %+v", got)
		}
	})

	t.Run("starting state", func(t *testing.T) {
		st := &ipnstate.Status{BackendState: "Starting"}
		got := classifyIPNStatus(st, "100.64.0.2:13000", true)
		if got.Ready || got.Mode != ModeStarting {
			t.Fatalf("unexpected starting status: %+v", got)
		}
	})

	t.Run("stopped state", func(t *testing.T) {
		st := &ipnstate.Status{BackendState: "Stopped"}
		got := classifyIPNStatus(st, "100.64.0.2:13000", true)
		if got.Ready || got.Mode != ModeOffline {
			t.Fatalf("unexpected offline status: %+v", got)
		}
	})
}

func TestTsnetTunnelResetClearsStateDir(t *testing.T) {
	stateDir := filepath.Join(t.TempDir(), "state")
	if err := SaveMeta(stateDir, Meta{ControlURL: "https://headscale.example.com", Hostname: "node-a"}); err != nil {
		t.Fatalf("SaveMeta: %v", err)
	}
	if err := os.MkdirAll(TsnetDir(stateDir), 0o700); err != nil {
		t.Fatalf("mkdir tsnet: %v", err)
	}
	if err := os.WriteFile(filepath.Join(TsnetDir(stateDir), "tailscaled.state"), []byte("dummy"), 0o600); err != nil {
		t.Fatalf("write state file: %v", err)
	}
	if !HasPersistedTsnetState(stateDir) {
		t.Fatalf("expected HasPersistedTsnetState=true")
	}

	tun := NewTsnetTunnel(stateDir)
	if err := tun.Reset(context.Background()); err != nil {
		t.Fatalf("Reset: %v", err)
	}

	if HasPersistedTsnetState(stateDir) {
		t.Fatalf("expected tsnet state to be cleared after Reset")
	}
	if _, err := os.Stat(MetaPath(stateDir)); !os.IsNotExist(err) {
		t.Fatalf("expected tunnel-meta.json to be deleted, stat err = %v", err)
	}
	st := tun.Status()
	if st.Enrolled || st.Ready || st.Mode != ModeOffline {
		t.Fatalf("unexpected status after reset: %+v", st)
	}
}
