package handler

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/service/aigateway"
	"github.com/multica-ai/multica/server/internal/service/aimeter"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

const (
	aiGatewayMaxLLMBodyBytes       = 32 << 20 // 32 MiB (accommodates multimodal image payloads)
	aiGatewayMaxEmbeddingBodyBytes = 16 << 20 // 16 MiB
	aiGatewayMaxSearchBodyBytes    = 64 << 10 // 64 KiB
	aiGatewayMaxAdminBodyBytes     = 64 << 10 // 64 KiB
	aiGatewayMaxNoteRunes          = 500
	aiGatewayDefaultAdminDays      = 7
	aiGatewayMaxAdminDays          = 365
	aiGatewayUsageWriteTimeout     = 5 * time.Second
)

type aiGatewayErrorBody struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

type aiGatewayErrorEnvelope struct {
	Error aiGatewayErrorBody `json:"error"`
}

func writeAIGatewayError(w http.ResponseWriter, status int, code, message string) {
	writeJSON(w, status, aiGatewayErrorEnvelope{
		Error: aiGatewayErrorBody{
			Code:    code,
			Message: message,
		},
	})
}

func (h *Handler) aiGatewayService() *aigateway.Service {
	if h.AIGateway != nil {
		return h.AIGateway
	}
	return aigateway.NewService(aigateway.Config{})
}

// isAIGatewayMachineActor rejects task-scoped machine credentials (mat_ /
// X-Agent-ID / X-Actor-Source: task_token) while allowing human browser
// sessions and device-level PATs (mul_).
func isAIGatewayMachineActor(r *http.Request) bool {
	if isMachineCredentialActor(r) || strings.TrimSpace(r.Header.Get("X-Agent-ID")) != "" {
		return true
	}
	if token, ok := strings.CutPrefix(strings.TrimSpace(r.Header.Get("Authorization")), "Bearer "); ok {
		if strings.HasPrefix(strings.TrimSpace(token), "mat_") {
			return true
		}
	}
	return false
}

func (h *Handler) requireAIGatewayUser(w http.ResponseWriter, r *http.Request) (pgtype.UUID, bool) {
	if isAIGatewayMachineActor(r) {
		writeAIGatewayError(w, http.StatusForbidden, "machine_token_not_allowed", humanActorOnlyMessage)
		return pgtype.UUID{}, false
	}
	userIDStr := requestUserID(r)
	if userIDStr == "" {
		writeAIGatewayError(w, http.StatusUnauthorized, "unauthorized", "user not authenticated")
		return pgtype.UUID{}, false
	}
	uid, err := pgUUIDFromString(userIDStr)
	if err != nil {
		writeAIGatewayError(w, http.StatusUnauthorized, "unauthorized", "invalid user identity")
		return pgtype.UUID{}, false
	}
	return uid, true
}

func pgUUIDFromString(raw string) (pgtype.UUID, error) {
	var u pgtype.UUID
	if err := u.Scan(strings.TrimSpace(raw)); err != nil || !u.Valid {
		return pgtype.UUID{}, errors.New("invalid uuid")
	}
	return u, nil
}

func (h *Handler) requireAIGatewayEnabled(w http.ResponseWriter) (*aigateway.Service, bool) {
	svc := h.aiGatewayService()
	if !svc.Config.Enabled {
		writeAIGatewayError(w, http.StatusServiceUnavailable, "ai_gateway_disabled", "AI gateway is not enabled on this server")
		return nil, false
	}
	return svc, true
}

type effectiveAIGatewayPolicy struct {
	UserEnabled      bool
	DailyTokenLimit  int64
	DailySearchLimit int
	AllowedModels    []aigateway.ModelDescriptor
	HasExplicitRow   bool
}

func (h *Handler) resolveEffectiveAIGatewayPolicy(ctx context.Context, svc *aigateway.Service, userID pgtype.UUID) (effectiveAIGatewayPolicy, error) {
	eff := effectiveAIGatewayPolicy{
		UserEnabled:      true,
		DailyTokenLimit:  svc.Config.DefaultDailyTokens,
		DailySearchLimit: svc.Config.DefaultDailySearches,
		AllowedModels:    aigateway.EffectiveModels(svc.Config.LLMModels, nil),
	}

	row, err := h.Queries.GetAIGatewayUserPolicy(ctx, userID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return eff, nil
		}
		return effectiveAIGatewayPolicy{}, err
	}

	eff.HasExplicitRow = true
	eff.UserEnabled = row.Enabled
	if row.DailyTokenLimit.Valid {
		eff.DailyTokenLimit = row.DailyTokenLimit.Int64
	}
	if row.DailySearchLimit.Valid {
		eff.DailySearchLimit = int(row.DailySearchLimit.Int32)
	}
	eff.AllowedModels = aigateway.EffectiveModels(svc.Config.LLMModels, row.AllowedModels)
	return eff, nil
}

func (h *Handler) loadUserTodayUsage(ctx context.Context, svc *aigateway.Service, userID pgtype.UUID) (db.SumAIGatewayUserUsageSinceRow, error) {
	since := pgtype.Timestamptz{
		Time:  aigateway.DayStart(svc.CurrentTime()),
		Valid: true,
	}
	return h.Queries.SumAIGatewayUserUsageSince(ctx, db.SumAIGatewayUserUsageSinceParams{
		UserID:    userID,
		CreatedAt: since,
	})
}

// --- GET /api/desktop/managed-config ---

type desktopManagedEndpoints struct {
	LLMBasePath       string `json:"llmBasePath"`
	EmbeddingBasePath string `json:"embeddingBasePath"`
	SearchPath        string `json:"searchPath"`
	UsagePath         string `json:"usagePath"`
	ImageBasePath     string `json:"imageBasePath,omitempty"`
}

type desktopManagedLLMConfig struct {
	Enabled      bool                     `json:"enabled"`
	DefaultModel string                   `json:"defaultModel"`
	Models       []aigateway.ManagedModel `json:"models"`
}

type desktopManagedEmbeddingConfig struct {
	Enabled    bool   `json:"enabled"`
	Model      string `json:"model"`
	Dimensions int    `json:"dimensions"`
}

type desktopManagedWebSearchConfig struct {
	Enabled            bool   `json:"enabled"`
	Provider           string `json:"provider"`
	Upstream           string `json:"upstream,omitempty"`
	FallbackConfigured bool   `json:"fallbackConfigured,omitempty"`
}

type desktopManagedImageGenConfig struct {
	Enabled            bool                             `json:"enabled"`
	DefaultModel       string                           `json:"defaultModel"`
	Models             []aigateway.ImageModelDescriptor `json:"models"`
	Defaults           aigateway.ImageDefaults          `json:"defaults"`
	FallbackConfigured bool                             `json:"fallbackConfigured"`
	FallbackModel      string                           `json:"fallbackModel,omitempty"`
	DailyLimit         int                              `json:"dailyLimit"`
	UsedToday          int64                            `json:"usedToday"`
}

type desktopManagedASRConfig struct {
	Enabled           bool  `json:"enabled"`
	MaxSessionSeconds int   `json:"maxSessionSeconds"`
	DailySeconds      int   `json:"dailySeconds"`
	UsedSecondsToday  int64 `json:"usedSecondsToday"`
}

type desktopManagedTTSConfig struct {
	Enabled        bool   `json:"enabled"`
	Voice          string `json:"voice"`
	DailyChars     int64  `json:"dailyChars"`
	UsedCharsToday int64  `json:"usedCharsToday"`
}

