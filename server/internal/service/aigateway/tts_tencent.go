package aigateway

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
)

const (
	tencentTTSAction      = "TextToVoice"
	tencentTTSContentType = "application/json; charset=utf-8"
	maxTTSResponseBytes   = 16 << 20
)

var tencentTTSErrorCode = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9.]{0,127}$`)

// TTSError contains a public provider code or a local transport error code.
type TTSError string

func (e TTSError) Error() string { return "tts upstream error: " + string(e) }

func (s *Service) SynthesizeSpeech(ctx context.Context, text, voice string, speed float64) ([]byte, error) {
	cfg := s.Config.TTS
	voiceType, err := strconv.ParseInt(voice, 10, 64)
	if err != nil {
		return nil, TTSError("invalid_voice")
	}
	payload, err := json.Marshal(struct {
		Text            string
		SessionId       string
		VoiceType       int64
		Codec           string
		SampleRate      int
		Speed           float64
		Volume          int
		PrimaryLanguage int
	}{text, uuid.NewString(), voiceType, "mp3", cfg.SampleRate, speed, 0, 1})
	if err != nil {
		return nil, TTSError("invalid_request")
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimSuffix(cfg.Endpoint, "/")+"/", bytes.NewReader(payload))
	if err != nil {
		return nil, TTSError("unavailable")
	}
	now := s.CurrentTime()
	req.Header.Set("Content-Type", tencentTTSContentType)
	req.Header.Set("X-TC-Action", tencentTTSAction)
	req.Header.Set("X-TC-Timestamp", strconv.FormatInt(now.Unix(), 10))
	req.Header.Set("X-TC-Version", "2019-08-23")
	req.Header.Set("X-TC-Region", cfg.Region)
	req.Header.Set("Authorization", signTencentTTS(cfg.SecretID, cfg.SecretKey, req.Host, now, payload))

	resp, err := s.ttsHTTPClient.Do(req)
	if err != nil {
		return nil, classifyTTSTransportError(err, "unavailable")
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxTTSResponseBytes+1))
	if err != nil {
		return nil, classifyTTSTransportError(err, "invalid_response")
	}
	var result struct {
		Response struct {
			Audio string
			Error *struct{ Code string }
		}
	}
	if len(body) > maxTTSResponseBytes || json.Unmarshal(body, &result) != nil {
		return nil, TTSError("invalid_response")
	}
	if upstream := result.Response.Error; upstream != nil {
		if tencentTTSErrorCode.MatchString(upstream.Code) && upstream.Code != cfg.SecretID && upstream.Code != cfg.SecretKey {
			return nil, TTSError(upstream.Code)
		}
		return nil, TTSError("invalid_response")
	}
	if resp.StatusCode != http.StatusOK {
		return nil, TTSError("unavailable")
	}
	audio, err := base64.StdEncoding.DecodeString(result.Response.Audio)
	if err != nil || len(audio) == 0 {
		return nil, TTSError("invalid_response")
	}
	s.storeSpeech(text, voice, speed, audio)
	return audio, nil
}

func classifyTTSTransportError(err error, fallback TTSError) TTSError {
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return TTSError("timeout")
	}
	return fallback
}

func signTencentTTS(secretID, secretKey, host string, now time.Time, payload []byte) string {
	const algorithm = "TC3-HMAC-SHA256"
	const signedHeaders = "content-type;host;x-tc-action"
	date := now.UTC().Format("2006-01-02")
	scope := date + "/tts/tc3_request"
	payloadHash := sha256.Sum256(payload)
	canonicalRequest := "POST\n/\n\ncontent-type:" + tencentTTSContentType + "\nhost:" + strings.ToLower(host) +
		"\nx-tc-action:" + strings.ToLower(tencentTTSAction) + "\n\n" + signedHeaders + "\n" + hex.EncodeToString(payloadHash[:])
	requestHash := sha256.Sum256([]byte(canonicalRequest))
	stringToSign := algorithm + "\n" + strconv.FormatInt(now.Unix(), 10) + "\n" + scope + "\n" + hex.EncodeToString(requestHash[:])

	mac := func(key []byte, value string) []byte {
		h := hmac.New(sha256.New, key)
		_, _ = h.Write([]byte(value))
		return h.Sum(nil)
	}
	dateKey := mac([]byte("TC3"+secretKey), date)
	serviceKey := mac(dateKey, "tts")
	signingKey := mac(serviceKey, "tc3_request")
	signature := hex.EncodeToString(mac(signingKey, stringToSign))
	return algorithm + " Credential=" + secretID + "/" + scope + ", SignedHeaders=" + signedHeaders + ", Signature=" + signature
}
