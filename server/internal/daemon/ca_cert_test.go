package daemon

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"io"
	"log/slog"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/multica-ai/multica/server/internal/cli"
	"github.com/multica-ai/multica/server/pkg/httptransport"
)

// writePrivateCA writes a throwaway root CA as PEM and returns its path plus
// the certificate a leaf must be signed by.
func writePrivateCA(t *testing.T) (string, *x509.Certificate, *ecdsa.PrivateKey) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(time.Now().UnixNano()),
		Subject:               pkix.Name{CommonName: "daemon test CA"},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(24 * time.Hour),
		IsCA:                  true,
		BasicConstraintsValid: true,
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageDigitalSignature,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "ca.pem")
	if err := os.WriteFile(path, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0o600); err != nil {
		t.Fatal(err)
	}
	return path, cert, key
}

func serverCertFor(t *testing.T, ca *x509.Certificate, caKey *ecdsa.PrivateKey) tls.Certificate {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(time.Now().UnixNano() + 1),
		Subject:      pkix.Name{CommonName: "127.0.0.1"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		IPAddresses:  []net.IP{net.ParseIP("127.0.0.1")},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, ca, &key.PublicKey, caKey)
	if err != nil {
		t.Fatal(err)
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}
}

func newPrivateCAHTTPSServer(t *testing.T, cert tls.Certificate) *httptest.Server {
	t.Helper()
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/me" {
			http.NotFound(w, r)
			return
		}
		_, _ = w.Write([]byte(`{"name":"daemon CA test"}`))
	}))
	srv.TLS = &tls.Config{Certificates: []tls.Certificate{cert}}
	srv.StartTLS()
	t.Cleanup(srv.Close)
	return srv
}

func TestLoadConfigCACertFilePrecedence(t *testing.T) {
	redirectTestHome(t, t.TempDir())
	overridePath, _, _ := writePrivateCA(t)
	profilePath, _, _ := writePrivateCA(t)

	if err := cli.SaveCLIConfigForProfile(cli.CLIConfig{CACertFile: profilePath}, "ca-profile"); err != nil {
		t.Fatal(err)
	}
	load := func(overrides Overrides) Config {
		t.Helper()
		overrides.AllowNoAgents = true
		cfg, err := LoadConfig(overrides)
		if err != nil {
			t.Fatalf("LoadConfig(%+v): %v", overrides, err)
		}
		return cfg
	}

	// Profile value applies when nothing overrides it.
	if got := load(Overrides{Profile: "ca-profile"}).CACertFile; got != profilePath {
		t.Fatalf("profile ca_cert_file = %q, want %q", got, profilePath)
	}

	// MULTICA_CA_CERT_FILE beats the profile.
	t.Setenv(httptransport.CACertFileEnv, " "+overridePath+" ")
	if got := load(Overrides{Profile: "ca-profile"}).CACertFile; got != overridePath {
		t.Fatalf("env ca_cert_file = %q, want %q", got, overridePath)
	}

	// An explicit override beats the env.
	if got := load(Overrides{Profile: "ca-profile", CACertFile: profilePath}).CACertFile; got != profilePath {
		t.Fatalf("override ca_cert_file = %q, want %q", got, profilePath)
	}

	// Unreadable files fail loudly instead of breaking the first request.
	missing := filepath.Join(t.TempDir(), "missing.pem")
	if _, err := LoadConfig(Overrides{AllowNoAgents: true, CACertFile: missing}); err == nil {
		t.Fatal("LoadConfig accepted a missing CA certificate file")
	}
}

func TestClientSetCACertFileTrustsPrivateCA(t *testing.T) {
	caPath, caCert, caKey := writePrivateCA(t)
	srv := newPrivateCAHTTPSServer(t, serverCertFor(t, caCert, caKey))

	client := NewClient(srv.URL)
	if err := client.getJSON(context.Background(), "/api/me", nil); err == nil {
		t.Fatal("daemon client unexpectedly trusted the private CA")
	}
	if err := client.SetCACertFile(caPath); err != nil {
		t.Fatalf("SetCACertFile: %v", err)
	}
	var me map[string]any
	if err := client.getJSON(context.Background(), "/api/me", &me); err != nil {
		t.Fatalf("daemon client with CA file failed: %v", err)
	}
	if me["name"] != "daemon CA test" {
		t.Fatalf("name = %v, want daemon CA test", me["name"])
	}

	if err := client.SetCACertFile(filepath.Join(t.TempDir(), "missing.pem")); err == nil {
		t.Fatal("SetCACertFile accepted a missing file")
	}
	if err := client.SetCACertFile(""); err != nil {
		t.Fatalf("empty path must be a no-op, got %v", err)
	}
}

func TestDaemonWakeupWebSocketTrustsPrivateCA(t *testing.T) {
	caPath, caCert, caKey := writePrivateCA(t)
	upgrader := websocket.Upgrader{}
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		for {
			if _, _, err := conn.ReadMessage(); err != nil {
				return
			}
		}
	}))
	srv.TLS = &tls.Config{Certificates: []tls.Certificate{serverCertFor(t, caCert, caKey)}}
	srv.StartTLS()
	t.Cleanup(srv.Close)

	wsURL := "wss" + strings.TrimPrefix(srv.URL, "https")

	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	newDaemon := func(caCertFile string) *Daemon {
		return New(Config{
			ServerBaseURL:  wsURL,
			CACertFile:     caCertFile,
			WorkspacesRoot: t.TempDir(),
		}, logger)
	}

	dial := func(d *Daemon) error {
		ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
		defer cancel()
		_, err := d.runTaskWakeupConnection(ctx, []string{"rt-ca"}, nil, nil)
		return err
	}

	if err := dial(newDaemon("")); err == nil || err == context.DeadlineExceeded {
		t.Fatalf("wakeup without a CA file = %v, want a TLS handshake error", err)
	}
	if err := dial(newDaemon(caPath)); err != context.DeadlineExceeded {
		t.Fatalf("wakeup with a CA file = %v, want the connection to stay open until the deadline", err)
	}
}

func TestTaskEnvPropagatesCACertFile(t *testing.T) {
	withCA := &Daemon{cfg: Config{CACertFile: "/etc/multica/ca.pem"}}
	env := map[string]string{"MULTICA_TOKEN": "token"}
	withCA.addCACertEnv(env)
	if got := env[httptransport.CACertFileEnv]; got != "/etc/multica/ca.pem" {
		t.Fatalf("%s = %q, want the configured path", httptransport.CACertFileEnv, got)
	}

	withoutCA := &Daemon{}
	env = map[string]string{"MULTICA_TOKEN": "token"}
	withoutCA.addCACertEnv(env)
	if _, ok := env[httptransport.CACertFileEnv]; ok {
		t.Fatalf("%s must be absent when no CA file is configured", httptransport.CACertFileEnv)
	}
}