type desktopManagedQuotaSummary struct {
	DailyTokenLimit   int64 `json:"dailyTokenLimit"`
	UsedTokensToday   int64 `json:"usedTokensToday"`
	DailySearchLimit  int   `json:"dailySearchLimit"`
	UsedSearchesToday int64 `json:"usedSearchesToday"`
	DailyImageLimit   int   `json:"dailyImageLimit"`
	UsedImagesToday   int64 `json:"usedImagesToday"`
}

type desktopManagedConfigResponse struct {
	UsageMetering  *desktopUsageMetering         `json:"usageMetering,omitempty"`
	SchemaVersion  int                           `json:"schemaVersion"`
	Enabled        bool                          `json:"enabled"`
	UserEnabled    bool                          `json:"userEnabled"`
	PolicyRevision string                        `json:"policyRevision"`
	Endpoints      desktopManagedEndpoints       `json:"endpoints"`
	LLM            desktopManagedLLMConfig       `json:"llm"`
	Embedding      desktopManagedEmbeddingConfig `json:"embedding"`
	WebSearch      desktopManagedWebSearchConfig `json:"webSearch"`
	ImageGen       desktopManagedImageGenConfig  `json:"imageGen"`
	ASR            desktopManagedASRConfig       `json:"asr"`
	TTS            desktopManagedTTSConfig       `json:"tts"`
	Quota          desktopManagedQuotaSummary    `json:"quota"`
}

// forRevision drops today's usage: the revision describes policy, and usage
// changes on every request.
func (c desktopManagedASRConfig) forRevision() desktopManagedASRConfig {
	c.UsedSecondsToday = 0
	return c
}

func (c desktopManagedTTSConfig) forRevision() desktopManagedTTSConfig {
	c.UsedCharsToday = 0
	return c
}

func (c desktopManagedImageGenConfig) forRevision() desktopManagedImageGenConfig {
	c.UsedToday = 0
	return c
}

type desktopManagedPolicyRevisionInput struct {
	UsageMetering    *desktopUsageMetering         `json:"usageMetering,omitempty"`
	SchemaVersion    int                           `json:"schemaVersion"`
	Enabled          bool                          `json:"enabled"`
	UserEnabled      bool                          `json:"userEnabled"`
	Endpoints        desktopManagedEndpoints       `json:"endpoints"`
	LLM              desktopManagedLLMConfig       `json:"llm"`
	Embedding        desktopManagedEmbeddingConfig `json:"embedding"`
	WebSearch        desktopManagedWebSearchConfig `json:"webSearch"`
	ImageGen         desktopManagedImageGenConfig  `json:"imageGen"`
	ASR              desktopManagedASRConfig       `json:"asr"`
	TTS              desktopManagedTTSConfig       `json:"tts"`
	DailyTokenLimit  int64                         `json:"dailyTokenLimit"`
	DailySearchLimit int                           `json:"dailySearchLimit"`
}

// GetDesktopManagedConfig returns the effective managed AI capabilities and
// daily quota summary for the signed-in user. Returns HTTP 200 with
// enabled=false when the server has AI_GATEWAY_ENABLED=false so desktop
// clients degrade gracefully.
func (h *Handler) GetDesktopManagedConfig(w http.ResponseWriter, r *http.Request) {
	setDesktopSessionNoStoreHeaders(w)
	userID, ok := h.requireAIGatewayUser(w, r)
	if !ok {
		return
	}

	endpoints := desktopManagedEndpoints{
		LLMBasePath:       "/api/ai/v1",
		EmbeddingBasePath: "/api/ai/v1",
		SearchPath:        "/api/ai/search",
		UsagePath:         "/api/ai/usage/me",
		ImageBasePath:     "/api/ai/v1",
	}

	svc := h.aiGatewayService()
	asr := desktopManagedASRConfig{
		MaxSessionSeconds: svc.Config.ASR.MaxSessionSeconds,
		DailySeconds:      svc.Config.ASR.DailySeconds,
	}
	tts := desktopManagedTTSConfig{
		Voice:      svc.Config.TTS.Voice,
		DailyChars: svc.Config.TTS.DailyChars,
	}
	webSearch := desktopManagedWebSearchConfig{
		Provider: "managed", Upstream: svc.Config.SearchProvider, FallbackConfigured: svc.Config.HasSearchFallback(),
	}
	image := desktopManagedImageGenConfig{
		Models: []aigateway.ImageModelDescriptor{}, Defaults: svc.Config.Image.Defaults, DailyLimit: svc.Config.Image.DailyLimit,
		FallbackConfigured: svc.Config.HasImageFallback(), FallbackModel: svc.Config.Image.FallbackModel,
	}
	if !svc.Config.Enabled {
		resp := desktopManagedConfigResponse{
			SchemaVersion: 1,
			Enabled:       false,
			UserEnabled:   false,
			Endpoints:     endpoints,
			LLM: desktopManagedLLMConfig{
				Enabled:      false,
				DefaultModel: "",
				Models:       []aigateway.ManagedModel{},
			},
			Embedding: desktopManagedEmbeddingConfig{
				Enabled:    false,
				Model:      "",
				Dimensions: 0,
			},
			WebSearch: webSearch,
			ImageGen:  image,
			ASR:       asr,
			TTS:       tts,
			Quota:     desktopManagedQuotaSummary{DailyImageLimit: image.DailyLimit},
		}
		resp.PolicyRevision = aigateway.ComputePolicyRevision(desktopManagedPolicyRevisionInput{
			SchemaVersion: resp.SchemaVersion,
			Enabled:       resp.Enabled,
			UserEnabled:   resp.UserEnabled,
			Endpoints:     resp.Endpoints,
			LLM:           resp.LLM,
			Embedding:     resp.Embedding,
			WebSearch:     resp.WebSearch,
			ImageGen:      resp.ImageGen.forRevision(),
			ASR:           resp.ASR.forRevision(),
			TTS:           resp.TTS.forRevision(),
		})
		writeJSON(w, http.StatusOK, resp)
		return
	}

	eff, err := h.resolveEffectiveAIGatewayPolicy(r.Context(), svc, userID)
	if err != nil {
		slog.Error("ai_gateway: load user policy failed", "error", err)
		writeAIGatewayError(w, http.StatusInternalServerError, "policy_lookup_failed", "failed to load AI gateway policy")
		return
	}
	today, err := h.loadUserTodayUsage(r.Context(), svc, userID)
	if err != nil {
		slog.Error("ai_gateway: load today usage failed", "error", err)
		writeAIGatewayError(w, http.StatusInternalServerError, "usage_lookup_failed", "failed to load AI gateway usage")
		return
	}

	llmEnabled := svc.Config.LLMEnabled() && eff.UserEnabled && len(eff.AllowedModels) > 0
	managedModels := []aigateway.ManagedModel{}
	defaultModel := ""
	if llmEnabled {
		managedModels = aigateway.ToManagedModels(eff.AllowedModels)
		defaultModel = aigateway.DefaultModelID(eff.AllowedModels)
	}

	embeddingEnabled := svc.Config.EmbeddingEnabled() && eff.UserEnabled
	embeddingModel := ""
	embeddingDimensions := 0
	if embeddingEnabled {
		embeddingModel = svc.Config.EmbeddingModel
		embeddingDimensions = svc.Config.EmbeddingDimensions
	}

	webSearch.Enabled = svc.Config.WebSearchEnabled() && eff.UserEnabled
	image.Enabled = svc.Config.ImageEnabled() && eff.UserEnabled
	if image.Enabled {
		image.DefaultModel = svc.Config.DefaultImageModelID()
		image.Models = svc.Config.Image.Models
	}
	if svc.Config.ImageEnabled() {
		image.UsedToday, err = h.loadImageUsage(r.Context(), userID, aigateway.DayStart(svc.CurrentTime()))
		if err != nil {
			writeAIGatewayError(w, http.StatusInternalServerError, "usage_lookup_failed", "failed to load image usage")
			return
		}
	}
	if svc.Config.ASREnabled() {
		asr.Enabled = eff.UserEnabled
		usedMS, err := h.loadASRUsage(r.Context(), userID, aigateway.DayStart(svc.CurrentTime()))
		if err != nil {
			writeAIGatewayError(w, http.StatusInternalServerError, "usage_lookup_failed", "failed to load speech recognition usage")
			return
		}
		asr.UsedSecondsToday = usedMS / 1000
	}
	if svc.Config.TTS.Configured() {
		tts.Enabled = eff.UserEnabled
		tts.UsedCharsToday, err = h.loadTTSUsage(r.Context(), userID, aigateway.DayStart(svc.CurrentTime()))
		if err != nil {
			writeAIGatewayError(w, http.StatusInternalServerError, "usage_lookup_failed", "failed to load speech synthesis usage")
			return
		}
	}

	resp := desktopManagedConfigResponse{
		SchemaVersion: 1,
		Enabled:       true,
		UsageMetering: usageMeteringCapability(svc.Config.Metering, eff.UserEnabled),
		UserEnabled:   eff.UserEnabled,
		Endpoints:     endpoints,
		LLM: desktopManagedLLMConfig{
			Enabled:      llmEnabled,
			DefaultModel: defaultModel,
			Models:       managedModels,
		},
		Embedding: desktopManagedEmbeddingConfig{
			Enabled:    embeddingEnabled,
			Model:      embeddingModel,
			Dimensions: embeddingDimensions,
		},
		WebSearch: webSearch,
		ImageGen:  image,
		ASR:       asr,
		TTS:       tts,
		Quota: desktopManagedQuotaSummary{
			DailyTokenLimit:   eff.DailyTokenLimit,
			UsedTokensToday:   today.TotalTokens,
			DailySearchLimit:  eff.DailySearchLimit,
			UsedSearchesToday: today.SearchCount,
			DailyImageLimit:   image.DailyLimit,
			UsedImagesToday:   image.UsedToday,
		},
	}
	resp.PolicyRevision = aigateway.ComputePolicyRevision(desktopManagedPolicyRevisionInput{
		SchemaVersion:    resp.SchemaVersion,
		Enabled:          resp.Enabled,
		UserEnabled:      resp.UserEnabled,
		Endpoints:        resp.Endpoints,
		LLM:              resp.LLM,
		Embedding:        resp.Embedding,
		WebSearch:        resp.WebSearch,
		ImageGen:         resp.ImageGen.forRevision(),
		ASR:              resp.ASR.forRevision(),
		TTS:              resp.TTS.forRevision(),
		UsageMetering:    resp.UsageMetering,
		DailyTokenLimit:  eff.DailyTokenLimit,
		DailySearchLimit: eff.DailySearchLimit,
	})
	writeJSON(w, http.StatusOK, resp)
}

