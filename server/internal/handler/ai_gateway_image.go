package handler

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"maps"
	"mime"
	"mime/multipart"
	"mime/quotedprintable"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/service/aigateway"
	"github.com/multica-ai/multica/server/internal/service/aimeter"
)

const (
	aiGatewayMaxImageBodyBytes     = 32 << 20
	aiGatewayMaxImageResponseBytes = 64 << 20
)

type imageUserQuota struct {
	mu      sync.Mutex
	pending int64
	refs    int // Protected by imageUserQuotas.
}

var imageUserQuotas = struct {
	sync.Mutex
	users map[pgtype.UUID]*imageUserQuota
}{users: make(map[pgtype.UUID]*imageUserQuota)}

func acquireImageUserQuota(userID pgtype.UUID) (*imageUserQuota, func()) {
	imageUserQuotas.Lock()
	defer imageUserQuotas.Unlock()
	quota := imageUserQuotas.users[userID]
	if quota == nil {
		quota = &imageUserQuota{}
		imageUserQuotas.users[userID] = quota
	}
	quota.refs++
	return quota, func() {
		imageUserQuotas.Lock()
		defer imageUserQuotas.Unlock()
		quota.refs--
		if quota.refs == 0 {
			delete(imageUserQuotas.users, userID)
		}
	}
}

func (h *Handler) loadImageUsage(ctx context.Context, userID pgtype.UUID, dayStart time.Time) (int64, error) {
	if h.DB == nil {
		return 0, nil
	}
	var count int64
	err := h.DB.QueryRow(ctx, `SELECT COUNT(*)::bigint FROM ai_gateway_usage_log
		WHERE user_id = $1 AND created_at >= $2 AND service_type = 'image' AND status_code >= 200 AND status_code < 300`,
		userID, dayStart).Scan(&count)
	return count, err
}

func (h *Handler) AIGatewayImageHealth(w http.ResponseWriter, r *http.Request) {
	setDesktopSessionNoStoreHeaders(w)
	userID, ok := h.requireAIGatewayUser(w, r)
	if !ok {
		return
	}
	svc := h.aiGatewayService()
	cfg := svc.Config
	used, enabled := int64(0), false
	if cfg.Enabled {
		eff, err := h.resolveEffectiveAIGatewayPolicy(r.Context(), svc, userID)
		if err != nil {
			writeAIGatewayError(w, http.StatusInternalServerError, "policy_lookup_failed", "failed to load AI gateway policy")
			return
		}
		enabled = cfg.ImageEnabled() && eff.UserEnabled
		used, err = h.loadImageUsage(r.Context(), userID, aigateway.DayStart(svc.CurrentTime()))
		if err != nil {
			writeAIGatewayError(w, http.StatusInternalServerError, "usage_lookup_failed", "failed to load image usage")
			return
		}
	}
	status := "disabled"
	if enabled {
		status = "ok"
	}
	writeJSON(w, http.StatusOK, struct {
		Enabled            bool   `json:"enabled"`
		DefaultModel       string `json:"defaultModel"`
		Models             int    `json:"models"`
		FallbackConfigured bool   `json:"fallbackConfigured"`
		DailyLimit         int    `json:"dailyLimit"`
		UsedToday          int64  `json:"usedToday"`
		Status             string `json:"status"`
	}{enabled, cfg.DefaultImageModelID(), len(cfg.Image.Models), cfg.HasImageFallback(), cfg.Image.DailyLimit, used, status})
}

func (h *Handler) AIGatewayImageGenerations(w http.ResponseWriter, r *http.Request) {
	h.proxyAIGatewayImage(w, r, "/images/generations", false)
}

func (h *Handler) AIGatewayImageEdits(w http.ResponseWriter, r *http.Request) {
	h.proxyAIGatewayImage(w, r, "/images/edits", true)
}

