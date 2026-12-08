package handler

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/gorilla/websocket"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/multica-ai/multica/server/internal/middleware"
	"github.com/multica-ai/multica/server/internal/realtime"
	"github.com/multica-ai/multica/server/internal/service/aigateway"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

const (
	asrBytesPerMS         = 32 // 16 kHz, signed 16-bit mono PCM
	asrMaxAudioFrameBytes = 16000
	asrMaxStartBytes      = 64 << 10
	asrStartTimeout       = 5 * time.Second
	asrIdleTimeout        = 10 * time.Second
	asrFinishTimeout      = 7 * time.Second
	asrWriteTimeout       = 2 * time.Second
)

var asrUpgrader = websocket.Upgrader{CheckOrigin: realtime.CheckOrigin}

// The registry is process-local. A user's lock serializes quota checks with
// final usage writes so two streams cannot spend the same remaining audio.
var asrUsers = struct {
	sync.Mutex
	users map[pgtype.UUID]*asrUserUsage
}{users: make(map[pgtype.UUID]*asrUserUsage)}

type asrUserUsage struct {
	references  int // protected by the registry lock
	mu          sync.Mutex
	sessions    int
	activeBytes int64
	day         time.Time
	usedMS      int64
}

func retainASRUser(userID pgtype.UUID) (*asrUserUsage, func()) {
	asrUsers.Lock()
	user := asrUsers.users[userID]
	if user == nil {
		user = &asrUserUsage{}
		asrUsers.users[userID] = user
	}
	user.references++
	asrUsers.Unlock()
	return user, func() {
		asrUsers.Lock()
		defer asrUsers.Unlock()
		user.references--
		if user.references == 0 {
			delete(asrUsers.users, userID)
		}
	}
}

func (h *Handler) loadASRUsage(ctx context.Context, userID pgtype.UUID, day time.Time) (int64, error) {
	return h.Queries.SumAIGatewayUserASRAudioMsSince(ctx, db.SumAIGatewayUserASRAudioMsSinceParams{
		UserID:    userID,
		CreatedAt: pgtype.Timestamptz{Time: day, Valid: true},
	})
}

func (h *Handler) requireAIGatewayASR(w http.ResponseWriter) (*aigateway.Service, bool) {
	svc, ok := h.requireAIGatewayEnabled(w)
	if !ok {
		return nil, false
	}
	if !svc.Config.ASREnabled() {
		writeAIGatewayError(w, http.StatusServiceUnavailable, "asr_not_configured", "Speech recognition is not configured")
		return nil, false
	}
	return svc, true
}

func (h *Handler) AIGatewayASRStream(w http.ResponseWriter, r *http.Request) {
	svc, ok := h.requireAIGatewayASR(w)
	if !ok {
		return
	}
	userID, err := pgUUIDFromString(requestUserID(r))
	if err != nil || !middleware.IsPersonalAccessToken(r.Context()) {
		writeAIGatewayError(w, http.StatusUnauthorized, "unauthenticated", "A valid device bearer token is required")
		return
	}
	policy, err := h.resolveEffectiveAIGatewayPolicy(r.Context(), svc, userID)
	if err != nil {
		writeAIGatewayError(w, http.StatusInternalServerError, "internal", "Could not load AI gateway policy")
		return
	}
	if !policy.UserEnabled {
		writeAIGatewayError(w, http.StatusForbidden, "policy_disabled", "AI gateway access is disabled for this user")
		return
	}

	user, release := retainASRUser(userID)
	defer release()
	session := asrStreamSession{
		h: h, svc: svc, userID: userID, user: user, id: uuid.NewString(),
		dailyMS: int64(svc.Config.ASR.DailySeconds) * 1000,
		maxMS:   int64(svc.Config.ASR.MaxSessionSeconds) * 1000,
	}
	if status, code, message := session.admit(r.Context()); status != 0 {
		writeAIGatewayError(w, status, code, message)
		return
	}
	client, err := asrUpgrader.Upgrade(w, r, nil)
	if err != nil {
		user.mu.Lock()
		user.sessions--
		user.mu.Unlock()
		return
	}
	started := time.Now()
	outcome := session.run(r.Context(), client)
	closeCode := websocket.CloseNormalClosure
	if outcome.event.Type == "error" {
		closeCode = websocket.ClosePolicyViolation
		slog.Info("ai_gateway: speech recognition session failed", "user_id", userID, "session_id", session.id,
			"engine", svc.Config.ASR.Engine, "audio_ms", session.bytes/asrBytesPerMS, "code", outcome.event.Code)
	}
	if outcome.event.Type != "" {
		_ = writeASREvent(client, outcome.event)
	}
	_ = client.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(closeCode, ""), time.Now().Add(asrWriteTimeout))
	_ = client.Close()
	session.record(outcome, started)
}

