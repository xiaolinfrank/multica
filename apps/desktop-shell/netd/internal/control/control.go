package control

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"time"

	"github.com/multica-ai/multica/apps/desktop-shell/netd/internal/dialer"
)

const (
	TokenHeader      = "X-Netd-Control-Token"
	maxJSONBodyBytes = 1 << 20 // 1 MiB
)

// Controller is the subset of dialer.SmartDialer used by the control API.
type Controller interface {
	Status() dialer.NetworkStatus
	UpdateConfig(ctx context.Context, update dialer.ConfigUpdate) dialer.NetworkStatus
	Enroll(ctx context.Context, req dialer.EnrollRequest) (dialer.NetworkStatus, error)
	ProbeNow(ctx context.Context) dialer.NetworkStatus
	ResetTunnel(ctx context.Context) (dialer.NetworkStatus, error)
}

// Server serves the local authenticated management HTTP API on 127.0.0.1:0.
type Server struct {
	controller Controller
	token      []byte
	ln         net.Listener
	httpSv     *http.Server
}

// New creates and binds a new local control API server on 127.0.0.1:0.
func New(controller Controller, token string) (*Server, error) {
	if controller == nil {
		return nil, errors.New("control controller is required")
	}
	if token == "" {
		return nil, errors.New("control token is required")
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}

	s := &Server{
		controller: controller,
		token:      []byte(token),
		ln:         ln,
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/_local/health", s.handleHealth)
	mux.HandleFunc("/_local/status", s.requireAuth(s.handleStatus))
	mux.HandleFunc("/_local/config", s.requireAuth(s.handleConfig))
	mux.HandleFunc("/_local/enroll", s.requireAuth(s.handleEnroll))
	mux.HandleFunc("/_local/probe-now", s.requireAuth(s.handleProbeNow))
	mux.HandleFunc("/_local/reset-tunnel", s.requireAuth(s.handleResetTunnel))

	s.httpSv = &http.Server{
		Handler:           mux,
		ReadHeaderTimeout: 10 * time.Second,
	}
	return s, nil
}

// Port returns the ephemeral localhost port the control server is listening on.
func (s *Server) Port() int {
	return s.ln.Addr().(*net.TCPAddr).Port
}

// Addr returns the host:port address the control server is listening on.
func (s *Server) Addr() string {
	return s.ln.Addr().String()
}

// Serve begins accepting control API requests until Shutdown or Close is called.
func (s *Server) Serve() error {
	err := s.httpSv.Serve(s.ln)
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}

// Shutdown gracefully stops the control API server.
func (s *Server) Shutdown(ctx context.Context) error {
	return s.httpSv.Shutdown(ctx)
}

// Close immediately closes the control API server.
func (s *Server) Close() error {
	return s.httpSv.Close()
}

func (s *Server) requireAuth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		got := []byte(r.Header.Get(TokenHeader))
		if len(s.token) == 0 || subtle.ConstantTimeCompare(got, s.token) != 1 {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "unauthorized"})
			return
		}
		next(w, r)
	}
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Server) handleStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		return
	}
	writeJSON(w, http.StatusOK, s.controller.Status())
}

func (s *Server) handleConfig(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		return
	}
	var update dialer.ConfigUpdate
	if err := decodeJSONBody(r.Body, &update); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid json body"})
		return
	}
	status := s.controller.UpdateConfig(r.Context(), update)
	writeJSON(w, http.StatusOK, status)
}

func (s *Server) handleEnroll(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		return
	}
	var req dialer.EnrollRequest
	if err := decodeJSONBody(r.Body, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid json body"})
		return
	}
	if req.ControlURL == "" || req.Hostname == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "controlUrl and hostname are required"})
		return
	}
	status, err := s.controller.Enroll(r.Context(), req)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{
			"error":  err.Error(),
			"status": status,
		})
		return
	}
	writeJSON(w, http.StatusOK, status)
}

func (s *Server) handleProbeNow(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		return
	}
	status := s.controller.ProbeNow(r.Context())
	writeJSON(w, http.StatusOK, status)
}

func (s *Server) handleResetTunnel(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		return
	}
	status, err := s.controller.ResetTunnel(r.Context())
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{
			"error":  err.Error(),
			"status": status,
		})
		return
	}
	writeJSON(w, http.StatusOK, status)
}

func decodeJSONBody(body io.Reader, dst any) error {
	dec := json.NewDecoder(io.LimitReader(body, maxJSONBodyBytes))
	if err := dec.Decode(dst); err != nil {
		return err
	}
	return nil
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}
