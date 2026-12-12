package handler

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"maps"
	"mime"
	"mime/multipart"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/multica-ai/multica/server/internal/service/aigateway"
	"github.com/multica-ai/multica/server/internal/service/aimeter"
)

const tokenHubMaxImageBytes = 48 << 20

func sendTokenHubSIImage(ctx context.Context, svc *aigateway.Service, request gatewayImageRequest, target aigateway.ImageTarget) gatewayImageResult {
	const path = "/wand/si-image/generation"
	if request.boundary == "" {
		model, err := json.Marshal(target.UpstreamModel)
		if err != nil {
			return invalidGatewayImageFields()
		}
		payload := maps.Clone(request.object)
		payload["model"] = model
		var responseFormat string
		value := payload["response_format"]
		if len(value) == 0 || (json.Unmarshal(value, &responseFormat) == nil && strings.TrimSpace(responseFormat) == "") {
			payload["response_format"] = json.RawMessage(`"b64_json"`)
		}
		return postTokenHubImage(ctx, svc, request, target, path, payload, request.spec, nil)
	}
	fields, images, err := tokenHubMultipartFields(request)
	if err != nil || len(images) == 0 {
		return invalidGatewayImageFields()
	}
	payload := map[string]any{"model": target.UpstreamModel, "prompt": fields["prompt"], "image": images}
	for _, field := range []string{"size", "quality", "output_format", "background"} {
		if value, present := fields[field]; present {
			payload[field] = value
		}
	}
	if value, present := fields["n"]; present {
		count, err := strconv.Atoi(strings.TrimSpace(value))
		if err != nil {
			return invalidGatewayImageFields()
		}
		payload["n"] = count
	}
	responseFormat := fields["response_format"]
	if strings.TrimSpace(responseFormat) == "" {
		responseFormat = "b64_json"
	}
	payload["response_format"] = responseFormat
	spec := request.spec
	spec.AspectRatio, spec.Resolution = "", ""
	return postTokenHubImage(ctx, svc, request, target, path, payload, spec, nil)
}

