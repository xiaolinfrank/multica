package handler

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"github.com/multica-ai/multica/server/internal/service/aigateway"
)

const geminiMaxReferences = 5

type geminiInlineData struct {
	MIMEType string `json:"mimeType"`
	Data     string `json:"data"`
}

type geminiImagePart struct {
	Text       string            `json:"text,omitempty"`
	InlineData *geminiInlineData `json:"inlineData,omitempty"`
}

type geminiImageConfig struct {
	AspectRatio string `json:"aspectRatio,omitempty"`
	ImageSize   string `json:"imageSize,omitempty"`
}

func sendGeminiImage(ctx context.Context, svc *aigateway.Service, request gatewayImageRequest, target aigateway.ImageTarget) gatewayImageResult {
	parts, imageConfig, count, ok := geminiImageInput(request)
	if !ok {
		return invalidGatewayImageFields()
	}
	type content struct {
		Role  string            `json:"role"`
		Parts []geminiImagePart `json:"parts"`
	}
	type generationConfig struct {
		ResponseModalities []string           `json:"responseModalities"`
		ImageConfig        *geminiImageConfig `json:"imageConfig,omitempty"`
	}
	payload, err := json.Marshal(struct {
		Contents         []content        `json:"contents"`
		GenerationConfig generationConfig `json:"generationConfig"`
	}{[]content{{"user", parts}}, generationConfig{[]string{"IMAGE"}, imageConfig}})
	if err != nil {
		return invalidGatewayImageFields()
	}
	endpoint := strings.TrimRight(target.BaseURL, "/") + "/models/" + url.PathEscape(target.UpstreamModel) + ":generateContent"
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	type attempt struct {
		index  int
		image  gatewayImageReference
		result gatewayImageResult
	}
	// Gemini image models generate one image per call. Keep the call index so
	// completion order does not affect the order of the returned images.
	responses := make(chan attempt, count)
	for index := range count {
		go func() {
			image, result := generateGeminiImage(ctx, svc, endpoint, target.APIKey, payload)
			responses <- attempt{index, image, result}
		}()
	}
	images := make([]gatewayImageReference, count)
	var decodedBytes, base64Bytes int
	for range count {
		response := <-responses
		if response.result.failure.Code != "" {
			return response.result
		}
		decodedBytes += len(response.image.data)
		base64Bytes += base64.StdEncoding.EncodedLen(len(response.image.data))
		// Each base64 value appears twice in the normalized response.
		if decodedBytes > tokenHubMaxImageBytes || 2*base64Bytes > aiGatewayMaxImageResponseBytes {
			return geminiImageResponseTooLarge()
		}
		images[response.index] = response.image
	}
	type imageItem struct {
		Base64       string `json:"b64_json"`
		URL          string `json:"url"`
		OutputFormat string `json:"output_format"`
	}
	items := make([]imageItem, 0, count)
	for _, image := range images {
		encoded := base64.StdEncoding.EncodeToString(image.data)
		items = append(items, imageItem{encoded, "data:" + image.mediaType + ";base64," + encoded, strings.TrimPrefix(image.mediaType, "image/")})
	}
	body, err := json.Marshal(struct {
		Created int64       `json:"created"`
		Data    []imageItem `json:"data"`
	}{svc.CurrentTime().Unix(), items})
	if err != nil || len(body) > aiGatewayMaxImageResponseBytes {
		return geminiImageResponseTooLarge()
	}
	return gatewayImageResult{status: http.StatusOK, contentType: "application/json", body: body}
}

func geminiImageInput(request gatewayImageRequest) ([]geminiImagePart, *geminiImageConfig, int, bool) {
	var fields map[string]string
	var references []gatewayImageReference
	count := 1
	if request.boundary != "" {
		var err error
		fields, references, err = parseGatewayImageMultipart(request, geminiMaxReferences)
		if err != nil || len(references) == 0 {
			return nil, nil, 0, false
		}
		if raw, exists := fields["n"]; exists {
			count, _ = strconv.Atoi(strings.TrimSpace(raw))
		}
	} else {
		fields = make(map[string]string)
		for _, name := range []string{"prompt", "size", "quality", "output_format", "aspect_ratio", "image_size"} {
			var value string
			if raw, exists := request.object[name]; exists && json.Unmarshal(raw, &value) != nil {
				return nil, nil, 0, false
			}
			fields[name] = value
		}
		if raw, exists := request.object["n"]; exists {
			count = 0
			if json.Unmarshal(raw, &count) != nil {
				return nil, nil, 0, false
			}
		}
		if raw, exists := request.object["image"]; exists {
			var ok bool
			references, ok = geminiJSONReferences(raw)
			if !ok {
				return nil, nil, 0, false
			}
		}
	}
	prompt := strings.TrimSpace(fields["prompt"])
	if prompt == "" || count < 1 || count > 4 {
		return nil, nil, 0, false
	}
	parts := make([]geminiImagePart, 0, len(references)+1)
	for _, image := range references {
		if http.DetectContentType(image.data) != image.mediaType {
			return nil, nil, 0, false
		}
		parts = append(parts, geminiImagePart{InlineData: &geminiInlineData{image.mediaType, base64.StdEncoding.EncodeToString(image.data)}})
	}
	return append(parts, geminiImagePart{Text: prompt}), mapGeminiImageConfig(fields), count, true
}

