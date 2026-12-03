package httptransport

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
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
)

// testCA is a throwaway root CA plus a leaf certificate signed by it, so the
// tests can prove real verification instead of InsecureSkipVerify.
type testCA struct {
	cert    *x509.Certificate
	key     *ecdsa.PrivateKey
	pemPath string
}

func newTestCA(t *testing.T) *testCA {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(time.Now().UnixNano()),
		Subject:               pkix.Name{CommonName: "httptransport test CA"},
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
	return &testCA{cert: cert, key: key, pemPath: path}
}

// leaf returns a server certificate for 127.0.0.1 signed by the CA.
func (ca *testCA) leaf(t *testing.T) tls.Certificate {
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
	der, err := x509.CreateCertificate(rand.Reader, tmpl, ca.cert, &key.PublicKey, ca.key)
	if err != nil {
		t.Fatal(err)
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}
}

func newTLSServer(t *testing.T, ca *testCA) *httptest.Server {
	t.Helper()
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	}))
	srv.TLS = &tls.Config{Certificates: []tls.Certificate{ca.leaf(t)}}
	srv.StartTLS()
	t.Cleanup(srv.Close)
	return srv
}

func getStatus(t *testing.T, client *http.Client, url string) (int, error) {
	t.Helper()
	resp, err := client.Get(url)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	return resp.StatusCode, nil
}

func TestTLSClientConfigForCAFile_EmptyPath(t *testing.T) {
	cfg, err := TLSClientConfigForCAFile("")
	if err != nil {
		t.Fatalf("TLSClientConfigForCAFile(\"\") error = %v", err)
	}
	if cfg != nil {
		t.Fatalf("TLSClientConfigForCAFile(\"\") = %+v, want nil", cfg)
	}
	if cfg, err := TLSClientConfigForCAFile("   \n\t"); err != nil || cfg != nil {
		t.Fatalf("whitespace path = %+v, %v; want nil, nil", cfg, err)
	}
}

func TestTLSClientConfigForCAFile_MissingFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "missing-ca.pem")
	_, err := TLSClientConfigForCAFile(path)
	if err == nil {
		t.Fatal("expected error for missing CA file")
	}
	if !strings.Contains(err.Error(), path) {
		t.Fatalf("error %q does not name path %q", err, path)
	}
}

func TestTLSClientConfigForCAFile_NonPEM(t *testing.T) {
	path := filepath.Join(t.TempDir(), "garbage.pem")
	if err := os.WriteFile(path, []byte("this is not a certificate\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := TLSClientConfigForCAFile(path); err == nil {
		t.Fatal("expected error for non-PEM file")
	}
}

func TestTLSClientConfigForCAFile_RejectsPrivateKey(t *testing.T) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "private-key.pem")
	if err := os.WriteFile(path, pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: der}), 0o600); err != nil {
		t.Fatal(err)
	}
	_, err = TLSClientConfigForCAFile(path)
	if err == nil {
		t.Fatal("expected error for private key file")
	}
	if !strings.Contains(err.Error(), "private key") {
		t.Fatalf("error %q does not mention private keys", err)
	}
}

func TestCloneDefaultWithCAFile_VerifiesAgainstPrivateCA(t *testing.T) {
	ca := newTestCA(t)
	srv := newTLSServer(t, ca)

	plain := &http.Client{Transport: CloneDefault()}
	if _, err := getStatus(t, plain, srv.URL); err == nil {
		t.Fatal("default client unexpectedly trusted the private CA")
	}

	transport, err := CloneDefaultWithCAFile(ca.pemPath)
	if err != nil {
		t.Fatalf("CloneDefaultWithCAFile: %v", err)
	}
	trusted := &http.Client{Transport: transport}
	if status, err := getStatus(t, trusted, srv.URL); err != nil {
		t.Fatalf("client with CA file failed: %v", err)
	} else if status != http.StatusOK {
		t.Fatalf("status = %d, want 200", status)
	}

	// A different CA must still fail: verification is real, not skipped.
	other := newTestCA(t)
	otherTransport, err := CloneDefaultWithCAFile(other.pemPath)
	if err != nil {
		t.Fatalf("CloneDefaultWithCAFile(other): %v", err)
	}
	if _, err := getStatus(t, &http.Client{Transport: otherTransport}, srv.URL); err == nil {
		t.Fatal("client with an unrelated CA unexpectedly trusted the server certificate")
	}
}

func TestCloneDefaultWithCAFile_EmptyPathReturnsDefault(t *testing.T) {
	transport, err := CloneDefaultWithCAFile("")
	if err != nil {
		t.Fatalf("CloneDefaultWithCAFile(\"\"): %v", err)
	}
	base, ok := transport.(*http.Transport)
	if !ok {
		t.Fatalf("transport type = %T, want *http.Transport", transport)
	}
	if base.TLSClientConfig != nil && base.TLSClientConfig.RootCAs != nil {
		t.Fatal("empty CA path must not install custom root CAs")
	}
}

func TestApplyCAFileToTransport(t *testing.T) {
	ca := newTestCA(t)
	tr := &http.Transport{}
	if err := ApplyCAFileToTransport(tr, ca.pemPath); err != nil {
		t.Fatalf("ApplyCAFileToTransport: %v", err)
	}
	if tr.TLSClientConfig == nil || tr.TLSClientConfig.RootCAs == nil {
		t.Fatal("TLSClientConfig.RootCAs not set")
	}
	if tr.TLSClientConfig.MinVersion != tls.VersionTLS12 {
		t.Fatalf("MinVersion = %x, want TLS 1.2", tr.TLSClientConfig.MinVersion)
	}

	// Empty path leaves the transport untouched.
	untouched := &http.Transport{}
	if err := ApplyCAFileToTransport(untouched, ""); err != nil {
		t.Fatalf("ApplyCAFileToTransport(empty): %v", err)
	}
	if untouched.TLSClientConfig != nil {
		t.Fatal("empty CA path should not create a TLS config")
	}

	// Missing file surfaces the read error.
	if err := ApplyCAFileToTransport(&http.Transport{}, filepath.Join(t.TempDir(), "nope.pem")); err == nil {
		t.Fatal("expected error for missing CA file")
	}

	// A pre-existing TLS config is preserved apart from the trust roots.
	existing := &tls.Config{ServerName: "example.test", MinVersion: tls.VersionTLS13}
	withExisting := &http.Transport{TLSClientConfig: existing}
	if err := ApplyCAFileToTransport(withExisting, ca.pemPath); err != nil {
		t.Fatalf("ApplyCAFileToTransport(existing): %v", err)
	}
	if withExisting.TLSClientConfig.ServerName != "example.test" {
		t.Fatal("existing ServerName was dropped")
	}
	if withExisting.TLSClientConfig.MinVersion != tls.VersionTLS13 {
		t.Fatal("existing higher MinVersion was lowered")
	}
	if existing.RootCAs != nil {
		t.Fatal("the original TLS config was mutated instead of cloned")
	}
}