// --- GET /api/ai/v1/models ---

type openAIModelListItem struct {
	ID            string   `json:"id"`
	Object        string   `json:"object"`
	OwnedBy       string   `json:"owned_by"`
	Name          string   `json:"name,omitempty"`
	API           string   `json:"api,omitempty"`
	ContextWindow int      `json:"context_window,omitempty"`
	ContextTokens int      `json:"context_tokens,omitempty"`
	Reasoning     bool     `json:"reasoning,omitempty"`
	Input         []string `json:"input,omitempty"`
}

type openAIModelListResponse struct {
	Object string                `json:"object"`
	Data   []openAIModelListItem `json:"data"`
}

// AIGatewayListModels returns the OpenAI-style list of managed models permitted
// for the authenticated user.
func (h *Handler) AIGatewayListModels(w http.ResponseWriter, r *http.Request) {
	userID, ok := h.requireAIGatewayUser(w, r)
	if !ok {
		return
	}
	svc, ok := h.requireAIGatewayEnabled(w)
	if !ok {
		return
	}

	eff, err := h.resolveEffectiveAIGatewayPolicy(r.Context(), svc, userID)
	if err != nil {
		slog.Error("ai_gateway: load user policy failed", "error", err)
		writeAIGatewayError(w, http.StatusInternalServerError, "policy_lookup_failed", "failed to load AI gateway policy")
		return
	}
	if !eff.UserEnabled {
		writeAIGatewayError(w, http.StatusForbidden, "user_disabled", "AI gateway access is disabled for this account")
		return
	}

	items := make([]openAIModelListItem, 0, len(eff.AllowedModels))
	for _, m := range eff.AllowedModels {
		items = append(items, openAIModelListItem{
			ID:            m.ID,
			Object:        "model",
			OwnedBy:       "managed",
			Name:          m.Name,
			API:           m.API,
			ContextWindow: m.ContextWindow,
			ContextTokens: m.ContextTokens,
			Reasoning:     m.Reasoning,
			Input:         m.Input,
		})
	}
	writeJSON(w, http.StatusOK, openAIModelListResponse{
		Object: "list",
		Data:   items,
	})
}

// --- LLM & Embedding Proxies ---

func (h *Handler) AIGatewayChatCompletions(w http.ResponseWriter, r *http.Request) {
	h.proxyAIGatewayLLM(w, r, "/chat/completions", false)
}

func (h *Handler) AIGatewayResponses(w http.ResponseWriter, r *http.Request) {
	h.proxyAIGatewayLLM(w, r, "/responses", false)
}

func (h *Handler) AIGatewayMessages(w http.ResponseWriter, r *http.Request) {
	h.proxyAIGatewayLLM(w, r, "/messages", true)
}

func (h *Handler) proxyAIGatewayLLM(w http.ResponseWriter, r *http.Request, upstreamSuffix string, isAnthropic bool) {
	userID, ok := h.requireAIGatewayUser(w, r)
	if !ok {
		return
	}
	svc, ok := h.requireAIGatewayEnabled(w)
	if !ok {
		return
	}
	if !svc.Config.LLMEnabled() {
		writeAIGatewayError(w, http.StatusServiceUnavailable, "llm_not_configured", "managed LLM is not configured on this server")
		return
	}

	eff, err := h.resolveEffectiveAIGatewayPolicy(r.Context(), svc, userID)
	if err != nil {
		slog.Error("ai_gateway: load user policy failed", "error", err)
		writeAIGatewayError(w, http.StatusInternalServerError, "policy_lookup_failed", "failed to load AI gateway policy")
		return
	}
	if !eff.UserEnabled {
		writeAIGatewayError(w, http.StatusForbidden, "user_disabled", "AI gateway access is disabled for this account")
		return
	}

	rawBody, ok := readBoundedBody(w, r, aiGatewayMaxLLMBodyBytes)
	if !ok {
		return
	}
	var modelProbe struct {
		Model string `json:"model"`
	}
	if err := json.Unmarshal(rawBody, &modelProbe); err != nil {
		writeAIGatewayError(w, http.StatusBadRequest, "invalid_request", "invalid JSON request body")
		return
	}
	resolvedModel, allowed := aigateway.ResolveAllowedModel(modelProbe.Model, eff.AllowedModels)
	if !allowed {
		writeAIGatewayError(w, http.StatusForbidden, "model_not_allowed", "requested model is not in the allowed model list")
		return
	}

	forwardBody := rawBody
	if strings.TrimSpace(modelProbe.Model) != resolvedModel.ID {
		rewritten, err := aigateway.RewriteRequestModel(rawBody, resolvedModel.ID)
		if err != nil {
			writeAIGatewayError(w, http.StatusBadRequest, "invalid_request", "invalid JSON request body")
			return
		}
		forwardBody = rewritten
	}

	if upstreamSuffix == "/chat/completions" && resolvedModel.SupportsStreamUsage && svc.Config.Metering.Active() {
		forwardBody = aigateway.RequestStreamUsage(forwardBody)
	}
	upstreamURL := strings.TrimRight(svc.Config.LLMBaseURL, "/") + upstreamSuffix
	h.forwardAndTrackUpstream(w, r, svc, upstreamForwardSpec{
		UserID:      userID,
		ServiceType: "llm",
		Action:      strings.ReplaceAll(strings.TrimLeft(upstreamSuffix, "/"), "/", "_"), TokenLimit: eff.DailyTokenLimit, OriginalBody: rawBody,
		Model:       resolvedModel.ID,
		UpstreamURL: upstreamURL,
		APIKey:      svc.Config.LLMAPIKey,
		IsAnthropic: isAnthropic,
		Body:        forwardBody,
	})
}