type asrStreamSession struct {
	h       *Handler
	svc     *aigateway.Service
	userID  pgtype.UUID
	user    *asrUserUsage
	id      string
	bytes   int64
	dailyMS int64
	maxMS   int64
}

func (s *asrStreamSession) refreshUsage(ctx context.Context) error {
	day := aigateway.DayStart(s.svc.CurrentTime())
	if day.Equal(s.user.day) {
		return nil
	}
	used, err := s.h.loadASRUsage(ctx, s.userID, day)
	if err != nil {
		return err
	}
	s.user.day, s.user.usedMS = day, used
	return nil
}

func (s *asrStreamSession) admit(ctx context.Context) (int, string, string) {
	s.user.mu.Lock()
	defer s.user.mu.Unlock()
	if err := s.refreshUsage(ctx); err != nil {
		return http.StatusInternalServerError, "internal", "Could not load speech recognition usage"
	}
	if s.user.activeBytes >= (s.dailyMS-s.user.usedMS)*asrBytesPerMS {
		return http.StatusTooManyRequests, "quota_exceeded", "Daily speech recognition quota exhausted"
	}
	if s.user.sessions >= 2 {
		return http.StatusTooManyRequests, "too_many_sessions", "Too many active speech recognition sessions"
	}
	s.user.sessions++
	return 0, "", ""
}

func (s *asrStreamSession) acceptAudio(ctx context.Context, size int) asrOutcome {
	s.user.mu.Lock()
	defer s.user.mu.Unlock()
	if err := s.refreshUsage(ctx); err != nil {
		return asrFailure("internal", "Could not load speech recognition usage", false, http.StatusInternalServerError)
	}
	if s.user.activeBytes+int64(size) > (s.dailyMS-s.user.usedMS)*asrBytesPerMS {
		return asrQuotaExceeded
	}
	s.bytes += int64(size)
	s.user.activeBytes += int64(size)
	if s.bytes >= s.maxMS*asrBytesPerMS {
		return asrFailure("session_too_long", "Speech recognition session reached its duration limit", true, http.StatusRequestTimeout)
	}
	return asrOutcome{}
}

func (s *asrStreamSession) record(outcome asrOutcome, started time.Time) {
	latency := time.Since(started).Milliseconds()
	audioMS := s.bytes / asrBytesPerMS
	s.user.mu.Lock()
	defer s.user.mu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), aiGatewayUsageWriteTimeout)
	defer cancel()
	_, err := s.h.Queries.InsertAIGatewayUsageLog(ctx, db.InsertAIGatewayUsageLogParams{
		UserID: s.userID, ServiceType: "asr", Model: s.svc.Config.ASR.Engine,
		AudioMs: audioMS, StatusCode: int32(outcome.status), LatencyMs: int32(latency),
	})
	s.user.activeBytes -= s.bytes
	s.user.sessions--
	if s.user.day.Equal(aigateway.DayStart(s.svc.CurrentTime())) {
		s.user.usedMS += audioMS
	}
	if err != nil {
		slog.Warn("ai_gateway: failed to record speech recognition usage", "user_id", s.userID, "session_id", s.id,
			"engine", s.svc.Config.ASR.Engine, "audio_ms", audioMS, "code", "internal")
	}
}

type asrOutcome struct {
	event  aigateway.ASREvent
	status int
}

func asrFailure(code, message string, retryable bool, status int) asrOutcome {
	return asrOutcome{event: aigateway.ASREvent{Type: "error", Code: code, Message: message, Retryable: retryable}, status: status}
}

