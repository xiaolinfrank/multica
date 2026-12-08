package aigateway

import (
	"testing"
	"time"
)

func TestTencentTTSSignature(t *testing.T) {
	// The TC3 steps were computed independently with Python hashlib/hmac:
	// SHA-256 of the canonical request is 53ffd72b63023e29ba8b2d5d0e62fc5cf8b82effe643189d543bd3623be8a027.
	// Chain HMAC-SHA256 with the UTC date, tts, tc3_request, then sign the
	// algorithm, Unix timestamp, credential scope, and canonical request hash.
	const want = "TC3-HMAC-SHA256 Credential=fixture-id/2019-02-25/tts/tc3_request, " +
		"SignedHeaders=content-type;host;x-tc-action, Signature=826eb1cd8ed6a5da62dfdb617042e60d1d748054c5c6bda5a96ff5e626451008"
	got := signTencentTTS("fixture-id", "fixture-secret", "tts.tencentcloudapi.com", time.Unix(1551113065, 0), []byte(`{"Text":"hello","Codec":"mp3"}`))
	if got != want {
		t.Fatalf("Authorization = %q, want %q", got, want)
	}
}