func (h *Handler) AIGatewayEmbeddings(w http.ResponseWriter, r *http.Request) {
	userID, ok := h.requireAIGatewayUser(w, r)
	if !ok {
		return
	}
	svc, ok := h.requireAIGatewayEnabled(w)
	if !ok {
		return
	}
	if !svc.Config.EmbeddingEnabled() {
		writeAIGatewayError(w, http.StatusServiceUnavailable, "embedding_not_configured", "managed embedding is not configured on this server")
		return
	}

	eff, err := h.resolveEffectiveAIGatewayPolicy(r.Context(), svc, userID)
	if err != nil {
		slog.Error("ai_gateway: load user policy failed", "error", err)
		writeAIGatewayError(w, http.StatusInternalServerError, "policy_lookup_failed", "failed to load AI gateway policy")
		return
	}
	if !eff.UserEnabled {
		writeAIGatewayError(w, http.StatusForbidden, "user_disabled", "AI gateway access is disabled for this account")
		return
	}

	rawBody, ok := readBoundedBody(w, r, aiGatewayMaxEmbeddingBodyBytes)
	if !ok {
		return
	}
	var modelProbe struct {
		Model string `json:"model"`
	}
	if err := json.Unmarshal(rawBody, &modelProbe); err != nil {
		writeAIGatewayError(w, http.StatusBadRequest, "invalid_request", "invalid JSON request body")
		return
	}

	configuredModel := svc.Config.EmbeddingModel
	requested := aigateway.NormalizeModelID(modelProbe.Model)
	if requested != "" && requested != configuredModel {
		writeAIGatewayError(w, http.StatusForbidden, "model_not_allowed", "requested embedding model is not allowed by server policy")
		return
	}

	forwardBody := rawBody
	if strings.TrimSpace(modelProbe.Model) != configuredModel {
		rewritten, err := aigateway.RewriteRequestModel(rawBody, configuredModel)
		if err != nil {
			writeAIGatewayError(w, http.StatusBadRequest, "invalid_request", "invalid JSON request body")
			return
		}
		forwardBody = rewritten
	}

	upstreamURL := strings.TrimRight(svc.Config.EffectiveEmbeddingBaseURL(), "/") + "/embeddings"
	h.forwardAndTrackUpstream(w, r, svc, upstreamForwardSpec{
		UserID:      userID,
		ServiceType: "embedding",
		Action:      "embeddings", TokenLimit: eff.DailyTokenLimit, OriginalBody: rawBody,
		Model:       configuredModel,
		UpstreamURL: upstreamURL,
		APIKey:      svc.Config.EffectiveEmbeddingAPIKey(),
		IsAnthropic: false,
		Body:        forwardBody,
	})
}

type upstreamForwardSpec struct {
	Action       string
	TokenLimit   int64
	OriginalBody []byte
	UserID       pgtype.UUID
	ServiceType  string
	Model        string
	UpstreamURL  string
	APIKey       string
	IsAnthropic  bool
	Body         []byte
}

func (h *Handler) forwardAndTrackUpstream(w http.ResponseWriter, r *http.Request, svc *aigateway.Service, spec upstreamForwardSpec) {
	req, ok := h.prepareMeter(w, r, svc, spec.UserID, spec.ServiceType, spec.Action, spec.Model, spec.OriginalBody, nil)
	if !ok {
		return
	}
	today, err := h.loadUserTodayUsage(r.Context(), svc, spec.UserID)
	if err != nil {
		slog.Error("ai_gateway: load today usage failed", "error", err)
		writeAIGatewayError(w, http.StatusInternalServerError, "usage_lookup_failed", "failed to check daily quota")
		return
	}
	if spec.TokenLimit > 0 && today.TotalTokens >= spec.TokenLimit {
		if !h.meterMayProceed(w, r, req) {
			return
		}
		writeAIGatewayError(w, http.StatusTooManyRequests, "quota_exceeded", "daily token quota exceeded")
		return
	}

	op, ok := h.claimMeter(w, r, req)
	if !ok {
		return
	}
	outcome := aimeter.Outcome{Result: aimeter.Result{Status: "failed", Model: spec.Model, Code: http.StatusBadGateway, Values: aimeter.Values{Quality: "unavailable"}}, Delivery: "not_started"}
	defer func() { op.Finish(outcome) }()

	start := time.Now()
	rc := http.NewResponseController(w)
	_ = rc.SetWriteDeadline(time.Time{})

	ctx, cancel := context.WithTimeout(op.Context(r.Context()), aigateway.DefaultLLMTotalTimeout)
	defer cancel()

	upstreamReq, err := http.NewRequestWithContext(ctx, http.MethodPost, spec.UpstreamURL, bytes.NewReader(spec.Body))
	if err != nil {
		writeAIGatewayError(w, http.StatusBadGateway, "upstream_request_failed", "failed to construct upstream request")
		return
	}

	applyUpstreamForwardHeaders(r.Header, upstreamReq.Header, svc.Config, spec.APIKey, spec.IsAnthropic)

	client := svc.LLMHTTPClient
	if client == nil {
		client = aigateway.NewService(svc.Config).LLMHTTPClient
	}
	provider := "managed"
	if prefix, _, ok := strings.Cut(spec.Model, "/"); ok && prefix != "" {
		provider = prefix
	}
	attempt, err := aimeter.BeginAttempt(ctx, aimeter.Route{Number: 1, Model: spec.Model, Provider: provider, Protocol: spec.Action})
	if err != nil {
		outcome.Code = http.StatusServiceUnavailable
		meterUnavailable(w)
		return
	}
	resp, err := client.Do(upstreamReq)
	if err != nil {
		latency := clampLatencyMs(time.Since(start))
		status := http.StatusBadGateway
		code := "upstream_unreachable"
		msg := "upstream AI service request failed"
		if errors.Is(err, context.DeadlineExceeded) {
			status = http.StatusGatewayTimeout
			code = "upstream_timeout"
			msg = "upstream AI service timed out"
		}
		outcome.LegacyID = h.recordAIGatewayUsage(spec.UserID, spec.ServiceType, spec.Model, aigateway.Usage{}, 0, status, latency)
		outcome.Code = status
		outcome.Values.Quality = "missing"
		if ctx.Err() != nil {
			outcome.Status = "interrupted"
		}
		attempt.Finish(aimeter.Result{Status: outcome.Status, Values: outcome.Values})
		writeAIGatewayError(w, status, code, msg)
		return
	}
	defer resp.Body.Close()

	copyResponseHeaders(resp.Header, w.Header())
	isSSE := aigateway.IsEventStreamContentType(resp.Header.Get("Content-Type"))
	if isSSE {
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("X-Accel-Buffering", "no")
	}
	w.WriteHeader(resp.StatusCode)
	flush := func() bool { err := rc.Flush(); return err == nil || errors.Is(err, http.ErrNotSupported) }
	writeFailed := !flush()
	readFailed := false

	var tracker aigateway.UsageTracker
	if isSSE {
		tracker = aigateway.NewSSEUsageTracker()
	} else {
		tracker = aigateway.NewJSONUsageTracker()
	}

	buf := make([]byte, 32*1024)
	for !writeFailed {
		n, readErr := resp.Body.Read(buf)
		if n > 0 {
			chunk := buf[:n]
			_, _ = tracker.Write(chunk)
			if written, writeErr := w.Write(chunk); writeErr != nil || written != n || !flush() {
				writeFailed = true
				break
			}
		}
		if readErr != nil {
			readFailed = !errors.Is(readErr, io.EOF)
			if readFailed && !errors.Is(readErr, context.Canceled) {
				slog.Warn("ai_gateway: upstream stream read ended early", "service_type", spec.ServiceType, "model", spec.Model, "error", readErr)
			}
			break
		}
	}

	usage := tracker.Finish()
	latency := clampLatencyMs(time.Since(start))
	outcome.LegacyID = h.recordAIGatewayUsage(spec.UserID, spec.ServiceType, spec.Model, usage, 0, resp.StatusCode, latency)
	if op == nil {
		return
	}
	report := tracker.Report()
	status := report.Outcome
	values := aigateway.MeterValues(report)
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		status = "failed"
		if values.Quality == "missing" && resp.StatusCode >= 400 && resp.StatusCode < 500 {
			values.Quality = "unavailable"
		}
	} else if readFailed || (writeFailed && status != "completed") {
		status = "interrupted"
	}
	if report.Model != "" {
		outcome.Model = report.Model
	}
	attempt.Finish(aimeter.Result{Status: status, Model: report.Model, Code: resp.StatusCode, Values: values, ReceiptDigest: aimeter.ReceiptDigest(resp.Header.Get("X-Request-ID"))})
	outcome.Status = status
	outcome.Code = resp.StatusCode
	outcome.Delivery = "complete"
	outcome.Values = values
	if writeFailed || readFailed || status == "interrupted" {
		outcome.Status = "interrupted"
		outcome.Delivery = "interrupted"
	}
	if outcome.Status == "completed" {
		outcome.SelectedRoute = 1
	}
	// Keep provisional and discarded provider counts on the attempt only.
	if outcome.Status != "completed" {
		outcome.Values = aimeter.Values{Quality: "unavailable"}
	}

}