var (
	asrBadStart            = asrFailure("bad_request", "Expected a valid start message within 5 seconds", false, http.StatusBadRequest)
	asrBadMessage          = asrFailure("bad_request", "Invalid speech recognition message", false, http.StatusBadRequest)
	asrUpstreamUnavailable = asrFailure("upstream_unavailable", "Could not reach the speech recognition provider", true, http.StatusBadGateway)
	asrIdle                = asrFailure("idle_timeout", "Timed out waiting for audio", true, http.StatusRequestTimeout)
	asrQuotaExceeded       = asrFailure("quota_exceeded", "Daily speech recognition quota exhausted", false, http.StatusTooManyRequests)
	asrClientClosed        = asrOutcome{status: 499}
	errASRClientCancel     = errors.New("speech recognition cancelled by client")
	errASRClientGone       = errors.New("speech recognition client disconnected")
)

func asrInterrupted(ctx context.Context) asrOutcome {
	if errors.Is(context.Cause(ctx), errASRClientCancel) {
		return asrOutcome{status: http.StatusOK}
	}
	return asrClientClosed
}

func (s *asrStreamSession) run(parent context.Context, client *websocket.Conn) asrOutcome {
	_ = client.SetReadDeadline(time.Now().Add(asrStartTimeout))
	first, err := readASRClientMessage(client, asrMaxStartBytes)
	var start struct {
		Type       string                 `json:"type"`
		Format     string                 `json:"format"`
		SampleRate int                    `json:"sampleRate"`
		Hotwords   []aigateway.ASRHotword `json:"hotwords"`
	}
	if err != nil || first.kind != websocket.TextMessage || json.Unmarshal(first.data, &start) != nil ||
		start.Type != "start" || start.Format != "pcm_s16le" || start.SampleRate != 16000 {
		return asrBadStart
	}
	_ = client.SetReadDeadline(time.Time{})

	ctx, cancel := context.WithCancelCause(parent)
	defer cancel(nil)
	incoming := make(chan asrClientMessage)
	go readASRClient(ctx, client, incoming, cancel)

	dialCtx, cancelDial := context.WithTimeout(ctx, asrStartTimeout)
	upstream, err := s.svc.Config.ASR.Dial(dialCtx, s.id, start.Hotwords)
	cancelDial()
	if err != nil {
		if ctx.Err() != nil {
			return asrInterrupted(ctx)
		}
		return asrUpstreamUnavailable
	}
	defer upstream.Close()
	stopClosing := context.AfterFunc(ctx, func() { _ = upstream.Close() })
	defer stopClosing()

	_ = upstream.SetReadDeadline(time.Now().Add(asrStartTimeout))
	ack, err := aigateway.ReadTencentASRMessage(upstream)
	if ctx.Err() != nil {
		return asrInterrupted(ctx)
	}
	if err != nil {
		return asrUpstreamUnavailable
	}
	if ack.Code != 0 {
		return s.providerFailure(ack)
	}
	if ack.Final == 1 {
		return asrUpstreamUnavailable
	}
	_ = upstream.SetReadDeadline(time.Time{})
	if err := writeASREvent(client, aigateway.ASREvent{Type: "ready", SessionID: s.id, MaxSessionMs: s.maxMS}); err != nil {
		return asrClientClosed
	}

	results := make(chan asrUpstreamRead)
	go readASRUpstream(ctx, upstream, results)
	return s.relay(ctx, client, upstream, incoming, results)
}

type asrClientMessage struct {
	kind    int
	data    []byte
	command string
}

func readASRClientMessage(conn *websocket.Conn, maxBytes int64) (asrClientMessage, error) {
	kind, reader, err := conn.NextReader()
	if err != nil {
		return asrClientMessage{}, err
	}
	data, err := io.ReadAll(io.LimitReader(reader, maxBytes+1))
	if int64(len(data)) > maxBytes {
		return asrClientMessage{kind: kind}, nil
	}
	return asrClientMessage{kind: kind, data: data}, err
}

func readASRClient(ctx context.Context, client *websocket.Conn, incoming chan<- asrClientMessage, cancel context.CancelCauseFunc) {
	for ctx.Err() == nil {
		msg, err := readASRClientMessage(client, asrMaxAudioFrameBytes)
		if err != nil {
			cancel(errASRClientGone)
			return
		}
		if msg.kind == websocket.TextMessage {
			var control struct {
				Type string `json:"type"`
			}
			if json.Unmarshal(msg.data, &control) == nil {
				msg.command = control.Type
			}
			if msg.command == "cancel" {
				cancel(errASRClientCancel)
				return
			}
		}
		select {
		case incoming <- msg:
		case <-ctx.Done():
			return
		}
	}
}