func sendTokenHubHunyuanV35Image(ctx context.Context, svc *aigateway.Service, request gatewayImageRequest, target aigateway.ImageTarget) gatewayImageResult {
	var prompt, size string
	var images []string
	if request.boundary != "" {
		fields, references, err := tokenHubMultipartFields(request)
		if err != nil {
			return invalidGatewayImageFields()
		}
		prompt, size, images = fields["prompt"], fields["size"], references
	} else {
		for field, dst := range map[string]*string{"prompt": &prompt, "size": &size} {
			if value := request.object[field]; len(value) > 0 && json.Unmarshal(value, dst) != nil {
				return invalidGatewayImageFields()
			}
		}
		if value := request.object["image"]; len(value) > 0 && json.Unmarshal(value, &images) != nil {
			var image string
			if json.Unmarshal(value, &image) != nil {
				return invalidGatewayImageFields()
			}
			images = []string{image}
		}
	}
	content := make([]map[string]any, 0, len(images)+1)
	for _, image := range images {
		if image != "" {
			content = append(content, map[string]any{"type": "image_url", "image_url": map[string]string{"url": image}})
		}
	}
	content = append(content, map[string]any{"type": "text", "text": prompt})
	payload := map[string]any{
		"model":    target.UpstreamModel,
		"messages": []map[string]any{{"role": "user", "content": content}},
	}
	if strings.TrimSpace(size) != "" {
		payload["size"] = size
	}
	timeout := aigateway.DefaultImageTimeout
	if svc.Config.Image.TimeoutSeconds > 0 {
		timeout = time.Duration(svc.Config.Image.TimeoutSeconds) * time.Second
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	return postTokenHubImage(ctx, svc, request, target, "/wand/hunyuan-image/v35-generation", payload, aimeter.ImageSpec{Size: safeImageSize(size)}, func(result *gatewayImageResult) imageOutputEvidence {
		*result = normalizeTokenHubHunyuanImages(ctx, svc, target.BaseURL, result.body)
		return result.generated
	})
}

func invalidGatewayImageFields() gatewayImageResult {
	return imageFailure(http.StatusBadRequest, "invalid_request", "invalid image request fields or reference images", false)
}

func tokenHubMultipartFields(request gatewayImageRequest) (map[string]string, []string, error) {
	fields, references, err := parseGatewayImageMultipart(request, 0)
	var images []string
	for _, image := range references {
		images = append(images, "data:"+image.mediaType+";base64,"+base64.StdEncoding.EncodeToString(image.data))
	}
	return fields, images, err
}

type gatewayImageReference struct {
	mediaType string
	data      []byte
}

func parseGatewayImageMultipart(request gatewayImageRequest, maxImages int) (map[string]string, []gatewayImageReference, error) {
	fields := make(map[string]string)
	var images []gatewayImageReference
	reader := multipart.NewReader(bytes.NewReader(request.raw), request.boundary)
	for {
		part, err := reader.NextPart()
		if err == io.EOF {
			return fields, images, nil
		}
		if err != nil {
			return nil, nil, err
		}
		name := part.FormName()
		switch name {
		case "prompt", "size", "quality", "output_format", "n", "response_format", "background", "aspect_ratio", "image_size":
			if part.FileName() == "" {
				value, err := io.ReadAll(part)
				if err != nil {
					return nil, nil, err
				}
				fields[name] = string(value)
			}
		case "image", "image[]":
			if maxImages > 0 && len(images) == maxImages {
				return nil, nil, errors.New("too many reference images")
			}
			if part.FileName() == "" {
				return nil, nil, errors.New("expected reference image file")
			}
			data, err := io.ReadAll(part)
			if err != nil {
				return nil, nil, err
			}
			mediaType, _, ok := tokenHubImageMediaType(part.Header.Get("Content-Type"), data)
			if !ok || len(data) == 0 {
				return nil, nil, errors.New("unsupported reference image type")
			}
			images = append(images, gatewayImageReference{mediaType, data})
		}
	}
}

func postTokenHubImage(ctx context.Context, svc *aigateway.Service, request gatewayImageRequest, target aigateway.ImageTarget, path string, payload any, spec aimeter.ImageSpec, interpret func(*gatewayImageResult) imageOutputEvidence) gatewayImageResult {
	body, err := json.Marshal(payload)
	if err != nil {
		return invalidGatewayImageFields()
	}
	upstream, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(target.BaseURL, "/")+path, bytes.NewReader(body))
	if err != nil {
		return imageTransportFailure(err, false)
	}
	upstream.Header.Set("Content-Type", "application/json")
	upstream.Header.Set("Accept", "application/json")
	if target.APIKey != "" {
		upstream.Header.Set("Authorization", "Bearer "+target.APIKey)
	}
	return dispatchGatewayImage(svc, upstream, request, target, 0, spec, interpret)
}

func normalizeTokenHubHunyuanImages(ctx context.Context, svc *aigateway.Service, baseURL string, body []byte) (result gatewayImageResult) {
	type imageURL struct {
		URL string `json:"url"`
	}
	type choiceContent struct {
		Image imageURL `json:"image"`
	}
	var reply struct {
		Created int64 `json:"created"`
		Choices []struct {
			Delta   choiceContent `json:"delta"`
			Message choiceContent `json:"message"`
		} `json:"choices"`
		Data  []imageURL        `json:"data"`
		Usage boundedImageUsage `json:"usage"`
		Error imageErrorPresent `json:"error"`
	}
	invalidResponse := imageFailure(http.StatusBadGateway, "image_upstream_error", "upstream image service returned an invalid image response", true)
	if json.Unmarshal(body, &reply) != nil {
		return invalidResponse
	}
	var generated imageOutputEvidence
	defer func() {
		result.usage = reply.Usage.report()
		result.generated = generated
	}()
	urls := make([]string, 0, 4)
	for _, choice := range reply.Choices {
		if len(urls) == 4 {
			break
		}
		if image := choice.Delta.Image.URL; image != "" {
			urls = append(urls, image)
		} else if image := choice.Message.Image.URL; image != "" {
			urls = append(urls, image)
		}
	}
	if len(urls) == 0 {
		for _, image := range reply.Data {
			if len(urls) == 4 {
				break
			}
			if image.URL != "" {
				urls = append(urls, image.URL)
			}
		}
	}
	if len(urls) == 0 {
		if bool(reply.Error) || reply.Data != nil || reply.Choices != nil {
			generated.quality = "unavailable"
		}
		return invalidResponse
	}
	for _, rawURL := range urls {
		if validImageURL(rawURL, false) {
			generated.count++
		}
	}
	if generated.count != 0 {
		generated.quality = "derived"
		if generated.count != len(urls) {
			generated.quality = "partial"
		}
	}
	base, _ := url.Parse(baseURL)
	items := make([]map[string]string, 0, len(urls))
	remaining := int64(tokenHubMaxImageBytes)
	var validDownloads int
	for _, rawURL := range urls {
		data, format, err := fetchTokenHubImage(ctx, base, rawURL, remaining)
		if err != nil {
			if ctx.Err() != nil {
				return imageTransportFailure(ctx.Err(), true)
			}
			return invalidResponse
		}
		remaining -= int64(len(data))
		if _, _, valid := tokenHubImageMediaType("", data); valid {
			validDownloads++
		}
		items = append(items, map[string]string{"b64_json": base64.StdEncoding.EncodeToString(data), "output_format": format})
	}
	if reply.Created == 0 {
		reply.Created = svc.CurrentTime().Unix()
	}
	encoded, err := json.Marshal(map[string]any{"created": reply.Created, "data": items})
	if err != nil {
		return invalidResponse
	}
	images := imageOutputEvidence{count: validDownloads, quality: "derived"}
	if validDownloads != len(items) {
		images.quality = "partial"
	}
	return gatewayImageResult{status: http.StatusOK, contentType: "application/json", body: encoded, images: images}
}

