package httptransport

import (
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"fmt"
	"net/http"
	"os"
	"strings"
	"time"
)

// CACertFileEnv names the environment variable that points at an additional
// PEM CA bundle trusted by the CLI and daemon. It is read here so every
// caller agrees on the spelling.
const CACertFileEnv = "MULTICA_CA_CERT_FILE"

func CloneDefault() http.RoundTripper {
	if transport, ok := http.DefaultTransport.(*http.Transport); ok {
		cloned := transport.Clone()
		if cloned.HTTP2 == nil {
			cloned.HTTP2 = &http.HTTP2Config{}
		}
		cloned.HTTP2.SendPingTimeout = 15 * time.Second
		cloned.HTTP2.PingTimeout = 10 * time.Second
		return cloned
	}
	return http.DefaultTransport
}

// TLSClientConfigForCAFile builds a *tls.Config trusting the platform roots
// plus the PEM certificates in caCertFile. A blank path returns nil so callers
// can skip configuration entirely.
//
// Building RootCAs explicitly is what makes this work on macOS and Windows:
// with RootCAs == nil, crypto/x509 ignores SSL_CERT_FILE there, and a private
// root CA (e.g. a self-hosted mkcert CA) is rejected. Seeding the pool from
// x509.SystemCertPool keeps the platform verifier fast for public certs while
// the appended PEM covers the private one; verification itself is never
// weakened.
func TLSClientConfigForCAFile(caCertFile string) (*tls.Config, error) {
	caCertFile = strings.TrimSpace(caCertFile)
	if caCertFile == "" {
		return nil, nil
	}
	data, err := os.ReadFile(caCertFile)
	if err != nil {
		return nil, fmt.Errorf("read CA certificate file %q: %w", caCertFile, err)
	}
	// Reject private keys outright: pointing the setting at an identity file
	// must fail loudly instead of silently trusting nothing useful, and a
	// private key must never be read as a trust anchor.
	for rest := data; ; {
		var block *pem.Block
		block, rest = pem.Decode(rest)
		if block == nil {
			break
		}
		if strings.Contains(block.Type, "PRIVATE KEY") {
			return nil, fmt.Errorf("CA certificate file %q must not contain private keys", caCertFile)
		}
	}

	pool, poolErr := x509.SystemCertPool()
	if poolErr != nil || pool == nil {
		pool = x509.NewCertPool()
	}
	if ok := pool.AppendCertsFromPEM(data); !ok {
		return nil, fmt.Errorf("no valid PEM certificates found in CA certificate file %q", caCertFile)
	}
	return &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12}, nil
}

// ApplyCAFileToTransport installs the CA bundle's trust roots on t's TLS
// configuration, preserving every other transport setting. A blank path is a
// no-op.
func ApplyCAFileToTransport(t *http.Transport, caCertFile string) error {
	tlsCfg, err := TLSClientConfigForCAFile(caCertFile)
	if err != nil {
		return err
	}
	if tlsCfg == nil || t == nil {
		return nil
	}
	existing := t.TLSClientConfig
	next := existing.Clone()
	if next == nil {
		next = &tls.Config{}
	}
	next.RootCAs = tlsCfg.RootCAs
	if next.MinVersion < tls.VersionTLS12 {
		next.MinVersion = tls.VersionTLS12
	}
	t.TLSClientConfig = next
	return nil
}

// CloneDefaultWithCAFile clones the default transport and trusts the CA bundle
// when one is configured. The cloned transport keeps CloneDefault's HTTP/2
// ping timeouts.
func CloneDefaultWithCAFile(caCertFile string) (http.RoundTripper, error) {
	tlsCfg, err := TLSClientConfigForCAFile(caCertFile)
	if err != nil {
		return nil, err
	}
	cloned := CloneDefault()
	if tlsCfg == nil {
		return cloned, nil
	}
	transport, ok := cloned.(*http.Transport)
	if !ok {
		return nil, fmt.Errorf("default transport is not an *http.Transport")
	}
	transport.TLSClientConfig = tlsCfg
	return transport, nil
}