// --- POST /api/ai/search ---

func (h *Handler) AIGatewaySearch(w http.ResponseWriter, r *http.Request) {
	userID, ok := h.requireAIGatewayUser(w, r)
	if !ok {
		return
	}
	svc, ok := h.requireAIGatewayEnabled(w)
	if !ok {
		return
	}
	if !svc.Config.WebSearchEnabled() {
		writeAIGatewayError(w, http.StatusServiceUnavailable, "search_not_configured", "managed web search is not configured on this server")
		return
	}

	eff, err := h.resolveEffectiveAIGatewayPolicy(r.Context(), svc, userID)
	if err != nil {
		slog.Error("ai_gateway: load user policy failed", "error", err)
		writeAIGatewayError(w, http.StatusInternalServerError, "policy_lookup_failed", "failed to load AI gateway policy")
		return
	}
	if !eff.UserEnabled {
		writeAIGatewayError(w, http.StatusForbidden, "user_disabled", "AI gateway access is disabled for this account")
		return
	}

	rawBody, ok := readBoundedBody(w, r, aiGatewayMaxSearchBodyBytes)
	if !ok {
		return
	}
	var req aigateway.SearchRequest
	if err := json.Unmarshal(rawBody, &req); err != nil {
		writeAIGatewayError(w, http.StatusBadRequest, "invalid_request", "invalid JSON request body")
		return
	}
	if _, _, err := aigateway.ValidateSearchRequest(req); err != nil {
		var searchErr *aigateway.SearchError
		if errors.As(err, &searchErr) {
			writeAIGatewayError(w, searchErr.StatusCode, searchErr.Code, searchErr.Message)
			return
		}
		writeAIGatewayError(w, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}

	meterReq, ok := h.prepareMeter(w, r, svc, userID, "search", "web_search", svc.Config.EffectiveSearchModel(), rawBody, nil)
	if !ok {
		return
	}
	today, err := h.loadUserTodayUsage(r.Context(), svc, userID)
	if err != nil {
		slog.Error("ai_gateway: load today usage failed", "error", err)
		writeAIGatewayError(w, http.StatusInternalServerError, "usage_lookup_failed", "failed to check daily search quota")
		return
	}
	if eff.DailySearchLimit > 0 && today.SearchCount >= int64(eff.DailySearchLimit) {
		if !h.meterMayProceed(w, r, meterReq) {
			return
		}
		writeAIGatewayError(w, http.StatusTooManyRequests, "quota_exceeded", "daily search quota exceeded")
		return
	}

	op, ok := h.claimMeter(w, r, meterReq)
	if !ok {
		return
	}
	start := time.Now()
	resp, err := svc.SearchClient.Search(op.Context(r.Context()), req)
	latency := clampLatencyMs(time.Since(start))
	if err != nil {
		status := http.StatusBadGateway
		code := "search_upstream_error"
		msg := "upstream search request failed"
		var searchErr *aigateway.SearchError
		if errors.As(err, &searchErr) {
			status = searchErr.StatusCode
			code = searchErr.Code
			msg = searchErr.Message
		}
		legacyID := h.recordAIGatewayUsage(userID, "search", svc.Config.SearchProvider, aigateway.Usage{}, 0, status, latency)
		state := "failed"
		if r.Context().Err() != nil {
			state = "interrupted"
		}
		op.Finish(aimeter.Outcome{LegacyID: legacyID, Delivery: "not_started", Result: aimeter.Result{Status: state, Code: status, Values: aimeter.Values{Quality: "reported", SearchCalls: aimeter.Count(0)}}})
		writeAIGatewayError(w, status, code, msg)
		return
	}

	legacyID := h.recordAIGatewayUsage(userID, "search", resp.UpstreamProvider, aigateway.Usage{}, 1, http.StatusOK, latency)
	result := aimeter.Outcome{LegacyID: legacyID, Delivery: "complete", SelectedRoute: 1, Result: aimeter.Result{Status: "completed", Code: http.StatusOK, Model: resp.UpstreamModel, Values: aimeter.Values{Quality: "reported", SearchCalls: aimeter.Count(1), ResultCount: aimeter.Count(resp.Count)}}}
	if resp.FallbackUsed {
		result.SelectedRoute = 2
	}
	dst := &meterResponseWriter{ResponseWriter: w}
	writeJSON(dst, http.StatusOK, resp)
	if dst.failed {
		result.Status, result.Delivery = "interrupted", "interrupted"
		result.Values = aimeter.Values{Quality: "reported", SearchCalls: aimeter.Count(0)}
		result.SelectedRoute = 0
	}
	op.Finish(result)
}

func (h *Handler) AIGatewaySearchHealth(w http.ResponseWriter, r *http.Request) {
	setDesktopSessionNoStoreHeaders(w)
	userID, ok := h.requireAIGatewayUser(w, r)
	if !ok {
		return
	}
	svc := h.aiGatewayService()
	resp := struct {
		Enabled            bool   `json:"enabled"`
		Provider           string `json:"provider"`
		Upstream           string `json:"upstream,omitempty"`
		FallbackConfigured bool   `json:"fallbackConfigured"`
		DailyLimit         int    `json:"dailyLimit"`
		UsedToday          int64  `json:"usedToday"`
	}{
		Provider: "managed", Upstream: svc.Config.SearchProvider, FallbackConfigured: svc.Config.HasSearchFallback(),
		DailyLimit: svc.Config.DefaultDailySearches,
	}
	if svc.Config.Enabled {
		eff, err := h.resolveEffectiveAIGatewayPolicy(r.Context(), svc, userID)
		if err != nil {
			writeAIGatewayError(w, http.StatusInternalServerError, "policy_lookup_failed", "failed to load AI gateway policy")
			return
		}
		usage, err := h.loadUserTodayUsage(r.Context(), svc, userID)
		if err != nil {
			writeAIGatewayError(w, http.StatusInternalServerError, "usage_lookup_failed", "failed to load search usage")
			return
		}
		resp.Enabled = svc.Config.WebSearchEnabled() && eff.UserEnabled
		resp.DailyLimit = eff.DailySearchLimit
		resp.UsedToday = usage.SearchCount
	}
	writeJSON(w, http.StatusOK, resp)
}

// --- GET /api/ai/usage/me ---

type aiGatewayUsageWindow struct {
	PromptTokens     int64 `json:"promptTokens"`
	CompletionTokens int64 `json:"completionTokens"`
	TotalTokens      int64 `json:"totalTokens"`
	SearchCount      int64 `json:"searchCount"`
	RequestCount     int64 `json:"requestCount"`
}

type aiGatewayUsageByModelItem struct {
	ServiceType      string `json:"serviceType"`
	Model            string `json:"model"`
	PromptTokens     int64  `json:"promptTokens"`
	CompletionTokens int64  `json:"completionTokens"`
	TotalTokens      int64  `json:"totalTokens"`
	SearchCount      int64  `json:"searchCount"`
	RequestCount     int64  `json:"requestCount"`
}

type aiGatewayUsageLast30Days struct {
	aiGatewayUsageWindow
	ByModel []aiGatewayUsageByModelItem `json:"byModel"`
}

type aiGatewayMyUsageResponse struct {
	UserEnabled bool                       `json:"userEnabled"`
	Quota       desktopManagedQuotaSummary `json:"quota"`
	Today       aiGatewayUsageWindow       `json:"today"`
	Last30Days  aiGatewayUsageLast30Days   `json:"last30Days"`
}

func (h *Handler) GetMyAIGatewayUsage(w http.ResponseWriter, r *http.Request) {
	userID, ok := h.requireAIGatewayUser(w, r)
	if !ok {
		return
	}
	svc, ok := h.requireAIGatewayEnabled(w)
	if !ok {
		return
	}

	eff, err := h.resolveEffectiveAIGatewayPolicy(r.Context(), svc, userID)
	if err != nil {
		slog.Error("ai_gateway: load user policy failed", "error", err)
		writeAIGatewayError(w, http.StatusInternalServerError, "policy_lookup_failed", "failed to load AI gateway policy")
		return
	}

	now := svc.CurrentTime()
	todaySince := pgtype.Timestamptz{Time: aigateway.DayStart(now), Valid: true}
	thirtyDaySince := pgtype.Timestamptz{Time: aigateway.DayStart(now).AddDate(0, 0, -29), Valid: true}

	today, err := h.Queries.SumAIGatewayUserUsageSince(r.Context(), db.SumAIGatewayUserUsageSinceParams{
		UserID:    userID,
		CreatedAt: todaySince,
	})
	if err != nil {
		slog.Error("ai_gateway: load today usage failed", "error", err)
		writeAIGatewayError(w, http.StatusInternalServerError, "usage_lookup_failed", "failed to load today usage")
		return
	}

	last30, err := h.Queries.SumAIGatewayUserUsageSince(r.Context(), db.SumAIGatewayUserUsageSinceParams{
		UserID:    userID,
		CreatedAt: thirtyDaySince,
	})
	if err != nil {
		slog.Error("ai_gateway: load 30d usage failed", "error", err)
		writeAIGatewayError(w, http.StatusInternalServerError, "usage_lookup_failed", "failed to load 30-day usage")
		return
	}

	byModelRows, err := h.Queries.AggregateAIGatewayUserUsageByModelSince(r.Context(), db.AggregateAIGatewayUserUsageByModelSinceParams{
		UserID:    userID,
		CreatedAt: thirtyDaySince,
	})
	if err != nil {
		slog.Error("ai_gateway: load 30d usage breakdown failed", "error", err)
		writeAIGatewayError(w, http.StatusInternalServerError, "usage_lookup_failed", "failed to load usage breakdown")
		return
	}

	byModel := make([]aiGatewayUsageByModelItem, 0, len(byModelRows))
	for _, row := range byModelRows {
		byModel = append(byModel, aiGatewayUsageByModelItem{
			ServiceType:      row.ServiceType,
			Model:            row.Model,
			PromptTokens:     row.PromptTokens,
			CompletionTokens: row.CompletionTokens,
			TotalTokens:      row.TotalTokens,
			SearchCount:      row.SearchCount,
			RequestCount:     row.RequestCount,
		})
	}
	usedImages, err := h.loadImageUsage(r.Context(), userID, todaySince.Time)
	if err != nil {
		writeAIGatewayError(w, http.StatusInternalServerError, "usage_lookup_failed", "failed to load image usage")
		return
	}

	writeJSON(w, http.StatusOK, aiGatewayMyUsageResponse{
		UserEnabled: eff.UserEnabled,
		Quota: desktopManagedQuotaSummary{
			DailyTokenLimit:   eff.DailyTokenLimit,
			UsedTokensToday:   today.TotalTokens,
			DailySearchLimit:  eff.DailySearchLimit,
			UsedSearchesToday: today.SearchCount,
			DailyImageLimit:   svc.Config.Image.DailyLimit,
			UsedImagesToday:   usedImages,
		},
		Today: aiGatewayUsageWindow{
			PromptTokens:     today.PromptTokens,
			CompletionTokens: today.CompletionTokens,
			TotalTokens:      today.TotalTokens,
			SearchCount:      today.SearchCount,
			RequestCount:     today.RequestCount,
		},
		Last30Days: aiGatewayUsageLast30Days{
			aiGatewayUsageWindow: aiGatewayUsageWindow{
				PromptTokens:     last30.PromptTokens,
				CompletionTokens: last30.CompletionTokens,
				TotalTokens:      last30.TotalTokens,
				SearchCount:      last30.SearchCount,
				RequestCount:     last30.RequestCount,
			},
			ByModel: byModel,
		},
	})
}

// --- Admin Endpoints ---

func (h *Handler) requireAIGatewayAdmin(w http.ResponseWriter, r *http.Request) (pgtype.UUID, *aigateway.Service, bool) {
	userID, ok := h.requireAIGatewayUser(w, r)
	if !ok {
		return pgtype.UUID{}, nil, false
	}
	svc := h.aiGatewayService()
	if len(svc.Config.AdminEmails) == 0 {
		writeAIGatewayError(w, http.StatusForbidden, "admin_required", "AI gateway admin access is not configured")
		return pgtype.UUID{}, nil, false
	}
	user, err := h.Queries.GetUser(r.Context(), userID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writeAIGatewayError(w, http.StatusForbidden, "admin_required", "AI gateway admin privileges required")
			return pgtype.UUID{}, nil, false
		}
		slog.Error("ai_gateway: load admin user failed", "error", err)
		writeAIGatewayError(w, http.StatusInternalServerError, "admin_check_failed", "failed to verify admin privileges")
		return pgtype.UUID{}, nil, false
	}
	if !svc.Config.IsAdminEmail(user.Email) {
		writeAIGatewayError(w, http.StatusForbidden, "admin_required", "AI gateway admin privileges required")
		return pgtype.UUID{}, nil, false
	}
	return userID, svc, true
}

