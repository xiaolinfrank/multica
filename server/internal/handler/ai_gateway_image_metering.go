package handler

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/service/aigateway"
	"github.com/multica-ai/multica/server/internal/service/aimeter"
)

const maxImageSpecFieldBytes = 32

var errImageFanoutStopped = errors.New("image fanout stopped after a sibling failed")

func isImageSpecField(name string) bool {
	switch name {
	case "n", "size", "quality", "output_format", "aspect_ratio", "image_size":
		return true
	default:
		return false
	}
}

func parseJSONImageSpec(object map[string]json.RawMessage) (aimeter.ImageSpec, error) {
	fields := make(map[string]string)
	for name, raw := range object {
		if !isImageSpecField(name) {
			continue
		}
		if name == "n" {
			var count int
			if json.Unmarshal(raw, &count) != nil || count == 0 {
				return aimeter.ImageSpec{}, errors.New("invalid image count")
			}
			fields[name] = strconv.Itoa(count)
		} else if len(raw) <= 6*maxImageSpecFieldBytes+2 {
			var value string
			if json.Unmarshal(raw, &value) == nil {
				fields[name] = value
			}
		}
	}
	return parseImageSpec(fields)
}

func parseImageSpec(fields map[string]string) (aimeter.ImageSpec, error) {
	count := int64(1)
	if raw, ok := fields["n"]; ok {
		var err error
		count, err = strconv.ParseInt(strings.TrimSpace(raw), 10, 8)
		if len(raw) > maxImageSpecFieldBytes || err != nil || count < 1 || count > 10 {
			return aimeter.ImageSpec{}, errors.New("invalid image count")
		}
	}
	return aimeter.ImageSpec{
		Count:       &count,
		Size:        safeImageSize(fields["size"]),
		Quality:     imageSpecOption(fields["quality"], "auto", "low", "medium", "high", "standard", "hd", "xhigh", "max"),
		Format:      imageSpecOption(fields["output_format"], "png", "jpeg", "jpg", "webp"),
		AspectRatio: imageSpecOption(fields["aspect_ratio"], "1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"),
		Resolution:  imageSpecOption(fields["image_size"], "512px", "1K", "2K", "4K"),
	}, nil
}

func imageSpecOption(value string, allowed ...string) string {
	if len(value) <= maxImageSpecFieldBytes {
		for _, option := range allowed {
			if strings.EqualFold(strings.TrimSpace(value), option) {
				return option
			}
		}
	}
	return ""
}

func safeImageSize(value string) string {
	if len(value) > maxImageSpecFieldBytes {
		return ""
	}
	value = strings.TrimSpace(value)
	if strings.EqualFold(value, "auto") {
		return "auto"
	}
	width, height, ok := strings.Cut(value, "x")
	if !ok {
		return ""
	}
	w, wErr := strconv.ParseUint(width, 10, 16)
	h, hErr := strconv.ParseUint(height, 10, 16)
	if wErr != nil || hErr != nil || w < 1 || w > 8192 || h < 1 || h > 8192 {
		return ""
	}
	return strconv.FormatUint(w, 10) + "x" + strconv.FormatUint(h, 10)
}

