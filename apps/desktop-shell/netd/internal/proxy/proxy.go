package proxy

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
)

// TargetDialer is the subset of dialer.SmartDialer required by the CONNECT proxy.
type TargetDialer interface {
	DialTarget(ctx context.Context) (net.Conn, error)
	TargetConfig() (canonicalHost, lanAddr, tailnetAddr string)
}

type closeWriter interface {
	CloseWrite() error
}

// Server is a strict whitelist HTTP CONNECT proxy listening on 127.0.0.1:0.
// It only permits CONNECT requests targeting the configured canonicalHost on allowed ports
// (443, 13000, or the configured lanAddr/tailnetAddr ports) and always routes them via SmartDialer.
type Server struct {
	dialer TargetDialer
	ln     net.Listener
	httpSv *http.Server

	mu         sync.Mutex
	activeConn map[net.Conn]struct{}
	wg         sync.WaitGroup
}

// New creates and binds a new whitelist CONNECT proxy on 127.0.0.1:0.
func New(dialer TargetDialer) (*Server, error) {
	if dialer == nil {
		return nil, errors.New("proxy dialer is required")
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	s := &Server{
		dialer:     dialer,
		ln:         ln,
		activeConn: make(map[net.Conn]struct{}),
	}
	s.httpSv = &http.Server{
		Handler:           s,
		ReadHeaderTimeout: 10 * time.Second,
	}
	return s, nil
}

// Port returns the ephemeral localhost port the proxy is listening on.
func (s *Server) Port() int {
	return s.ln.Addr().(*net.TCPAddr).Port
}

// Addr returns the host:port address the proxy is listening on.
func (s *Server) Addr() string {
	return s.ln.Addr().String()
}

// Serve begins accepting HTTP CONNECT requests until Shutdown or Close is called.
func (s *Server) Serve() error {
	err := s.httpSv.Serve(s.ln)
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}

// Shutdown stops accepting new connections and closes active tunnels.
func (s *Server) Shutdown(ctx context.Context) error {
	err := s.httpSv.Shutdown(ctx)
	s.closeActiveConns()
	s.wg.Wait()
	return err
}

// Close immediately closes the listener and any active tunnels.
func (s *Server) Close() error {
	err := s.httpSv.Close()
	s.closeActiveConns()
	s.wg.Wait()
	return err
}

func (s *Server) closeActiveConns() {
	s.mu.Lock()
	conns := make([]net.Conn, 0, len(s.activeConn))
	for c := range s.activeConn {
		conns = append(conns, c)
	}
	s.mu.Unlock()

	for _, c := range conns {
		_ = c.Close()
	}
}

func (s *Server) registerConn(c net.Conn) {
	s.mu.Lock()
	s.activeConn[c] = struct{}{}
	s.mu.Unlock()
}

func (s *Server) unregisterConn(c net.Conn) {
	s.mu.Lock()
	delete(s.activeConn, c)
	s.mu.Unlock()
}

// ServeHTTP enforces strict CONNECT-only canonicalHost whitelisting and tunnels bytes.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodConnect {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}

	authority := r.Host
	if authority == "" {
		authority = r.URL.Host
	}
	if !s.isAllowedTarget(authority) {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}

	upstream, err := s.dialer.DialTarget(r.Context())
	if err != nil {
		http.Error(w, "bad gateway", http.StatusBadGateway)
		return
	}

	hijacker, ok := w.(http.Hijacker)
	if !ok {
		_ = upstream.Close()
		http.Error(w, "hijacking not supported", http.StatusInternalServerError)
		return
	}

	clientConn, brw, err := hijacker.Hijack()
	if err != nil {
		_ = upstream.Close()
		return
	}

	s.wg.Add(1)
	defer s.wg.Done()

	s.registerConn(clientConn)
	defer s.unregisterConn(clientConn)
	defer func() {
		_ = clientConn.Close()
		_ = upstream.Close()
	}()

	if _, err := io.WriteString(clientConn, "HTTP/1.1 200 Connection Established\r\n\r\n"); err != nil {
		return
	}

	var clientReader io.Reader = clientConn
	if buffered := brw.Reader.Buffered(); buffered > 0 {
		clientReader = io.MultiReader(io.LimitReader(brw.Reader, int64(buffered)), clientConn)
	}

	relayBidirectional(clientConn, clientReader, upstream)
}

func (s *Server) isAllowedTarget(authority string) bool {
	reqHost, reqPort, err := net.SplitHostPort(strings.TrimSpace(authority))
	if err != nil || reqHost == "" || reqPort == "" {
		return false
	}

	canonicalHost, lanAddr, tailnetAddr := s.dialer.TargetConfig()
	canonicalHost = strings.TrimSpace(canonicalHost)
	if canonicalHost == "" {
		return false
	}
	if !strings.EqualFold(reqHost, canonicalHost) {
		return false
	}

	if reqPort == "443" || reqPort == "13000" {
		return true
	}
	if _, lanPort, err := net.SplitHostPort(strings.TrimSpace(lanAddr)); err == nil && lanPort != "" && reqPort == lanPort {
		return true
	}
	if _, tailnetPort, err := net.SplitHostPort(strings.TrimSpace(tailnetAddr)); err == nil && tailnetPort != "" && reqPort == tailnetPort {
		return true
	}
	return false
}

func relayBidirectional(clientConn net.Conn, clientReader io.Reader, upstream net.Conn) {
	var wg sync.WaitGroup
	wg.Add(2)

	// Client -> Upstream
	go func() {
		defer wg.Done()
		_, err := io.Copy(upstream, clientReader)
		if err != nil {
			_ = upstream.Close()
			_ = clientConn.Close()
			return
		}
		halfCloseWrite(upstream)
	}()

	// Upstream -> Client
	go func() {
		defer wg.Done()
		_, err := io.Copy(clientConn, upstream)
		if err != nil {
			_ = clientConn.Close()
			_ = upstream.Close()
			return
		}
		halfCloseWrite(clientConn)
	}()

	wg.Wait()
}

func halfCloseWrite(conn net.Conn) {
	if cw, ok := conn.(closeWriter); ok {
		_ = cw.CloseWrite()
	}
}
