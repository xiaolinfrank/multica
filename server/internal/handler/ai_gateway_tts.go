package handler

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/multica-ai/multica/server/internal/service/aigateway"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

const (
	ttsMaxRequestBytes = 16 << 10
	ttsMaxInputChars   = 150
	ttsMaxConcurrent   = 4
)

type ttsUserUsage struct {
	requests int // protected by ttsUsers
	mu       sync.Mutex
	pending  int64
}

var ttsUsers = struct {
	sync.Mutex
	users map[pgtype.UUID]*ttsUserUsage
}{users: make(map[pgtype.UUID]*ttsUserUsage)}

func acquireTTSUser(userID pgtype.UUID) (*ttsUserUsage, func()) {
	ttsUsers.Lock()
	defer ttsUsers.Unlock()
	user := ttsUsers.users[userID]
	if user == nil {
		user = &ttsUserUsage{}
		ttsUsers.users[userID] = user
	}
	if user.requests >= ttsMaxConcurrent {
		return nil, nil
	}
	user.requests++
	return user, func() {
		ttsUsers.Lock()
		defer ttsUsers.Unlock()
		user.requests--
		if user.requests == 0 {
			delete(ttsUsers.users, userID)
		}
	}
}

func (h *Handler) loadTTSUsage(ctx context.Context, userID pgtype.UUID, day time.Time) (int64, error) {
	return h.Queries.SumAIGatewayUserTTSCharsSince(ctx, db.SumAIGatewayUserTTSCharsSinceParams{
		UserID: userID, CreatedAt: pgtype.Timestamptz{Time: day, Valid: true},
	})
}

type speechRequest struct {
	Input          string  `json:"input"`
	Voice          string  `json:"voice"`
	Speed          float64 `json:"speed"`
	ResponseFormat string  `json:"response_format"`
}

func parseSpeechRequest(w http.ResponseWriter, r *http.Request, cfg aigateway.TTSConfig) (speechRequest, int64, bool) {
	mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mediaType != "application/json" {
		writeAIGatewayError(w, http.StatusBadRequest, "invalid_request", "Content-Type must be application/json")
		return speechRequest{}, 0, false
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, ttsMaxRequestBytes))
	req := speechRequest{Voice: cfg.Voice, Speed: cfg.Speed, ResponseFormat: "mp3"}
	if err != nil || !utf8.Valid(body) || json.Unmarshal(body, &req) != nil {
		writeAIGatewayError(w, http.StatusBadRequest, "invalid_request", "Expected a JSON request body of at most 16 KiB")
		return speechRequest{}, 0, false
	}
	req.Input = strings.TrimSpace(req.Input)
	chars := int64(utf8.RuneCountInString(req.Input))
	var message string
	switch {
	case chars == 0 || chars > ttsMaxInputChars:
		message = "input must contain 1 to 150 Unicode code points"
	case req.Voice != cfg.Voice && !slices.Contains(cfg.Voices, req.Voice):
		message = "voice is not allowed"
	case !aigateway.ValidTTSSpeed(req.Speed):
		message = "speed must be between -2 and 6"
	case req.ResponseFormat != "mp3":
		message = "response_format must be mp3"
	}
	if message != "" {
		writeAIGatewayError(w, http.StatusBadRequest, "invalid_request", message)
		return speechRequest{}, 0, false
	}
	return req, chars, true
}

func (h *Handler) AIGatewaySpeech(w http.ResponseWriter, r *http.Request) {
	userID, ok := h.requireAIGatewayUser(w, r)
	if !ok {
		return
	}
	svc, ok := h.requireAIGatewayEnabled(w)
	if !ok {
		return
	}
	cfg := svc.Config.TTS
	if !cfg.Configured() {
		writeAIGatewayError(w, http.StatusServiceUnavailable, "tts_not_configured", "Speech synthesis is not configured")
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
	req, chars, ok := parseSpeechRequest(w, r, cfg)
	if !ok {
		return
	}
	// A cached clip costs nothing upstream, so it skips the quota and is
	// recorded with zero billed characters.
	if audio, hit := svc.CachedSpeech(req.Input, req.Voice, req.Speed); hit {
		h.recordSpeechUsage(userID, req.Voice, 0, http.StatusOK, 0)
		writeSpeechAudio(w, req.Voice, 0, "hit", audio)
		return
	}
	user, release := acquireTTSUser(userID)
	if user == nil {
		writeAIGatewayError(w, http.StatusTooManyRequests, "too_many_requests", "Too many active speech synthesis requests")
		return
	}
	defer release()

	// Keep pending characters reserved until the ledger write finishes, so
	// concurrent requests cannot both spend the same remaining quota.
	user.mu.Lock()
	used, err := h.loadTTSUsage(r.Context(), userID, aigateway.DayStart(svc.CurrentTime()))
	withinQuota := err == nil && chars+user.pending <= cfg.DailyChars-used
	if withinQuota {
		user.pending += chars
	}
	user.mu.Unlock()
	if err != nil {
		writeAIGatewayError(w, http.StatusInternalServerError, "internal", "Could not load speech synthesis usage")
		return
	}
	if !withinQuota {
		writeAIGatewayError(w, http.StatusTooManyRequests, "quota_exceeded", "Daily speech synthesis quota exhausted")
		return
	}

	started := time.Now()
	audio, upstreamErr := svc.SynthesizeSpeech(r.Context(), req.Input, req.Voice, req.Speed)
	status, charged := http.StatusOK, chars
	if upstreamErr != nil {
		status, charged = http.StatusBadGateway, 0
	}
	latency := time.Since(started).Milliseconds()
	user.mu.Lock()
	h.recordSpeechUsage(userID, req.Voice, charged, status, latency)
	user.pending -= chars
	user.mu.Unlock()
	if upstreamErr != nil {
		writeAIGatewayError(w, status, "upstream_error", upstreamErr.Error())
		return
	}
	writeSpeechAudio(w, req.Voice, chars, "miss", audio)
}

func (h *Handler) recordSpeechUsage(userID pgtype.UUID, voice string, chars int64, status int, latencyMs int64) {
	ctx, cancel := context.WithTimeout(context.Background(), aiGatewayUsageWriteTimeout)
	defer cancel()
	if _, err := h.Queries.InsertAIGatewayUsageLog(ctx, db.InsertAIGatewayUsageLogParams{
		UserID: userID, ServiceType: "tts", Model: aigateway.TTSProviderTencent + ":" + voice,
		TextChars: chars, StatusCode: int32(status), LatencyMs: int32(latencyMs),
	}); err != nil {
		slog.Warn("ai_gateway: failed to record speech synthesis usage", "user_id", userID, "error", err)
	}
}

func writeSpeechAudio(w http.ResponseWriter, voice string, chars int64, cache string, audio []byte) {
	w.Header().Set("Content-Type", "audio/mpeg")
	w.Header().Set("X-TTS-Voice", voice)
	w.Header().Set("X-TTS-Chars", strconv.FormatInt(chars, 10))
	w.Header().Set("X-TTS-Cache", cache)
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(audio)
}
