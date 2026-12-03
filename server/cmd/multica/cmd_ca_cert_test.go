package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/cli"
)

// privateCATLSServer serves the handful of endpoints the auth and setup paths
// touch, over TLS with a certificate issued by a throwaway root CA. caPath is
// the PEM bundle a user would pass via ca_cert_file / MULTICA_CA_CERT_FILE.
func privateCATLSServer(t *testing.T) (srv *httptest.Server, caPath string) {
	t.Helper()

	caKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	caTmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(time.Now().UnixNano()),
		Subject:               pkix.Name{CommonName: "cmd test CA"},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(24 * time.Hour),
		IsCA:                  true,
		BasicConstraintsValid: true,
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageDigitalSignature,
	}
	caDER, err := x509.CreateCertificate(rand.Reader, caTmpl, caTmpl, &caKey.PublicKey, caKey)
	if err != nil {
		t.Fatal(err)
	}
	caCert, err := x509.ParseCertificate(caDER)
	if err != nil {
		t.Fatal(err)
	}
	caPath = filepath.Join(t.TempDir(), "ca.pem")
	if err := os.WriteFile(caPath, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: caDER}), 0o600); err != nil {
		t.Fatal(err)
	}

	leafKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	leafTmpl := &x509.Certificate{
		SerialNumber: big.NewInt(time.Now().UnixNano() + 1),
		Subject:      pkix.Name{CommonName: "127.0.0.1"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		IPAddresses:  []net.IP{net.ParseIP("127.0.0.1")},
	}
	leafDER, err := x509.CreateCertificate(rand.Reader, leafTmpl, caCert, &leafKey.PublicKey, caKey)
	if err != nil {
		t.Fatal(err)
	}

	srv = httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case "/api/me":
			_ = json.NewEncoder(w).Encode(map[string]string{"name": "CA Test", "email": "ca@example.test"})
		default:
			http.NotFound(w, r)
		}
	}))
	srv.TLS = &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{leafDER}, PrivateKey: leafKey}}}
	srv.StartTLS()
	t.Cleanup(srv.Close)
	return srv, caPath
}

func TestProbeServerWithCATrustsPrivateCA(t *testing.T) {
	srv, caPath := privateCATLSServer(t)

	if got := probeServerWithCA(srv.URL, ""); got.healthy {
		t.Fatal("probe without a CA file unexpectedly trusted the private CA")
	}
	if got := probeServerWithCA(srv.URL, caPath); !got.healthy {
		t.Fatalf("probe with CA file = %+v, want healthy", got)
	}
}

func TestRunAuthStatusTrustsConfiguredCA(t *testing.T) {
	srv, caPath := privateCATLSServer(t)
	redirectTestHome(t, t.TempDir())
	t.Setenv("MULTICA_TOKEN", "mul_ca_status_token")
	t.Setenv("MULTICA_SERVER_URL", srv.URL)

	stderr := captureStderr(t)
	if err := runAuthStatus(testCmd(), nil); err != nil {
		stderr.restore()
		t.Fatalf("runAuthStatus without CA file: %v", err)
	}
	if out := stderr.read(); !strings.Contains(out, "Could not verify the token") {
		t.Fatalf("auth status should have failed TLS verification without a CA file:\n%s", out)
	}

	cfg := cli.CLIConfig{CACertFile: caPath}
	if err := cli.SaveCLIConfig(cfg); err != nil {
		t.Fatal(err)
	}

	stderr = captureStderr(t)
	if err := runAuthStatus(testCmd(), nil); err != nil {
		stderr.restore()
		t.Fatalf("runAuthStatus with CA file: %v", err)
	}
	out := stderr.read()
	if !strings.Contains(out, "CA Test") {
		t.Fatalf("auth status did not reach the private-CA server:\n%s", out)
	}
}

func TestRunAuthLoginTokenTrustsConfiguredCA(t *testing.T) {
	srv, caPath := privateCATLSServer(t)
	redirectTestHome(t, t.TempDir())

	cfg := cli.CLIConfig{ServerURL: srv.URL, CACertFile: caPath}
	if err := cli.SaveCLIConfig(cfg); err != nil {
		t.Fatal(err)
	}

	if err := runAuthLoginToken(testCmd(), "mul_ca_login_token"); err != nil {
		t.Fatalf("runAuthLoginToken with CA file: %v", err)
	}
	saved, err := cli.LoadCLIConfig()
	if err != nil {
		t.Fatal(err)
	}
	if saved.Token != "mul_ca_login_token" {
		t.Fatalf("saved token = %q, want the login token", saved.Token)
	}
	if saved.CACertFile != caPath {
		t.Fatalf("saving the login dropped ca_cert_file: got %q", saved.CACertFile)
	}
}