func (h *Handler) proxyAIGatewayImage(w http.ResponseWriter, r *http.Request, suffix string, allowMultipart bool) {
	setDesktopSessionNoStoreHeaders(w)
	userID, ok := h.requireAIGatewayUser(w, r)
	if !ok {
		return
	}
	svc, ok := h.requireAIGatewayEnabled(w)
	if !ok {
		return
	}
	cfg := svc.Config
	if !cfg.ImageEnabled() {
		writeAIGatewayError(w, http.StatusServiceUnavailable, "image_not_configured", "managed image generation is not configured on this server")
		return
	}
	eff, err := h.resolveEffectiveAIGatewayPolicy(r.Context(), svc, userID)
	if err != nil {
		writeAIGatewayError(w, http.StatusInternalServerError, "policy_lookup_failed", "failed to load AI gateway policy")
		return
	}
	if !eff.UserEnabled {
		writeAIGatewayError(w, http.StatusForbidden, "user_disabled", "AI gateway access is disabled for this account")
		return
	}
	raw, ok := readBoundedBody(w, r, aiGatewayMaxImageBodyBytes)
	if !ok {
		return
	}
	request, err := parseGatewayImageRequest(r.Header.Get("Content-Type"), raw, allowMultipart)
	if err != nil {
		writeAIGatewayError(w, http.StatusBadRequest, "invalid_request", "invalid image request body or content type")
		return
	}
	model, allowed := cfg.ResolveAllowedImageModel(request.model)
	if !allowed {
		writeAIGatewayError(w, http.StatusForbidden, "model_not_allowed", "requested image model is not in the allowed model list")
		return
	}
	action := "image_generate"
	if allowMultipart {
		action = "image_edit"
	}
	meterRequest, ok := h.prepareMeter(w, r, svc, userID, "image", action, model.ID, raw, &request.spec)
	if !ok {
		return
	}

	var op *aimeter.Operation
	if limit := cfg.Image.DailyLimit; limit > 0 {
		quota, release := acquireImageUserQuota(userID)
		defer release()

		quota.mu.Lock()
		used, err := h.loadImageUsage(r.Context(), userID, aigateway.DayStart(svc.CurrentTime()))
		available := err == nil && used+quota.pending < int64(limit)
		if available {
			// Publish any receipt before releasing the lock to the next quota check.
			op, ok = h.claimMeter(w, r, meterRequest)
			if ok {
				quota.pending++
			}
		}
		quota.mu.Unlock()
		if err != nil {
			writeAIGatewayError(w, http.StatusInternalServerError, "usage_lookup_failed", "failed to check daily image quota")
			return
		}
		if !available {
			if !h.meterMayProceed(w, r, meterRequest) {
				return
			}
			writeAIGatewayError(w, http.StatusTooManyRequests, "quota_exceeded", "daily image quota exceeded")
			return
		}
		if !ok {
			return
		}
		defer func() {
			quota.mu.Lock()
			defer quota.mu.Unlock()
			quota.pending--
		}()
	} else {
		op, ok = h.claimMeter(w, r, meterRequest)
		if !ok {
			return
		}
	}
	r = r.WithContext(op.Context(r.Context()))
	request.meterOutputs = op != nil

	start := time.Now()
	actualModel, route := model.ID, "primary"
	request.routeNumber = 1
	fallbackOnly := cfg.HasImageFallback() && actualModel == cfg.Image.FallbackModel && !cfg.IsPrimaryImageModel(actualModel)
	if fallbackOnly {
		route = "fallback"
		request.routeNumber = 2
	}
	primaryTarget := cfg.ResolveImageTarget(actualModel, fallbackOnly)
	fallbackTarget := cfg.ResolveImageTarget(cfg.Image.FallbackModel, true)
	sameFallbackTarget := primaryTarget.Protocol == fallbackTarget.Protocol &&
		primaryTarget.BaseURL == fallbackTarget.BaseURL && primaryTarget.UpstreamModel == fallbackTarget.UpstreamModel
	canFallback := !fallbackOnly && cfg.HasImageFallback() && !sameFallbackTarget &&
		aigateway.NormalizeModelID(request.model) != cfg.Image.FallbackModel
	primaryCtx := r.Context()
	if timeout := primaryImageAttemptTimeout(cfg.Image.TimeoutSeconds); canFallback && timeout > 0 {
		var primaryCancel context.CancelFunc
		primaryCtx, primaryCancel = context.WithTimeout(primaryCtx, timeout)
		defer primaryCancel()
	}
	result := sendGatewayImage(primaryCtx, r, svc, request, primaryTarget, suffix)
	if canFallback && result.retryable && r.Context().Err() == nil {
		actualModel, route = cfg.Image.FallbackModel, "fallback"
		request.routeNumber = 2
		result = sendGatewayImage(r.Context(), r, svc, request, fallbackTarget, suffix)
	}
	legacyID := h.recordAIGatewayUsage(userID, "image", actualModel, aigateway.Usage{}, 0, result.status, clampLatencyMs(time.Since(start)))
	outcome := imageOperationOutcome(actualModel, request.spec.Count, result, legacyID, r.Context().Err())
	defer func() { op.Finish(outcome.Outcome) }()
	w.Header().Set("X-BayClaw-Image-Route", route)
	if result.failure.Code != "" {
		writeAIGatewayError(w, result.status, result.failure.Code, result.failure.Message)
		return
	}
	contentType, _, _ := mime.ParseMediaType(result.contentType)
	switch contentType {
	case "application/json", "image/png", "image/jpeg", "image/webp":
	default:
		contentType = "application/octet-stream"
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(result.status)
	written, writeErr := w.Write(result.body)
	outcome.recordWrite(request.routeNumber, result, written, writeErr, r.Context().Err())
}

func primaryImageAttemptTimeout(timeoutSeconds int) time.Duration {
	if timeoutSeconds == 0 {
		timeoutSeconds = int(aigateway.DefaultImageTimeout / time.Second)
	}
	if timeoutSeconds < 30 {
		return 0
	}
	return time.Duration(timeoutSeconds/2) * time.Second
}

type gatewayImageRequest struct {
	model        string
	contentType  string
	object       map[string]json.RawMessage
	boundary     string
	raw          []byte
	withModel    func(string) ([]byte, error)
	spec         aimeter.ImageSpec
	routeNumber  int
	meterOutputs bool
}

func parseGatewayImageRequest(contentType string, raw []byte, allowMultipart bool) (gatewayImageRequest, error) {
	contentType = strings.TrimSpace(contentType)
	if contentType == "" {
		contentType = "application/json"
	}
	mediaType, params, err := mime.ParseMediaType(contentType)
	if err != nil {
		return gatewayImageRequest{}, err
	}
	if mediaType == "multipart/form-data" && allowMultipart && params["boundary"] != "" {
		boundary := params["boundary"]
		fields := make(map[string]string)
		model, err := processGatewayImageParts(raw, boundary, nil, "", fields)
		if err != nil {
			return gatewayImageRequest{}, err
		}
		spec, err := parseImageSpec(fields)
		return gatewayImageRequest{model: model, contentType: contentType, boundary: boundary, raw: raw, spec: spec, withModel: func(target string) ([]byte, error) {
			if model == target {
				return raw, nil
			}
			var body bytes.Buffer
			writer := multipart.NewWriter(&body)
			if err := writer.SetBoundary(boundary); err != nil {
				return nil, err
			}
			if _, err := processGatewayImageParts(raw, boundary, writer, target, nil); err != nil {
				return nil, err
			}
			if err := writer.Close(); err != nil {
				return nil, err
			}
			return body.Bytes(), nil
		}}, err
	}
	if mediaType != "application/json" {
		return gatewayImageRequest{}, errors.New("unsupported content type")
	}
	var object map[string]json.RawMessage
	if err := json.Unmarshal(raw, &object); err != nil || object == nil {
		return gatewayImageRequest{}, errors.New("expected JSON object")
	}
	var model string
	for field := range object {
		if field != "model" && strings.EqualFold(field, "model") {
			return gatewayImageRequest{}, errors.New("invalid model field")
		}
	}
	if value, ok := object["model"]; ok {
		if err := json.Unmarshal(value, &model); err != nil {
			return gatewayImageRequest{}, err
		}
	}
	spec, err := parseJSONImageSpec(object)
	return gatewayImageRequest{model: model, contentType: contentType, object: object, spec: spec, withModel: func(target string) ([]byte, error) {
		encoded, err := json.Marshal(target)
		if err != nil {
			return nil, err
		}
		payload := maps.Clone(object)
		payload["model"] = encoded
		return json.Marshal(payload)
	}}, err
}

func processGatewayImageParts(raw []byte, boundary string, writer *multipart.Writer, target string, fields map[string]string) (string, error) {
	reader := multipart.NewReader(bytes.NewReader(raw), boundary)
	var model string
	foundModel := false
	for {
		part, err := reader.NextRawPart()
		if err == io.EOF {
			break
		}
		if err != nil {
			return "", err
		}
		if strings.EqualFold(part.FormName(), "model") {
			if foundModel || part.FormName() != "model" || part.FileName() != "" || part.Header.Get("Content-Transfer-Encoding") != "" {
				return "", errors.New("invalid multipart model field")
			}
			foundModel = true
			value, err := io.ReadAll(part)
			if err != nil {
				return "", err
			}
			model = string(value)
			if writer != nil {
				dst, err := writer.CreatePart(part.Header)
				if err != nil {
					return "", err
				}
				if _, err := io.WriteString(dst, target); err != nil {
					return "", err
				}
			}
		} else if writer != nil {
			dst, err := writer.CreatePart(part.Header)
			if err != nil {
				return "", err
			}
			if _, err := io.Copy(dst, part); err != nil {
				return "", err
			}
		} else if fields != nil && part.FileName() == "" && isImageSpecField(part.FormName()) {
			var contents io.Reader = part
			if strings.EqualFold(part.Header.Get("Content-Transfer-Encoding"), "quoted-printable") {
				contents = quotedprintable.NewReader(part)
			}
			value, err := io.ReadAll(io.LimitReader(contents, maxImageSpecFieldBytes+1))
			if err != nil {
				return "", err
			}
			fields[part.FormName()] = string(value)
		}
	}
	if writer != nil && !foundModel {
		return model, writer.WriteField("model", target)
	}
	return model, nil
}

type gatewayImageResult struct {
	status       int
	contentType  string
	body         []byte
	retryable    bool
	failure      aiGatewayErrorBody
	upstreamCode int
	images       imageOutputEvidence
	generated    imageOutputEvidence
	usage        aigateway.UsageReport
}

func sendGatewayImage(ctx context.Context, r *http.Request, svc *aigateway.Service, request gatewayImageRequest, target aigateway.ImageTarget, suffix string) gatewayImageResult {
	switch target.Protocol {
	case aigateway.ImageUpstreamProtocolGemini, aigateway.ImageUpstreamProtocolTokenHubSI, aigateway.ImageUpstreamProtocolTokenHubHunyuan:
		base, _ := url.Parse(target.BaseURL)
		if target.APIKey == "" && !isImageLoopbackURL(base) {
			return imageFailure(http.StatusBadGateway, "image_upstream_auth", "upstream image authentication is not configured", true)
		}
		switch target.Protocol {
		case aigateway.ImageUpstreamProtocolGemini:
			return sendGeminiImage(ctx, svc, request, target)
		case aigateway.ImageUpstreamProtocolTokenHubSI:
			return sendTokenHubSIImage(ctx, svc, request, target)
		default:
			return sendTokenHubHunyuanV35Image(ctx, svc, request, target)
		}
	}
	body, err := request.withModel(target.UpstreamModel)
	if err != nil {
		return imageFailure(http.StatusBadRequest, "invalid_request", "failed to encode image request", false)
	}
	upstream, err := http.NewRequestWithContext(ctx, http.MethodPost, target.BaseURL+suffix, bytes.NewReader(body))
	if err != nil {
		return imageTransportFailure(err, false)
	}
	applyUpstreamForwardHeaders(r.Header, upstream.Header, svc.Config, target.APIKey, false)
	upstream.Header.Set("Content-Type", request.contentType)
	return dispatchGatewayImage(svc, upstream, request, target, 0, request.spec, nil)
}

func doGatewayImageRequest(svc *aigateway.Service, upstream *http.Request) (result gatewayImageResult) {
	client := svc.ImageHTTPClient
	if client == nil {
		client = aigateway.NewService(svc.Config).ImageHTTPClient
	}
	resp, err := client.Do(upstream)
	if err != nil {
		return imageTransportFailure(err, true)
	}
	defer resp.Body.Close()
	defer func() { result.upstreamCode = resp.StatusCode }()
	switch resp.StatusCode {
	case http.StatusUnauthorized, http.StatusForbidden:
		return imageFailure(http.StatusBadGateway, "image_upstream_auth", "upstream image authentication failed", true)
	case http.StatusTooManyRequests:
		return imageFailure(http.StatusTooManyRequests, "image_upstream_rate_limited", "upstream image rate limit exceeded", true)
	case http.StatusGatewayTimeout:
		return imageFailure(http.StatusGatewayTimeout, "image_upstream_timeout", "upstream image request timed out", true)
	case http.StatusInternalServerError, http.StatusBadGateway, http.StatusServiceUnavailable:
		return imageFailure(http.StatusBadGateway, "image_upstream_error", "upstream image service returned an error", true)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		status := resp.StatusCode
		if status < 400 || status >= 500 {
			status = http.StatusBadGateway
		}
		return imageFailure(status, "image_upstream_error", "upstream image service returned an error", false)
	}
	if resp.ContentLength > aiGatewayMaxImageResponseBytes {
		return imageFailure(http.StatusBadGateway, "image_upstream_too_large", "upstream image response exceeds size limit", false)
	}
	response, err := io.ReadAll(io.LimitReader(resp.Body, aiGatewayMaxImageResponseBytes+1))
	if err != nil {
		return imageTransportFailure(err, true)
	}
	if len(response) > aiGatewayMaxImageResponseBytes {
		return imageFailure(http.StatusBadGateway, "image_upstream_too_large", "upstream image response exceeds size limit", false)
	}
	return gatewayImageResult{status: resp.StatusCode, contentType: resp.Header.Get("Content-Type"), body: response}
}

func imageTransportFailure(err error, retryable bool) gatewayImageResult {
	var netErr net.Error
	if errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &netErr) && netErr.Timeout()) {
		return imageFailure(http.StatusGatewayTimeout, "image_upstream_timeout", "upstream image request timed out", retryable)
	}
	return imageFailure(http.StatusBadGateway, "image_upstream_unreachable", "upstream image service could not be reached", retryable)
}

func imageFailure(status int, code, message string, retryable bool) gatewayImageResult {
	return gatewayImageResult{status: status, retryable: retryable, failure: aiGatewayErrorBody{Code: code, Message: message}}
}
