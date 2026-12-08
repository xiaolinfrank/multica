package aigateway

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha1"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/gorilla/websocket"
)

var errTencentASRDial = errors.New("could not connect to realtime ASR upstream")

// Dial upgrades the connection to WebSocket. The caller reads the provider's
// application handshake before sending audio.
func (c ASRConfig) Dial(ctx context.Context, voiceID string, hotwords []ASRHotword) (*websocket.Conn, error) {
	if !c.configured() {
		return nil, errTencentASRDial
	}
	nonce, err := rand.Int(rand.Reader, big.NewInt(9999999999))
	if err != nil {
		return nil, errTencentASRDial
	}
	endpoint, err := c.tencentASRURL(voiceID, hotwords, time.Now().Unix(), nonce.Int64()+1)
	if err != nil {
		return nil, errTencentASRDial
	}
	var stopClosing func() bool
	netDialer := &net.Dialer{}
	dialer := websocket.Dialer{
		Proxy:            http.ProxyFromEnvironment,
		HandshakeTimeout: DefaultUpstreamDialWait,
		NetDialContext: func(dialCtx context.Context, network, address string) (net.Conn, error) {
			conn, err := netDialer.DialContext(dialCtx, network, address)
			if err == nil {
				// Cancellation also interrupts an HTTP upgrade that is waiting for a response.
				stopClosing = context.AfterFunc(ctx, func() { _ = conn.Close() })
			}
			return conn, err
		},
	}
	conn, response, err := dialer.DialContext(ctx, endpoint, nil)
	if stopClosing != nil {
		stopClosing()
	}
	if err != nil {
		if response != nil && response.Body != nil {
			_ = response.Body.Close()
		}
		// A transport error can include the signed URL or upstream response.
		return nil, errTencentASRDial
	}
	conn.SetReadLimit(1 << 20)
	return conn, nil
}

func (c ASRConfig) tencentASRURL(voiceID string, hotwords []ASRHotword, timestamp, nonce int64) (string, error) {
	c = c.withDefaults()
	endpoint, err := parseASREndpoint(c.Endpoint)
	if err != nil {
		return "", err
	}
	endpoint.RawPath = strings.TrimRight(endpoint.EscapedPath(), "/") + "/" + url.PathEscape(c.AppID)
	endpoint.Path, _ = url.PathUnescape(endpoint.RawPath)
	query := url.Values{
		"secretid":          {c.SecretID},
		"timestamp":         {strconv.FormatInt(timestamp, 10)},
		"expired":           {strconv.FormatInt(timestamp+86400, 10)},
		"nonce":             {strconv.FormatInt(nonce, 10)},
		"engine_model_type": {c.Engine},
		"voice_id":          {voiceID},
		"voice_format":      {"1"},
		"needvad":           {"1"},
		"convert_num_mode":  {"1"},
		"filter_dirty":      {"0"},
		"filter_modal":      {"0"},
		"filter_punc":       {"0"},
		"word_info":         {"0"},
	}
	for key, value := range map[string]string{
		"hotword_list":     mergeASRHotwords(c.Hotwords, hotwords),
		"customization_id": c.CustomizationID,
		"replace_text_id":  c.ReplaceTextID,
	} {
		if value != "" {
			query.Set(key, value)
		}
	}
	query.Set("signature", signTencentASR(endpoint.Host+endpoint.EscapedPath(), query, c.SecretKey))
	endpoint.RawQuery = query.Encode()
	return endpoint.String(), nil
}

func signTencentASR(hostPath string, query url.Values, secretKey string) string {
	keys := make([]string, 0, len(query))
	for key := range query {
		if key != "signature" {
			keys = append(keys, key)
		}
	}
	slices.Sort(keys)
	parts := make([]string, 0, len(keys))
	for _, key := range keys {
		parts = append(parts, key+"="+query.Get(key))
	}
	// Tencent signs the raw values. URL encoding happens after signing.
	mac := hmac.New(sha1.New, []byte(secretKey))
	_, _ = mac.Write([]byte(hostPath + "?" + strings.Join(parts, "&")))
	return base64.StdEncoding.EncodeToString(mac.Sum(nil))
}