type asrUpstreamRead struct {
	message aigateway.TencentASRMessage
	err     error
}

func readASRUpstream(ctx context.Context, upstream *websocket.Conn, results chan<- asrUpstreamRead) {
	for ctx.Err() == nil {
		message, err := aigateway.ReadTencentASRMessage(upstream)
		select {
		case results <- asrUpstreamRead{message: message, err: err}:
		case <-ctx.Done():
			return
		}
		if err != nil || message.Code != 0 || message.Final == 1 {
			return
		}
	}
}

func (s *asrStreamSession) relay(ctx context.Context, client, upstream *websocket.Conn, incoming <-chan asrClientMessage, results <-chan asrUpstreamRead) asrOutcome {
	packetSize := s.svc.Config.ASR.PacketMS * asrBytesPerMS
	var pending []byte
	stopping := false
	timer := time.NewTimer(asrIdleTimeout)
	defer timer.Stop()
	for ctx.Err() == nil {
		select {
		case <-ctx.Done():
			return asrInterrupted(ctx)
		case <-timer.C:
			if stopping {
				return asrUpstreamUnavailable
			}
			return asrIdle
		case msg := <-incoming:
			if stopping {
				return asrBadMessage
			}
			switch {
			case msg.kind == websocket.BinaryMessage && len(msg.data) > 0 && len(msg.data)%2 == 0:
				if outcome := s.acceptAudio(ctx, len(msg.data)); outcome.status != 0 {
					return outcome
				}
				timer.Reset(asrIdleTimeout)
				pending = append(pending, msg.data...)
				sent := 0
				for len(pending)-sent >= packetSize {
					if err := writeASRMessage(upstream, websocket.BinaryMessage, pending[sent:sent+packetSize]); err != nil {
						return asrWriteFailure(ctx)
					}
					sent += packetSize
				}
				pending = pending[:copy(pending, pending[sent:])]
			case msg.command == "stop":
				if len(pending) > 0 {
					if err := writeASRMessage(upstream, websocket.BinaryMessage, pending); err != nil {
						return asrWriteFailure(ctx)
					}
				}
				if err := writeASRMessage(upstream, websocket.TextMessage, []byte(`{"type":"end"}`)); err != nil {
					return asrWriteFailure(ctx)
				}
				stopping = true
				timer.Reset(asrFinishTimeout)
			default:
				return asrBadMessage
			}
		case result := <-results:
			if ctx.Err() != nil {
				return asrInterrupted(ctx)
			}
			if result.err != nil {
				return asrUpstreamUnavailable
			}
			if result.message.Code != 0 {
				return s.providerFailure(result.message)
			}
			if event := result.message.Event(); event != nil {
				if err := writeASREvent(client, *event); err != nil {
					return asrClientClosed
				}
			}
			if result.message.Final == 1 {
				return asrOutcome{event: aigateway.ASREvent{Type: "end", AudioMs: s.bytes / asrBytesPerMS}, status: http.StatusOK}
			}
		}
	}
	return asrInterrupted(ctx)
}

func (s *asrStreamSession) providerFailure(message aigateway.TencentASRMessage) asrOutcome {
	status := http.StatusBadGateway
	if message.Code == 4008 {
		status = http.StatusRequestTimeout
	}
	// The provider may include invalid request parameters in its error text.
	cfg := s.svc.Config.ASR
	for _, credential := range []string{cfg.SecretKey, cfg.SecretID, cfg.AppID} {
		for _, value := range []string{credential, url.QueryEscape(credential), url.PathEscape(credential)} {
			if value != "" {
				message.Message = strings.ReplaceAll(message.Message, value, "[redacted]")
			}
		}
	}
	return asrOutcome{event: *message.Event(), status: status}
}

func asrWriteFailure(ctx context.Context) asrOutcome {
	if ctx.Err() != nil {
		return asrInterrupted(ctx)
	}
	return asrUpstreamUnavailable
}

func writeASRMessage(conn *websocket.Conn, kind int, data []byte) error {
	_ = conn.SetWriteDeadline(time.Now().Add(asrWriteTimeout))
	return conn.WriteMessage(kind, data)
}

func writeASREvent(conn *websocket.Conn, event aigateway.ASREvent) error {
	_ = conn.SetWriteDeadline(time.Now().Add(asrWriteTimeout))
	return conn.WriteJSON(event)
}