func TestRunAuthLoginTokenFailsWithoutCA(t *testing.T) {
	srv, _ := privateCATLSServer(t)
	redirectTestHome(t, t.TempDir())
	t.Setenv("MULTICA_SERVER_URL", srv.URL)

	if err := runAuthLoginToken(testCmd(), "mul_ca_login_token"); err == nil {
		t.Fatal("login without a CA file unexpectedly succeeded against a private-CA server")
	}
}

func TestResolveCACertFilePrecedence(t *testing.T) {
	redirectTestHome(t, t.TempDir())
	if err := cli.SaveCLIConfig(cli.CLIConfig{CACertFile: "/profile/ca.pem"}); err != nil {
		t.Fatal(err)
	}

	if got := resolveCACertFile(testCmd()); got != "/profile/ca.pem" {
		t.Fatalf("resolveCACertFile = %q, want the profile value", got)
	}
	if got := resolveHumanCACertFile(testCmd()); got != "/profile/ca.pem" {
		t.Fatalf("resolveHumanCACertFile = %q, want the profile value", got)
	}

	t.Setenv("MULTICA_CA_CERT_FILE", " /env/ca.pem ")
	if got := resolveCACertFile(testCmd()); got != "/env/ca.pem" {
		t.Fatalf("resolveCACertFile with env = %q, want the env value", got)
	}
	if got := resolveHumanCACertFile(testCmd()); got != "/env/ca.pem" {
		t.Fatalf("resolveHumanCACertFile with env = %q, want the env value", got)
	}

	// A daemon-managed task without its own config root must not inherit the
	// user-global profile's trust anchor.
	os.Unsetenv("MULTICA_CA_CERT_FILE")
	t.Setenv("MULTICA_TASK_ID", "task-test")
	if got := resolveCACertFile(testCmd()); got != "" {
		t.Fatalf("resolveCACertFile in an isolated task = %q, want empty", got)
	}
}

func TestApplyConfigSetCACertFile(t *testing.T) {
	dir := t.TempDir()
	caPath := filepath.Join(dir, "ca.pem")
	if err := writeTestCAFile(t, caPath); err != nil {
		t.Fatal(err)
	}

	cfg := cli.CLIConfig{}
	if err := applyConfigSet(&cfg, "ca_cert_file", caPath); err != nil {
		t.Fatalf("applyConfigSet ca_cert_file: %v", err)
	}
	abs, err := filepath.Abs(caPath)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.CACertFile != abs {
		t.Fatalf("CACertFile = %q, want %q", cfg.CACertFile, abs)
	}

	if err := applyConfigSet(&cfg, "ca_cert_file", ""); err != nil {
		t.Fatalf("clear ca_cert_file: %v", err)
	}
	if cfg.CACertFile != "" {
		t.Fatalf("CACertFile after clear = %q, want empty", cfg.CACertFile)
	}
}

func TestApplyConfigSetCACertFileRejectsBadValues(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "missing.pem")
	err := applyConfigSet(&cli.CLIConfig{}, "ca_cert_file", missing)
	if err == nil || !strings.Contains(err.Error(), "invalid ca_cert_file") {
		t.Fatalf("missing file error = %v, want invalid ca_cert_file", err)
	}

	garbage := filepath.Join(t.TempDir(), "garbage.pem")
	if err := os.WriteFile(garbage, []byte("not a certificate"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := applyConfigSet(&cli.CLIConfig{}, "ca_cert_file", garbage); err == nil {
		t.Fatal("expected error for a non-PEM ca_cert_file")
	}

	keyPath := filepath.Join(t.TempDir(), "key.pem")
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(keyPath, pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: der}), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := applyConfigSet(&cli.CLIConfig{}, "ca_cert_file", keyPath); err == nil {
		t.Fatal("expected error for a private key ca_cert_file")
	}
}

func TestRunConfigShowPrintsCACertFile(t *testing.T) {
	redirectTestHome(t, t.TempDir())
	caPath := filepath.Join(t.TempDir(), "ca.pem")
	if err := writeTestCAFile(t, caPath); err != nil {
		t.Fatal(err)
	}
	if err := cli.SaveCLIConfig(cli.CLIConfig{CACertFile: caPath}); err != nil {
		t.Fatal(err)
	}

	out, err := captureStdout(t, func() error { return runConfigShow(testCmd(), nil) })
	if err != nil {
		t.Fatalf("runConfigShow: %v", err)
	}
	if !strings.Contains(out, "ca_cert_file:") || !strings.Contains(out, caPath) {
		t.Fatalf("config show missing ca_cert_file:\n%s", out)
	}
}

// writeTestCAFile writes a minimal self-signed CA certificate as PEM.
func writeTestCAFile(t *testing.T, path string) error {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return err
	}
	tmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(time.Now().UnixNano()),
		Subject:               pkix.Name{CommonName: "config test CA"},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(24 * time.Hour),
		IsCA:                  true,
		BasicConstraintsValid: true,
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageDigitalSignature,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		return err
	}
	return os.WriteFile(path, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0o600)
}