type adminAIGatewayPolicyResponse struct {
	UserID           string   `json:"user_id"`
	UserEmail        string   `json:"user_email,omitempty"`
	UserName         string   `json:"user_name,omitempty"`
	Enabled          bool     `json:"enabled"`
	DailyTokenLimit  *int64   `json:"daily_token_limit"`
	DailySearchLimit *int     `json:"daily_search_limit"`
	AllowedModels    []string `json:"allowed_models"`
	Note             string   `json:"note"`
	UpdatedBy        *string  `json:"updated_by"`
	CreatedAt        string   `json:"created_at"`
	UpdatedAt        string   `json:"updated_at"`
}

type adminAIGatewayDefaultsResponse struct {
	DailyTokenLimit  int64    `json:"daily_token_limit"`
	DailySearchLimit int      `json:"daily_search_limit"`
	AllowedModels    []string `json:"allowed_models"`
}

type adminListAIGatewayPoliciesResponse struct {
	Defaults adminAIGatewayDefaultsResponse `json:"defaults"`
	Policies []adminAIGatewayPolicyResponse `json:"policies"`
}

func (h *Handler) AdminListAIGatewayPolicies(w http.ResponseWriter, r *http.Request) {
	_, svc, ok := h.requireAIGatewayAdmin(w, r)
	if !ok {
		return
	}

	rows, err := h.Queries.ListAIGatewayUserPolicies(r.Context())
	if err != nil {
		slog.Error("ai_gateway: list policies failed", "error", err)
		writeAIGatewayError(w, http.StatusInternalServerError, "policy_list_failed", "failed to list AI gateway policies")
		return
	}

	defaultModels := make([]string, 0, len(svc.Config.LLMModels))
	for _, m := range svc.Config.LLMModels {
		defaultModels = append(defaultModels, m.ID)
	}

	policies := make([]adminAIGatewayPolicyResponse, 0, len(rows))
	for _, row := range rows {
		var tokenLimit *int64
		if row.DailyTokenLimit.Valid {
			v := row.DailyTokenLimit.Int64
			tokenLimit = &v
		}
		var searchLimit *int
		if row.DailySearchLimit.Valid {
			v := int(row.DailySearchLimit.Int32)
			searchLimit = &v
		}
		policies = append(policies, adminAIGatewayPolicyResponse{
			UserID:           uuidToString(row.UserID),
			UserEmail:        row.UserEmail,
			UserName:         row.UserName,
			Enabled:          row.Enabled,
			DailyTokenLimit:  tokenLimit,
			DailySearchLimit: searchLimit,
			AllowedModels:    row.AllowedModels,
			Note:             row.Note,
			UpdatedBy:        uuidToStringPtr(row.UpdatedBy),
			CreatedAt:        timestampToString(row.CreatedAt),
			UpdatedAt:        timestampToString(row.UpdatedAt),
		})
	}

	writeJSON(w, http.StatusOK, adminListAIGatewayPoliciesResponse{
		Defaults: adminAIGatewayDefaultsResponse{
			DailyTokenLimit:  svc.Config.DefaultDailyTokens,
			DailySearchLimit: svc.Config.DefaultDailySearches,
			AllowedModels:    defaultModels,
		},
		Policies: policies,
	})
}

