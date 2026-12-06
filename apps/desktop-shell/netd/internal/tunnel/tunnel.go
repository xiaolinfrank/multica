package tunnel

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
)

const (
	ModeP2P      = "p2p"
	ModeDERP     = "derp"
	ModeStarting = "starting"
	ModeOffline  = "offline"

	metaFileName = "tunnel-meta.json"
	tsnetSubDir  = "tsnet"
)

// EnrollConfig holds parameters needed to start or enroll a tunnel node.
// PreAuthKey is never serialized to disk.
type EnrollConfig struct {
	ControlURL  string `json:"controlUrl"`
	PreAuthKey  string `json:"-"`
	Hostname    string `json:"hostname"`
	TailnetAddr string `json:"tailnetAddr,omitempty"`
}

// TunnelStatus reports the current state of the underlying userspace tunnel.
type TunnelStatus struct {
	Enrolled    bool
	Ready       bool
	Mode        string // "p2p" | "derp" | "starting" | "offline"
	Relay       string
	TailscaleIP string
	LastError   string
}

// TunnelDialer abstracts the userspace WireGuard/tsnet transport.
type TunnelDialer interface {
	Start(ctx context.Context, cfg EnrollConfig) error
	DialContext(ctx context.Context, network, addr string) (net.Conn, error)
	Status() TunnelStatus
	Reset(ctx context.Context) error
	Close() error
}

// Meta is the non-secret persisted tunnel metadata stored in stateDir/tunnel-meta.json.
// It intentionally excludes PreAuthKey and any other credentials.
type Meta struct {
	ControlURL    string `json:"controlUrl,omitempty"`
	Hostname      string `json:"hostname,omitempty"`
	CanonicalHost string `json:"canonicalHost,omitempty"`
	LanAddr       string `json:"lanAddr,omitempty"`
	TailnetAddr   string `json:"tailnetAddr,omitempty"`
}

// MetaPath returns the path to tunnel-meta.json under stateDir.
func MetaPath(stateDir string) string {
	return filepath.Join(stateDir, metaFileName)
}

// TsnetDir returns the path to the tsnet state directory under stateDir.
func TsnetDir(stateDir string) string {
	return filepath.Join(stateDir, tsnetSubDir)
}

// EnsureStateDir ensures stateDir exists with 0700 permissions.
func EnsureStateDir(stateDir string) error {
	if stateDir == "" {
		return errors.New("state directory is required")
	}
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return fmt.Errorf("create state dir: %w", err)
	}
	if err := os.Chmod(stateDir, 0o700); err != nil {
		return fmt.Errorf("chmod state dir: %w", err)
	}
	return nil
}

// SaveMeta atomically persists non-secret tunnel metadata to tunnel-meta.json.
func SaveMeta(stateDir string, meta Meta) error {
	if err := EnsureStateDir(stateDir); err != nil {
		return err
	}
	data, err := json.MarshalIndent(meta, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal tunnel meta: %w", err)
	}
	data = append(data, '\n')

	tmp, err := os.CreateTemp(stateDir, ".tunnel-meta-*.tmp")
	if err != nil {
		return fmt.Errorf("create temp tunnel meta: %w", err)
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("chmod temp tunnel meta: %w", err)
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("write temp tunnel meta: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("sync temp tunnel meta: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("close temp tunnel meta: %w", err)
	}
	if err := os.Rename(tmpPath, MetaPath(stateDir)); err != nil {
		return fmt.Errorf("rename tunnel meta: %w", err)
	}
	cleanup = false
	return nil
}

// LoadMeta reads tunnel-meta.json from stateDir.
// Returns (Meta{}, false, nil) if the file does not exist.
func LoadMeta(stateDir string) (Meta, bool, error) {
	if stateDir == "" {
		return Meta{}, false, nil
	}
	data, err := os.ReadFile(MetaPath(stateDir))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return Meta{}, false, nil
		}
		return Meta{}, false, fmt.Errorf("read tunnel meta: %w", err)
	}
	var meta Meta
	if err := json.Unmarshal(data, &meta); err != nil {
		return Meta{}, false, fmt.Errorf("unmarshal tunnel meta: %w", err)
	}
	return meta, true, nil
}

// DeleteMeta removes tunnel-meta.json if present.
func DeleteMeta(stateDir string) error {
	if stateDir == "" {
		return nil
	}
	if err := os.Remove(MetaPath(stateDir)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("remove tunnel meta: %w", err)
	}
	return nil
}

// HasPersistedTsnetState reports whether the tsnet state directory exists and is non-empty.
func HasPersistedTsnetState(stateDir string) bool {
	if stateDir == "" {
		return false
	}
	entries, err := os.ReadDir(TsnetDir(stateDir))
	if err != nil {
		return false
	}
	return len(entries) > 0
}