func isImageLoopbackURL(u *url.URL) bool {
	if u == nil || u.User != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return false
	}
	switch strings.ToLower(u.Hostname()) {
	case "127.0.0.1", "localhost", "::1":
		return true
	default:
		return false
	}
}

var tokenHubSharedAddressSpace = netip.MustParsePrefix("100.64.0.0/10")

func fetchTokenHubImage(ctx context.Context, base *url.URL, rawURL string, remaining int64) ([]byte, string, error) {
	imageURL, err := url.Parse(rawURL)
	if err != nil || imageURL.Hostname() == "" || imageURL.User != nil {
		return nil, "", errors.New("invalid image URL")
	}
	allowLoopback := isImageLoopbackURL(base) && base.Scheme == imageURL.Scheme && strings.EqualFold(base.Host, imageURL.Host)
	if !allowLoopback && imageURL.Scheme != "https" {
		return nil, "", errors.New("image URL must use HTTPS")
	}
	if remaining <= 0 {
		return nil, "", errors.New("image download exceeds size limit")
	}
	// Dial a validated address directly so DNS cannot change between validation and connection.
	// A dedicated transport bypasses proxies and never reuses a connection to an unchecked peer.
	transport := &http.Transport{
		DisableKeepAlives:   true,
		TLSHandshakeTimeout: aigateway.DefaultUpstreamDialWait,
		DialContext: func(ctx context.Context, network, address string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(address)
			if err != nil {
				return nil, err
			}
			ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
			if err != nil {
				return nil, err
			}
			dialer := net.Dialer{Timeout: aigateway.DefaultUpstreamDialWait}
			for _, ip := range ips {
				ip = ip.Unmap()
				if allowLoopback && ip.IsLoopback() || !allowLoopback && ip.IsGlobalUnicast() && !ip.IsPrivate() && !tokenHubSharedAddressSpace.Contains(ip) {
					conn, err := dialer.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
					if err == nil {
						return conn, nil
					}
				}
			}
			return nil, errors.New("could not connect to a permitted image host")
		},
	}
	client := &http.Client{
		Transport: transport,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, imageURL.String(), nil)
	if err != nil {
		return nil, "", err
	}
	response, err := client.Do(request)
	if err != nil {
		return nil, "", err
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 || response.ContentLength > remaining {
		return nil, "", errors.New("invalid image download response")
	}
	data, err := io.ReadAll(io.LimitReader(response.Body, remaining+1))
	if err != nil {
		return nil, "", err
	}
	_, format, ok := tokenHubImageMediaType(response.Header.Get("Content-Type"), data)
	if !ok || len(data) == 0 || int64(len(data)) > remaining {
		return nil, "", errors.New("invalid image download content")
	}
	return data, format, nil
}

func tokenHubImageMediaType(header string, data []byte) (mediaType, format string, ok bool) {
	mediaType, _, _ = mime.ParseMediaType(header)
	switch mediaType {
	case "image/png", "image/jpeg", "image/webp":
	default:
		mediaType = http.DetectContentType(data)
	}
	switch mediaType {
	case "image/png", "image/jpeg", "image/webp":
		return mediaType, strings.TrimPrefix(mediaType, "image/"), true
	default:
		return "", "", false
	}
}