var imageModelIdentifier = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]*(/[A-Za-z0-9][A-Za-z0-9_.-]*)*$`)

func safeImageModel(model string) string {
	if len(model) <= 128 && imageModelIdentifier.MatchString(model) && !strings.Contains(model, "..") {
		return model
	}
	return ""
}

type imageOutputEvidence struct {
	count   int
	quality string
}

func (e imageOutputEvidence) generatedImages() *int64 {
	if e.quality == "" || e.quality == "missing" {
		return nil
	}
	return aimeter.Count(e.count)
}

// Image payloads can be far larger than ordinary provider usage responses.
// Extract only the small usage envelope when decoding the image response.
type boundedImageUsage json.RawMessage

func (u *boundedImageUsage) UnmarshalJSON(data []byte) error {
	*u = (*u)[:0]
	if len(data) <= 16<<10 && len(data) > 0 && data[0] == '{' {
		*u = append(*u, data...)
	}
	return nil
}

func (u boundedImageUsage) report() aigateway.UsageReport {
	if len(u) == 0 {
		return aigateway.UsageReport{}
	}
	body := append(append([]byte(`{"usage":`), u...), '}')
	return aigateway.ExtractUsageReport(body)
}

type imageDataEntries struct {
	imageOutputEvidence
}

type validImageDataEntry bool

func (valid *validImageDataEntry) UnmarshalJSON(data []byte) error {
	var image struct {
		Base64 string `json:"b64_json"`
		URL    string `json:"url"`
	}
	// A valid representation can still be used if the other field has the wrong type.
	_ = json.Unmarshal(data, &image)
	*valid = validImageDataEntry(validEncodedImage(image.Base64, "") || validImageURL(image.URL, true))
	return nil
}

func (entries *imageDataEntries) UnmarshalJSON(data []byte) error {
	entries.imageOutputEvidence = imageOutputEvidence{}
	if len(data) == 0 || data[0] != '[' {
		return nil
	}
	var images []validImageDataEntry
	if err := json.Unmarshal(data, &images); err != nil {
		return err
	}
	entries.imageOutputEvidence = imageOutputEvidence{quality: "derived"}
	for _, valid := range images {
		if valid {
			entries.count++
		} else {
			entries.quality = "partial"
		}
	}
	if entries.count == 0 && entries.quality == "partial" {
		entries.quality = "missing"
	}
	return nil
}

func validEncodedImage(encoded, mediaType string) bool {
	if len(encoded) < 8 {
		return false
	}
	decoder := base64.NewDecoder(base64.StdEncoding, strings.NewReader(encoded))
	var prefix [512]byte
	n, err := io.ReadFull(decoder, prefix[:])
	if err != nil && err != io.ErrUnexpectedEOF {
		return false
	}
	detected, _, valid := tokenHubImageMediaType("", prefix[:n])
	if !valid || mediaType != "" && mediaType != detected {
		return false
	}
	_, err = io.Copy(io.Discard, decoder)
	return err == nil
}

func validImageURL(value string, allowData bool) bool {
	if allowData && strings.HasPrefix(value, "data:") {
		header, encoded, _ := strings.Cut(strings.TrimPrefix(value, "data:"), ",")
		mediaType, base64Suffix := strings.CutSuffix(header, ";base64")
		return base64Suffix && mediaType != "" && validEncodedImage(encoded, mediaType)
	}
	if len(value) > 8192 {
		return false
	}
	u, err := url.Parse(value)
	return err == nil && u.Hostname() != "" && u.User == nil && (u.Scheme == "https" || u.Scheme == "http")
}

func inspectGatewayImage(result *gatewayImageResult) imageOutputEvidence {
	mediaType, _, _ := mime.ParseMediaType(result.contentType)
	switch mediaType {
	case "image/png", "image/jpeg", "image/webp":
		if http.DetectContentType(result.body) == mediaType {
			return imageOutputEvidence{count: 1, quality: "derived"}
		}
	default:
		if !bytes.HasPrefix(bytes.TrimSpace(result.body), []byte{'{'}) {
			break
		}
		var reply struct {
			Data  imageDataEntries  `json:"data"`
			Usage boundedImageUsage `json:"usage"`
			Error imageErrorPresent `json:"error"`
		}
		if json.Unmarshal(result.body, &reply) == nil {
			result.usage = reply.Usage.report()
			if bool(reply.Error) && reply.Data.count == 0 {
				return imageOutputEvidence{quality: "unavailable"}
			}
			return reply.Data.imageOutputEvidence
		}
	}
	return imageOutputEvidence{}
}

type imageErrorPresent bool

func (present *imageErrorPresent) UnmarshalJSON(data []byte) error {
	*present = imageErrorPresent(!bytes.Equal(data, []byte("null")))
	return nil
}

func dispatchGatewayImage(svc *aigateway.Service, upstream *http.Request, request gatewayImageRequest, target aigateway.ImageTarget, part int, spec aimeter.ImageSpec, interpret func(*gatewayImageResult) imageOutputEvidence) gatewayImageResult {
	ctx := upstream.Context()
	if ctx.Err() != nil {
		return imageTransportFailure(ctx.Err(), true)
	}
	provider, protocol := "openai-compatible", aigateway.ImageUpstreamProtocolOpenAI
	switch target.Protocol {
	case aigateway.ImageUpstreamProtocolGemini:
		provider, protocol = "gemini", target.Protocol
	case aigateway.ImageUpstreamProtocolTokenHubSI, aigateway.ImageUpstreamProtocolTokenHubHunyuan:
		provider, protocol = "tokenhub", target.Protocol
	}
	model := safeImageModel(target.UpstreamModel)
	if model == "" {
		model = safeImageModel(target.ModelID)
	}
	attempt, err := aimeter.BeginAttempt(ctx, aimeter.Route{
		Number: request.routeNumber, Part: part, Provider: provider, Protocol: protocol, Model: model, Spec: &spec,
	})
	if err != nil {
		if errors.Is(context.Cause(ctx), errImageFanoutStopped) {
			return imageTransportFailure(ctx.Err(), true)
		}
		return imageFailure(http.StatusServiceUnavailable, "metering_unavailable", "usage metering is unavailable", false)
	}
	result := doGatewayImageRequest(svc, upstream)
	code := result.upstreamCode
	var generated imageOutputEvidence
	if result.failure.Code == "" {
		if interpret != nil {
			generated = interpret(&result)
		} else if request.meterOutputs {
			generated = inspectGatewayImage(&result)
			result.images = generated
		}
	}
	if attempt != nil {
		status := "unknown"
		switch {
		case generated.count > 0:
			status = "completed"
		case result.failure.Code == "image_upstream_timeout" || ctx.Err() != nil:
			status = "interrupted"
		case code >= 400 || generated.quality == "unavailable":
			status = "failed"
			generated = imageOutputEvidence{quality: "unavailable"}
		case generated.quality == "derived":
			status = "failed"
		}
		values := aigateway.MeterValues(result.usage)
		values.GeneratedImages = generated.generatedImages()
		if values.Quality == "" || values.Quality == "missing" {
			values.Quality = generated.quality
		} else if values.Quality != "conflict" && (generated.quality == "partial" || generated.quality == "" || status != "completed") {
			values.Quality = "partial"
		}
		attempt.Finish(aimeter.Result{Status: status, Model: model, Code: code, Values: values})
	}
	return result
}

type gatewayImageOutcome struct {
	aimeter.Outcome
}

func imageOperationOutcome(model string, requested *int64, result gatewayImageResult, legacyID pgtype.UUID, ctxErr error) gatewayImageOutcome {
	outcome := gatewayImageOutcome{aimeter.Outcome{
		Result: aimeter.Result{Status: "unknown", Model: safeImageModel(model), Code: result.status,
			Values: aimeter.Values{RequestedImages: requested, Quality: "missing"}},
		Delivery: "not_started", LegacyID: legacyID,
	}}
	switch {
	case result.failure.Code == "image_upstream_timeout" || ctxErr != nil:
		outcome.Status, outcome.Values.Quality = "interrupted", "partial"
	case result.failure.Code != "" || result.images.quality == "unavailable" || (result.images.quality == "derived" && result.images.count == 0):
		outcome.Status, outcome.Values.Quality = "failed", "unavailable"
	}
	return outcome
}

func (o *gatewayImageOutcome) recordWrite(route int, result gatewayImageResult, written int, writeErr, ctxErr error) {
	if writeErr != nil || ctxErr != nil || written != len(result.body) {
		o.Status, o.Delivery, o.Values.Quality = "interrupted", "interrupted", "partial"
		return
	}
	if result.images.count == 0 {
		if o.Status == "unknown" {
			o.Delivery = "unknown"
		}
		return
	}
	o.Status, o.Delivery, o.SelectedRoute = "completed", "complete", route
	o.Values.ImageCalls, o.Values.ReturnedImages = aimeter.Count(1), aimeter.Count(result.images.count)
	o.Values.Quality = result.images.quality
	// A short batch is still a confirmed count. The requested and returned
	// numbers expose the shortfall without marking valid images as uncertain.
}