type adminUpsertAIGatewayPolicyRequest struct {
	Enabled               *bool     `json:"enabled"`
	DailyTokenLimit       *int64    `json:"daily_token_limit"`
	DailyTokenLimitCamel  *int64    `json:"dailyTokenLimit"`
	DailySearchLimit      *int      `json:"daily_search_limit"`
	DailySearchLimitCamel *int      `json:"dailySearchLimit"`
	AllowedModels         *[]string `json:"allowed_models"`
	AllowedModelsCamel    *[]string `json:"allowedModels"`
	Note                  string    `json:"note"`
}

func (h *Handler) AdminUpsertAIGatewayPolicy(w http.ResponseWriter, r *http.Request) {
	adminUserID, _, ok := h.requireAIGatewayAdmin(w, r)
	if !ok {
		return
	}

	targetUserID, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "userId"), "userId")
	if !ok {
		return
	}

	rawBody, ok := readBoundedBody(w, r, aiGatewayMaxAdminBodyBytes)
	if !ok {
		return
	}
	var req adminUpsertAIGatewayPolicyRequest
	if err := json.Unmarshal(rawBody, &req); err != nil {
		writeAIGatewayError(w, http.StatusBadRequest, "invalid_request", "invalid JSON request body")
		return
	}

	enabled := true
	if req.Enabled != nil {
		enabled = *req.Enabled
	}

	tokenLimitPtr := req.DailyTokenLimit
	if tokenLimitPtr == nil {
		tokenLimitPtr = req.DailyTokenLimitCamel
	}
	var dailyTokenLimit pgtype.Int8
	if tokenLimitPtr != nil {
		if *tokenLimitPtr < 0 {
			writeAIGatewayError(w, http.StatusBadRequest, "invalid_request", "daily_token_limit must be >= 0")
			return
		}
		dailyTokenLimit = pgtype.Int8{Int64: *tokenLimitPtr, Valid: true}
	}

	searchLimitPtr := req.DailySearchLimit
	if searchLimitPtr == nil {
		searchLimitPtr = req.DailySearchLimitCamel
	}
	var dailySearchLimit pgtype.Int4
	if searchLimitPtr != nil {
		if *searchLimitPtr < 0 || *searchLimitPtr > math.MaxInt32 {
			writeAIGatewayError(w, http.StatusBadRequest, "invalid_request", "daily_search_limit must be >= 0")
			return
		}
		dailySearchLimit = pgtype.Int4{Int32: int32(*searchLimitPtr), Valid: true}
	}

	allowedModelsPtr := req.AllowedModels
	if allowedModelsPtr == nil {
		allowedModelsPtr = req.AllowedModelsCamel
	}
	var allowedModels []string
	if allowedModelsPtr != nil {
		allowedModels = aigateway.NormalizeAllowedModelsInput(*allowedModelsPtr)
	}

	note := strings.TrimSpace(req.Note)
	if utf8.RuneCountInString(note) > aiGatewayMaxNoteRunes {
		writeAIGatewayError(w, http.StatusBadRequest, "invalid_request", "note exceeds maximum length")
		return
	}

	updated, err := h.Queries.UpsertAIGatewayUserPolicy(r.Context(), db.UpsertAIGatewayUserPolicyParams{
		UserID:           targetUserID,
		Enabled:          enabled,
		DailyTokenLimit:  dailyTokenLimit,
		DailySearchLimit: dailySearchLimit,
		AllowedModels:    allowedModels,
		Note:             note,
		UpdatedBy:        adminUserID,
	})
	if err != nil {
		slog.Error("ai_gateway: upsert policy failed", "error", err)
		writeAIGatewayError(w, http.StatusInternalServerError, "policy_upsert_failed", "failed to update AI gateway policy")
		return
	}

	var respTokenLimit *int64
	if updated.DailyTokenLimit.Valid {
		v := updated.DailyTokenLimit.Int64
		respTokenLimit = &v
	}
	var respSearchLimit *int
	if updated.DailySearchLimit.Valid {
		v := int(updated.DailySearchLimit.Int32)
		respSearchLimit = &v
	}

	writeJSON(w, http.StatusOK, adminAIGatewayPolicyResponse{
		UserID:           uuidToString(updated.UserID),
		Enabled:          updated.Enabled,
		DailyTokenLimit:  respTokenLimit,
		DailySearchLimit: respSearchLimit,
		AllowedModels:    updated.AllowedModels,
		Note:             updated.Note,
		UpdatedBy:        uuidToStringPtr(updated.UpdatedBy),
		CreatedAt:        timestampToString(updated.CreatedAt),
		UpdatedAt:        timestampToString(updated.UpdatedAt),
	})
}

