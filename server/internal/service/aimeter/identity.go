package aimeter

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"mime/multipart"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
)

// Proof ties a service-issued scene to an authenticated actor. It is never a
// substitute for membership or permission checks on the original resource.
type Proof struct {
	UserID      pgtype.UUID `json:"user_id"`
	WorkspaceID pgtype.UUID `json:"workspace_id"`
	TaskID      string      `json:"task_id,omitempty"`
	Scene       string      `json:"scene"`
	Expires     int64       `json:"expires"`
}

func mac(secret, purpose string, data []byte) []byte {
	h := hmac.New(sha256.New, []byte(secret))
	h.Write([]byte("gateway/v1/" + purpose + "\x00"))
	h.Write(data)
	return h.Sum(nil)
}

// SignProof is for trusted call sites that have verified a business context.
// There is deliberately no end-user API for signing arbitrary scene names.
func SignProof(secret string, p Proof) (string, error) {
	if len(secret) < 32 || !p.UserID.Valid || !validScene(p.Scene) {
		return "", errors.New("invalid usage context")
	}
	b, err := json.Marshal(p)
	if err != nil {
		return "", err
	}
	enc := base64.RawURLEncoding
	return enc.EncodeToString(b) + "." + enc.EncodeToString(mac(secret, "context", b)), nil
}

func validScene(s string) bool {
	switch s {
	case "star_chat", "chat", "issue_run", "automation", "settings_test", "direct":
		return true
	}
	return false
}

func VerifyProof(raw, secret, previous string, user pgtype.UUID, now time.Time) (Proof, bool) {
	var p Proof
	if len(raw) > 1024 {
		return p, false
	}
	payload, sig, ok := strings.Cut(raw, ".")
	if !ok {
		return p, false
	}
	data, err := base64.RawURLEncoding.DecodeString(payload)
	if err != nil {
		return p, false
	}
	got, err := base64.RawURLEncoding.DecodeString(sig)
	if err != nil {
		return p, false
	}
	matches := func(k string) bool { return len(k) >= 32 && hmac.Equal(mac(k, "context", data), got) }
	if (!matches(secret) && !matches(previous)) || json.Unmarshal(data, &p) != nil {
		return Proof{}, false
	}
	return p, p.UserID == user && validScene(p.Scene) && p.Expires > now.Unix() && p.Expires <= now.Add(15*time.Minute).Unix()
}

// BindKey hashes the original intent, never a credentials-bearing header,
// routing decision, multipart boundary, session ID or temporary key.
func (r *Request) BindKey(key, secret, previous, contentType string, body []byte) error {
	if len(key) == 0 || len(key) > 255 || len(secret) < 32 || strings.IndexFunc(key, func(c rune) bool { return c < 33 || c > 126 || c == ',' }) != -1 {
		return errors.New("invalid idempotency key")
	}
	canon := sha256.New()
	scope := []string{r.UserID.String(), r.WorkspaceID.String(), r.Scene, r.Attribution, r.Action, r.Service}
	// Preserve existing digests for requests without an associated run.
	if r.TaskID != "" {
		scope = append(scope, r.TaskID)
	}
	if err := json.NewEncoder(canon).Encode(scope); err != nil {
		return err
	}
	media, params, _ := mime.ParseMediaType(contentType)
	if media == "multipart/form-data" {
		if params["boundary"] == "" {
			return errors.New("missing multipart boundary")
		}
		rd := multipart.NewReader(bytes.NewReader(body), params["boundary"])
		for {
			part, err := rd.NextRawPart()
			if errors.Is(err, io.EOF) {
				break
			}
			if err != nil {
				return err
			}
			if err = json.NewEncoder(canon).Encode([]string{part.FormName(), part.FileName(), part.Header.Get("Content-Type")}); err != nil {
				return err
			}
			digest := sha256.New()
			if _, err = io.Copy(digest, part); err != nil {
				return err
			}
			canon.Write(digest.Sum(nil))
		}
	} else {
		dec := json.NewDecoder(bytes.NewReader(body))
		dec.UseNumber()
		var value any
		if err := dec.Decode(&value); err != nil {
			return err
		}
		if err := dec.Decode(new(any)); !errors.Is(err, io.EOF) {
			return errors.New("multiple JSON values")
		}
		if err := json.NewEncoder(canon).Encode(value); err != nil {
			return err
		}
	}
	digest := canon.Sum(nil)
	bind := func(s string) ([]byte, []byte) {
		return mac(s, "key", []byte(fmt.Sprintf("%s/%s", r.UserID.String(), key))), mac(s, "payload", digest)
	}
	r.Key, r.Payload = bind(secret)
	if len(previous) >= 32 {
		r.PreviousKey, r.PreviousPayload = bind(previous)
	}
	return nil
}