func geminiJSONReferences(raw json.RawMessage) ([]gatewayImageReference, bool) {
	var urls []string
	if json.Unmarshal(raw, &urls) != nil {
		var single string
		if json.Unmarshal(raw, &single) != nil {
			return nil, false
		}
		urls = []string{single}
	}
	if urls == nil || len(urls) > geminiMaxReferences {
		return nil, false
	}
	images := make([]gatewayImageReference, 0, len(urls))
	for _, rawURL := range urls {
		header, encoded, _ := strings.Cut(rawURL, ",")
		switch header {
		case "data:image/png;base64", "data:image/jpeg;base64", "data:image/webp;base64":
		default:
			return nil, false
		}
		declaredType := strings.TrimSuffix(strings.TrimPrefix(header, "data:"), ";base64")
		data, err := base64.StdEncoding.DecodeString(encoded)
		mediaType, _, ok := tokenHubImageMediaType("", data)
		if err != nil || !ok || mediaType != declaredType {
			return nil, false
		}
		images = append(images, gatewayImageReference{mediaType, data})
	}
	return images, true
}

func mapGeminiImageConfig(fields map[string]string) *geminiImageConfig {
	size := strings.TrimSpace(fields["size"])
	quality := strings.ToLower(strings.TrimSpace(fields["quality"]))
	width, height, _ := strings.Cut(size, "x")
	w, wErr := strconv.ParseUint(width, 10, 64)
	h, hErr := strconv.ParseUint(height, 10, 64)
	hasDimensions := wErr == nil && hErr == nil && w > 0 && h > 0
	config := geminiImageConfig{}
	explicitRatio := strings.TrimSpace(fields["aspect_ratio"])
	bestDistance := math.Inf(1)
	for _, ratio := range []struct {
		label string
		value float64
	}{
		{"1:1", 1}, {"2:3", 2.0 / 3}, {"3:2", 3.0 / 2}, {"3:4", 3.0 / 4},
		{"4:3", 4.0 / 3}, {"4:5", 4.0 / 5}, {"5:4", 5.0 / 4},
		{"9:16", 9.0 / 16}, {"16:9", 16.0 / 9}, {"21:9", 21.0 / 9},
	} {
		if explicitRatio == ratio.label {
			config.AspectRatio = ratio.label
			break
		}
		if hasDimensions {
			distance := math.Abs(math.Log((float64(w) / float64(h)) / ratio.value))
			if distance < bestDistance {
				config.AspectRatio, bestDistance = ratio.label, distance
			}
		}
	}
	longestSide := max(w, h)
	switch explicit := strings.ToUpper(strings.TrimSpace(fields["image_size"])); explicit {
	case "512PX":
		config.ImageSize = "512px"
	case "1K", "2K", "4K":
		config.ImageSize = explicit
	default:
		switch {
		case hasDimensions && longestSide >= 3000:
			config.ImageSize = "4K"
		case hasDimensions && longestSide >= 1600 || quality == "high" || quality == "xhigh" || quality == "max":
			config.ImageSize = "2K"
		case size != "" && !strings.EqualFold(size, "auto") || quality != "" && quality != "auto":
			config.ImageSize = "1K"
		}
	}
	if config == (geminiImageConfig{}) {
		return nil
	}
	return &config
}

func generateGeminiImage(ctx context.Context, svc *aigateway.Service, endpoint, key string, payload []byte) (gatewayImageReference, gatewayImageResult) {
	upstream, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return gatewayImageReference{}, imageTransportFailure(err, false)
	}
	upstream.Header.Set("Content-Type", "application/json")
	upstream.Header.Set("Accept", "application/json")
	if key != "" {
		upstream.Header.Set("x-goog-api-key", key)
	}
	result := doGatewayImageRequest(svc, upstream)
	if result.failure.Code != "" {
		return gatewayImageReference{}, result
	}
	if image, ok := extractGeminiImage(result.body); ok {
		return image, gatewayImageResult{}
	}
	return gatewayImageReference{}, imageFailure(http.StatusBadGateway, "image_upstream_error", "upstream image service returned an invalid image response", true)
}

func extractGeminiImage(body []byte) (gatewayImageReference, bool) {
	var reply struct {
		Candidates []struct {
			Content struct {
				Parts []struct {
					InlineData *geminiInlineData `json:"inlineData"`
					SnakeData  *struct {
						MIMEType string `json:"mime_type"`
						Data     string `json:"data"`
					} `json:"inline_data"`
				} `json:"parts"`
			} `json:"content"`
		} `json:"candidates"`
	}
	if json.Unmarshal(body, &reply) != nil {
		return gatewayImageReference{}, false
	}
	for _, candidate := range reply.Candidates {
		for _, part := range candidate.Content.Parts {
			inline := part.InlineData
			if inline == nil && part.SnakeData != nil {
				inline = &geminiInlineData{part.SnakeData.MIMEType, part.SnakeData.Data}
			}
			if inline == nil {
				continue
			}
			encoded := strings.Map(func(r rune) rune {
				switch r {
				case ' ', '\t', '\n', '\r', '\v', '\f':
					return -1
				}
				return r
			}, inline.Data)
			data, err := base64.StdEncoding.DecodeString(encoded)
			mediaType, _, ok := tokenHubImageMediaType("", data)
			if err == nil && ok && len(data) <= tokenHubMaxImageBytes {
				return gatewayImageReference{mediaType, data}, true
			}
		}
	}
	return gatewayImageReference{}, false
}

func geminiImageResponseTooLarge() gatewayImageResult {
	return imageFailure(http.StatusBadGateway, "image_upstream_too_large", "upstream image response exceeds size limit", false)
}