type adminAIGatewayUsageUserRow struct {
	UserID           string  `json:"user_id"`
	UserEmail        string  `json:"user_email"`
	UserName         string  `json:"user_name"`
	PromptTokens     int64   `json:"prompt_tokens"`
	CompletionTokens int64   `json:"completion_tokens"`
	TotalTokens      int64   `json:"total_tokens"`
	SearchCount      int64   `json:"search_count"`
	RequestCount     int64   `json:"request_count"`
	LastUsedAt       *string `json:"last_used_at"`
}

type adminAIGatewayUsageResponse struct {
	Days  int                          `json:"days"`
	Since string                       `json:"since"`
	Users []adminAIGatewayUsageUserRow `json:"users"`
}

func (h *Handler) AdminGetAIGatewayUsage(w http.ResponseWriter, r *http.Request) {
	_, svc, ok := h.requireAIGatewayAdmin(w, r)
	if !ok {
		return
	}

	days := aiGatewayDefaultAdminDays
	if rawDays := strings.TrimSpace(r.URL.Query().Get("days")); rawDays != "" {
		parsed, err := strconv.Atoi(rawDays)
		if err != nil || parsed < 1 || parsed > aiGatewayMaxAdminDays {
			writeAIGatewayError(w, http.StatusBadRequest, "invalid_request", "days must be an integer between 1 and 365")
			return
		}
		days = parsed
	}

	sinceTime := aigateway.DayStart(svc.CurrentTime()).AddDate(0, 0, -(days - 1))
	rows, err := h.Queries.ListAIGatewayAdminUsageSummarySince(r.Context(), pgtype.Timestamptz{
		Time:  sinceTime,
		Valid: true,
	})
	if err != nil {
		slog.Error("ai_gateway: admin usage query failed", "error", err)
		writeAIGatewayError(w, http.StatusInternalServerError, "usage_lookup_failed", "failed to load AI gateway usage summary")
		return
	}

	users := make([]adminAIGatewayUsageUserRow, 0, len(rows))
	for _, row := range rows {
		users = append(users, adminAIGatewayUsageUserRow{
			UserID:           uuidToString(row.UserID),
			UserEmail:        row.UserEmail,
			UserName:         row.UserName,
			PromptTokens:     row.PromptTokens,
			CompletionTokens: row.CompletionTokens,
			TotalTokens:      row.TotalTokens,
			SearchCount:      row.SearchCount,
			RequestCount:     row.RequestCount,
			LastUsedAt:       timestampToPtr(row.LastUsedAt),
		})
	}

	writeJSON(w, http.StatusOK, adminAIGatewayUsageResponse{
		Days:  days,
		Since: sinceTime.UTC().Format(time.RFC3339),
		Users: users,
	})
}

// --- Helpers ---

func (h *Handler) recordAIGatewayUsage(userID pgtype.UUID, serviceType, model string, usage aigateway.Usage, searchCount int32, statusCode int, latencyMs int32) pgtype.UUID {
	ctx, cancel := context.WithTimeout(context.Background(), aiGatewayUsageWriteTimeout)
	defer cancel()

	row, err := h.Queries.InsertAIGatewayUsageLog(ctx, db.InsertAIGatewayUsageLogParams{
		UserID:           userID,
		ServiceType:      serviceType,
		Model:            model,
		PromptTokens:     usage.PromptTokens,
		CompletionTokens: usage.CompletionTokens,
		TotalTokens:      usage.TotalTokens,
		SearchCount:      searchCount,
		StatusCode:       int32(statusCode),
		LatencyMs:        latencyMs,
	})
	if err != nil {
		slog.Warn("ai_gateway: failed to record usage log", "service_type", serviceType, "model", model, "error", err)
	}
	return row.ID
}

func readBoundedBody(w http.ResponseWriter, r *http.Request, maxBytes int64) ([]byte, bool) {
	limited := io.LimitReader(r.Body, maxBytes+1)
	data, err := io.ReadAll(limited)
	if err != nil {
		writeAIGatewayError(w, http.StatusBadRequest, "invalid_request", "failed to read request body")
		return nil, false
	}
	if int64(len(data)) > maxBytes {
		writeAIGatewayError(w, http.StatusRequestEntityTooLarge, "request_too_large", "request body exceeds size limit")
		return nil, false
	}
	return data, true
}

func copyHeaderIfPresent(src, dst http.Header, name string) {
	if vals := src.Values(name); len(vals) > 0 {
		for _, v := range vals {
			dst.Add(name, v)
		}
	}
}

// applyUpstreamForwardHeaders copies safe client protocol, agent, SDK, and
// session-affinity headers while strictly excluding Authorization, Cookie,
// X-Api-Key, X-User-ID, X-Agent-ID, and other internal actor headers.
// Server-configured upstream headers and credentials always win last.
func applyUpstreamForwardHeaders(src, dst http.Header, cfg aigateway.Config, apiKey string, isAnthropic bool) {
	copyHeaderIfPresent(src, dst, "Content-Type")
	if dst.Get("Content-Type") == "" {
		dst.Set("Content-Type", "application/json")
	}

	safeHeaders := []string{
		"Accept",
		"Anthropic-Version",
		"Anthropic-Beta",
		"Anthropic-Dangerous-Direct-Browser-Access",
		"OpenAI-Beta",
		"OpenAI-Organization",
		"OpenAI-Project",
		"User-Agent",
		"X-App",
		"X-Title",
		"HTTP-Referer",
		"X-Session-Affinity",
		"X-Session-Id",
		"Session-Id",
		"session_id",
		"X-Client-Request-Id",
		"X-Opencode-Session",
	}
	for _, name := range safeHeaders {
		copyHeaderIfPresent(src, dst, name)
	}

	// Preserve safe Anthropic/OpenAI JS SDK telemetry headers (X-Stainless-*)
	// used by upstream routing gateways to preserve native client shapes.
	for k, vals := range src {
		if strings.HasPrefix(strings.ToLower(k), "x-stainless-") {
			for _, v := range vals {
				dst.Add(k, v)
			}
		}
	}

	for k, v := range cfg.UpstreamHeaders {
		if k != "" && v != "" {
			dst.Set(k, v)
		}
	}
	if ua := strings.TrimSpace(cfg.UpstreamUserAgent); ua != "" {
		dst.Set("User-Agent", ua)
	}

	// Always enforce server-owned upstream credentials last.
	dst.Del("Authorization")
	dst.Del("X-Api-Key")
	if apiKey != "" {
		dst.Set("Authorization", "Bearer "+apiKey)
		if isAnthropic {
			dst.Set("x-api-key", apiKey)
		}
	}
}

func copyResponseHeaders(src, dst http.Header) {
	hopByHop := map[string]struct{}{
		"Connection":          {},
		"Keep-Alive":          {},
		"Proxy-Authenticate":  {},
		"Proxy-Authorization": {},
		"Te":                  {},
		"Trailer":             {},
		"Transfer-Encoding":   {},
		"Upgrade":             {},
		"Set-Cookie":          {},
		http.CanonicalHeaderKey(gatewayTaskHeader):         {},
		http.CanonicalHeaderKey(gatewayUsageContextHeader): {},
		http.CanonicalHeaderKey(gatewayOperationHeader):    {},
		http.CanonicalHeaderKey(idempotencyKeyHeader):      {},
		http.CanonicalHeaderKey("X-Workspace-ID"):          {},
	}
	for k, vals := range src {
		if _, skip := hopByHop[http.CanonicalHeaderKey(k)]; skip {
			continue
		}
		for _, v := range vals {
			dst.Add(k, v)
		}
	}
}

func clampLatencyMs(d time.Duration) int32 {
	ms := d.Milliseconds()
	if ms < 0 {
		return 0
	}
	if ms > math.MaxInt32 {
		return math.MaxInt32
	}
	return int32(ms)
}