// TencentASRMessage is either an application handshake, result, or final marker.
type TencentASRMessage struct {
	Code    int              `json:"code"`
	Message string           `json:"message"`
	Final   int              `json:"final"`
	Result  *TencentASRSlice `json:"result"`
}

// TencentASRSlice contains the recognition state for one utterance.
type TencentASRSlice struct {
	SliceType int    `json:"slice_type"`
	Index     int    `json:"index"`
	StartMs   int    `json:"start_time"`
	EndMs     int    `json:"end_time"`
	Text      string `json:"voice_text_str"`
}

// ReadTencentASRMessage reads a Tencent realtime ASR v1 text message.
func ReadTencentASRMessage(conn *websocket.Conn) (TencentASRMessage, error) {
	frame, data, err := conn.ReadMessage()
	if err != nil {
		return TencentASRMessage{}, errors.New("could not read realtime ASR upstream message")
	}
	var wire struct {
		TencentASRMessage
		Code *int `json:"code"`
	}
	if frame != websocket.TextMessage || json.Unmarshal(data, &wire) != nil || wire.Code == nil {
		return TencentASRMessage{}, errors.New("invalid realtime ASR upstream message")
	}
	wire.TencentASRMessage.Code = *wire.Code
	return wire.TencentASRMessage, nil
}

// Event maps a recognition result or provider error to the gateway protocol.
// The caller emits end after processing any result carried by a final message.
func (m TencentASRMessage) Event() *ASREvent {
	if m.Code != 0 {
		event := &ASREvent{
			Type:      "error",
			Code:      "upstream_error",
			Message:   fmt.Sprintf("Tencent ASR %d: %s", m.Code, m.Message),
			Retryable: m.Code == 4006 || m.Code == 4008,
		}
		if m.Code == 4008 {
			event.Code = "idle_timeout"
		}
		return event
	}
	if m.Result == nil {
		return nil
	}
	result := m.Result
	switch result.SliceType {
	case 0, 1:
		if result.Text != "" {
			return &ASREvent{Type: "partial", Index: result.Index, Text: result.Text}
		}
	case 2:
		return &ASREvent{Type: "segment", Index: result.Index, Text: result.Text, StartMs: result.StartMs, EndMs: result.EndMs}
	}
	return nil
}

// ASREvent is a text message sent to the gateway WebSocket client.
type ASREvent struct {
	Type         string
	Code         string
	Message      string
	Text         string
	Retryable    bool
	Index        int
	StartMs      int
	EndMs        int
	SessionID    string
	MaxSessionMs int64
	AudioMs      int64
}

// MarshalJSON includes each event's required fields even when they hold zero values.
func (e ASREvent) MarshalJSON() ([]byte, error) {
	wire := struct {
		Type         string  `json:"type"`
		Code         *string `json:"code,omitempty"`
		Message      *string `json:"message,omitempty"`
		Text         *string `json:"text,omitempty"`
		Retryable    *bool   `json:"retryable,omitempty"`
		Index        *int    `json:"index,omitempty"`
		StartMs      *int    `json:"startMs,omitempty"`
		EndMs        *int    `json:"endMs,omitempty"`
		SessionID    *string `json:"sessionId,omitempty"`
		MaxSessionMs *int64  `json:"maxSessionMs,omitempty"`
		AudioMs      *int64  `json:"audioMs,omitempty"`
	}{Type: e.Type}
	switch e.Type {
	case "ready":
		wire.SessionID, wire.MaxSessionMs = &e.SessionID, &e.MaxSessionMs
	case "partial":
		wire.Index, wire.Text = &e.Index, &e.Text
	case "segment":
		wire.Index, wire.Text = &e.Index, &e.Text
		wire.StartMs, wire.EndMs = &e.StartMs, &e.EndMs
	case "end":
		wire.AudioMs = &e.AudioMs
	case "error":
		wire.Code, wire.Message, wire.Retryable = &e.Code, &e.Message, &e.Retryable
	}
	return json.Marshal(wire)
}
