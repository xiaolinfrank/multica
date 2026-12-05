package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/redis/go-redis/v9"

	"github.com/multica-ai/multica/server/internal/auth"
	"github.com/multica-ai/multica/server/internal/middleware"
)

const desktopSessionCacheKeyPrefix = "mul:auth:pat:v2:"

// recordingPATCacheClient is a UniversalClient that records the cache keys the
// handler invalidates. Embedding the interface keeps the implementation to the
// three commands PATCache uses; any other command would panic rather than pass
// silently.
type recordingPATCacheClient struct {
	redis.UniversalClient

	mu      sync.Mutex
	setKeys []string
	delKeys []string
}

func (c *recordingPATCacheClient) Get(ctx context.Context, key string) *redis.StringCmd {
	return redis.NewStringResult("", redis.Nil)
}

func (c *recordingPATCacheClient) Set(ctx context.Context, key string, value any, expiration time.Duration) *redis.StatusCmd {
	c.mu.Lock()
	c.setKeys = append(c.setKeys, key)
	c.mu.Unlock()
	return redis.NewStatusResult("OK", nil)
}

func (c *recordingPATCacheClient) SetNX(ctx context.Context, key string, value any, expiration time.Duration) *redis.BoolCmd {
	return redis.NewBoolResult(false, nil)
}

func (c *recordingPATCacheClient) Del(ctx context.Context, keys ...string) *redis.IntCmd {
	c.mu.Lock()
	c.delKeys = append(c.delKeys, keys...)
	c.mu.Unlock()
	return redis.NewIntResult(0, nil)
}

func (c *recordingPATCacheClient) invalidated(hash string) bool {
	want := desktopSessionCacheKeyPrefix + hash
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, key := range c.setKeys {
		if key == want {
			return true
		}
	}
	return false
}

// cleanupDesktopSessionPATs removes every PAT these tests mint. Cleanup runs
// even on failure so a broken assertion cannot poison the next test's
// rotation-by-name counts.
func cleanupDesktopSessionPATs(t *testing.T) {
	t.Helper()
	t.Cleanup(func() {
		testPool.Exec(context.Background(),
			`DELETE FROM personal_access_token WHERE user_id = $1 AND name LIKE 'BayClaw Desktop (%'`,
			parseUUID(testUserID))
	})
}

func installRecordingPATCache(t *testing.T) *recordingPATCacheClient {
	t.Helper()
	rec := &recordingPATCacheClient{}
	previous := testHandler.PATCache
	testHandler.PATCache = auth.NewPATCache(rec)
	t.Cleanup(func() { testHandler.PATCache = previous })
	return rec
}

func desktopSessionLinkRequest(body any) *http.Request {
	return newRequest("POST", "/api/desktop/session-link", body)
}

func desktopSessionUnlinkRequest(body any) *http.Request {
	return newRequest("POST", "/api/desktop/session-unlink", body)
}

func decodeDesktopSessionLink(t *testing.T, w *httptest.ResponseRecorder) DesktopSessionLinkResponse {
	t.Helper()
	var resp DesktopSessionLinkResponse
	if err := json.NewDecoder(w.Body).Decode(&resp); err != nil {
		t.Fatalf("decode link response: %v (body: %s)", err, w.Body.String())
	}
	return resp
}

func decodeDesktopSessionUnlink(t *testing.T, w *httptest.ResponseRecorder) DesktopSessionUnlinkResponse {
	t.Helper()
	var resp DesktopSessionUnlinkResponse
	if err := json.NewDecoder(w.Body).Decode(&resp); err != nil {
		t.Fatalf("decode unlink response: %v (body: %s)", err, w.Body.String())
	}
	return resp
}

func desktopPATRevoked(t *testing.T, patID string) bool {
	t.Helper()
	var revoked bool
	if err := testPool.QueryRow(context.Background(),
		`SELECT revoked FROM personal_access_token WHERE id = $1`, parseUUID(patID),
	).Scan(&revoked); err != nil {
		t.Fatalf("read pat %s: %v", patID, err)
	}
	return revoked
}

func countActiveDesktopPATs(t *testing.T, name string) int {
	t.Helper()
	var count int
	if err := testPool.QueryRow(context.Background(),
		`SELECT count(*) FROM personal_access_token WHERE user_id = $1 AND name = $2 AND revoked = FALSE`,
		parseUUID(testUserID), name,
	).Scan(&count); err != nil {
		t.Fatalf("count pats named %q: %v", name, err)
	}
	return count
}

func TestDesktopSessionLink_HappyPath(t *testing.T) {
	cleanupDesktopSessionPATs(t)

	profile, device := "happy-path", "MacBook Pro"
	w := httptest.NewRecorder()
	testHandler.LinkDesktopSession(w, desktopSessionLinkRequest(DesktopSessionLinkRequest{
		ProfileName: profile,
		DeviceName:  device,
	}))
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", w.Code, w.Body.String())
	}
	if got := w.Header().Get("Cache-Control"); got != "no-store" {
		t.Fatalf("expected Cache-Control no-store, got %q", got)
	}
	if got := w.Header().Get("Pragma"); got != "no-cache" {
		t.Fatalf("expected Pragma no-cache, got %q", got)
	}

	resp := decodeDesktopSessionLink(t, w)
	if resp.User.ID != testUserID {
		t.Fatalf("expected user id %q, got %q", testUserID, resp.User.ID)
	}
	if resp.User.Email != handlerTestEmail {
		t.Fatalf("expected email %q, got %q", handlerTestEmail, resp.User.Email)
	}
	if resp.User.Name == "" {
		t.Fatal("expected a non-empty user name")
	}
	if len(resp.Workspaces) == 0 {
		t.Fatal("expected at least one workspace")
	}
	if resp.DefaultWorkspaceID != resp.Workspaces[0].ID {
		t.Fatalf("default workspace %q should be the first workspace %q", resp.DefaultWorkspaceID, resp.Workspaces[0].ID)
	}
	if !strings.HasPrefix(resp.Token.Token, "mul_") {
		t.Fatalf("expected mul_ token, got %q", resp.Token.Token)
	}
	if resp.Token.ExpiresAt == nil {
		t.Fatal("expected expires_at")
	}
	expiry, err := time.Parse(time.RFC3339, *resp.Token.ExpiresAt)
	if err != nil {
		t.Fatalf("parse expires_at %q: %v", *resp.Token.ExpiresAt, err)
	}
	wantExpiry := time.Now().Add(90 * 24 * time.Hour)
	if expiry.Before(wantExpiry.Add(-time.Hour)) || expiry.After(wantExpiry.Add(time.Hour)) {
		t.Fatalf("expected expiry near %v, got %v", wantExpiry, expiry)
	}

	canonical := desktopSessionPATName(profile, device)
	if resp.Token.Name != canonical {
		t.Fatalf("expected token name %q, got %q", canonical, resp.Token.Name)
	}
	var name string
	if err := testPool.QueryRow(context.Background(),
		`SELECT name FROM personal_access_token WHERE id = $1 AND user_id = $2 AND revoked = FALSE`,
		parseUUID(resp.Token.ID), parseUUID(testUserID),
	).Scan(&name); err != nil {
		t.Fatalf("expected an active PAT row: %v", err)
	}
	if name != canonical {
		t.Fatalf("expected DB name %q, got %q", canonical, name)
	}
}

func TestDesktopSessionLink_RotatesSameProfileAndDevice(t *testing.T) {
	cleanupDesktopSessionPATs(t)
	cache := installRecordingPATCache(t)

	profile, device := "rotation", "Workstation"
	body := DesktopSessionLinkRequest{ProfileName: profile, DeviceName: device}

	w1 := httptest.NewRecorder()
	testHandler.LinkDesktopSession(w1, desktopSessionLinkRequest(body))
	if w1.Code != http.StatusOK {
		t.Fatalf("first link: expected 200, got %d: %s", w1.Code, w1.Body.String())
	}
	first := decodeDesktopSessionLink(t, w1)

	w2 := httptest.NewRecorder()
	testHandler.LinkDesktopSession(w2, desktopSessionLinkRequest(body))
	if w2.Code != http.StatusOK {
		t.Fatalf("second link: expected 200, got %d: %s", w2.Code, w2.Body.String())
	}
	second := decodeDesktopSessionLink(t, w2)

	if first.Token.Token == second.Token.Token {
		t.Fatal("rotation must mint a fresh raw token")
	}
	if !desktopPATRevoked(t, first.Token.ID) {
		t.Fatalf("first PAT %s should be revoked after rotation", first.Token.ID)
	}
	if desktopPATRevoked(t, second.Token.ID) {
		t.Fatalf("second PAT %s must stay active", second.Token.ID)
	}

	canonical := desktopSessionPATName(profile, device)
	if got := countActiveDesktopPATs(t, canonical); got != 1 {
		t.Fatalf("expected exactly 1 active PAT named %q, got %d", canonical, got)
	}
	if !cache.invalidated(auth.HashToken(first.Token.Token)) {
		t.Fatal("rotated-out PAT hash was not invalidated in the PAT cache")
	}
}

func TestDesktopSessionLink_DifferentNamesDoNotRotateEachOther(t *testing.T) {
	cleanupDesktopSessionPATs(t)

	first := DesktopSessionLinkResponse{}
	w := httptest.NewRecorder()
	testHandler.LinkDesktopSession(w, desktopSessionLinkRequest(DesktopSessionLinkRequest{
		ProfileName: "distinct-a", DeviceName: "Laptop",
	}))
	if w.Code != http.StatusOK {
		t.Fatalf("first link: expected 200, got %d: %s", w.Code, w.Body.String())
	}
	first = decodeDesktopSessionLink(t, w)

	for _, body := range []DesktopSessionLinkRequest{
		{ProfileName: "distinct-b", DeviceName: "Laptop"},
		{ProfileName: "distinct-a", DeviceName: "Desktop"},
	} {
		w = httptest.NewRecorder()
		testHandler.LinkDesktopSession(w, desktopSessionLinkRequest(body))
		if w.Code != http.StatusOK {
			t.Fatalf("link %+v: expected 200, got %d: %s", body, w.Code, w.Body.String())
		}
	}

	if desktopPATRevoked(t, first.Token.ID) {
		t.Fatal("a different profile/device must not revoke another session's PAT")
	}
	for _, body := range []DesktopSessionLinkRequest{
		{ProfileName: "distinct-a", DeviceName: "Laptop"},
		{ProfileName: "distinct-b", DeviceName: "Laptop"},
		{ProfileName: "distinct-a", DeviceName: "Desktop"},
	} {
		canonical := desktopSessionPATName(body.ProfileName, body.DeviceName)
		if got := countActiveDesktopPATs(t, canonical); got != 1 {
			t.Fatalf("expected 1 active PAT named %q, got %d", canonical, got)
		}
	}
}

func TestDesktopSessionLink_SecurityRejections(t *testing.T) {
	cleanupDesktopSessionPATs(t)

	valid := DesktopSessionLinkRequest{ProfileName: "guard", DeviceName: "Laptop"}

	tests := []struct {
		name   string
		body   any
		mutate func(*http.Request)
		want   int
	}{
		{
			name:   "task token actor",
			body:   valid,
			mutate: func(r *http.Request) { r.Header.Set("X-Actor-Source", "task_token") },
			want:   http.StatusForbidden,
		},
		{
			name:   "agent id header",
			body:   valid,
			mutate: func(r *http.Request) { r.Header.Set("X-Agent-ID", "agent-123") },
			want:   http.StatusForbidden,
		},
		{
			name:   "mul bearer",
			body:   valid,
			mutate: func(r *http.Request) { r.Header.Set("Authorization", "Bearer mul_sometoken") },
			want:   http.StatusForbidden,
		},
		{
			name:   "mat bearer",
			body:   valid,
			mutate: func(r *http.Request) { r.Header.Set("Authorization", "Bearer mat_sometoken") },
			want:   http.StatusForbidden,
		},
		{
			name:   "missing user",
			body:   valid,
			mutate: func(r *http.Request) { r.Header.Del("X-User-ID") },
			want:   http.StatusUnauthorized,
		},
		{
			name: "path traversal profile",
			body: DesktopSessionLinkRequest{ProfileName: "../evil"},
			want: http.StatusBadRequest,
		},
		{
			name: "space in profile",
			body: DesktopSessionLinkRequest{ProfileName: "has space"},
			want: http.StatusBadRequest,
		},
		{
			name: "control char in device",
			body: DesktopSessionLinkRequest{ProfileName: "guard", DeviceName: "Mac\x00Book"},
			want: http.StatusBadRequest,
		},
		{
			name: "delete control char in device",
			body: DesktopSessionLinkRequest{ProfileName: "guard", DeviceName: "Mac\x7fBook"},
			want: http.StatusBadRequest,
		},
		{
			name: "zero expires days",
			body: DesktopSessionLinkRequest{ProfileName: "guard", ExpiresInDays: intPtr(0)},
			want: http.StatusBadRequest,
		},
		{
			name: "too many expires days",
			body: DesktopSessionLinkRequest{ProfileName: "guard", ExpiresInDays: intPtr(366)},
			want: http.StatusBadRequest,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			req := desktopSessionLinkRequest(tt.body)
			if tt.mutate != nil {
				tt.mutate(req)
			}
			w := httptest.NewRecorder()
			testHandler.LinkDesktopSession(w, req)
			if w.Code != tt.want {
				t.Fatalf("expected %d, got %d: %s", tt.want, w.Code, w.Body.String())
			}
			if w.Header().Get("Cache-Control") != "no-store" {
				t.Fatal("rejections must still be non-cacheable")
			}
		})
	}
}

func TestDesktopSessionLink_RealAuthMiddleware(t *testing.T) {
	cleanupDesktopSessionPATs(t)

	next := middleware.Auth(testHandler.Queries, nil, nil)(http.HandlerFunc(testHandler.LinkDesktopSession))

	session, err := jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.MapClaims{
		"sub":   testUserID,
		"email": handlerTestEmail,
		"exp":   time.Now().Add(time.Hour).Unix(),
	}).SignedString(auth.JWTSecret())
	if err != nil {
		t.Fatalf("sign session: %v", err)
	}

	cookieRecorder := httptest.NewRecorder()
	if err := auth.SetAuthCookies(cookieRecorder, session); err != nil {
		t.Fatalf("set auth cookies: %v", err)
	}
	csrfValue := ""
	for _, c := range cookieRecorder.Result().Cookies() {
		if c.Name == auth.SessionCSRFCookieName {
			csrfValue = c.Value
		}
	}
	if csrfValue == "" {
		// Fall back to the token-bound cookie for sessions without sid.
		for _, c := range cookieRecorder.Result().Cookies() {
			if c.Name == auth.CSRFCookieName {
				csrfValue = c.Value
			}
		}
	}
	if csrfValue == "" {
		t.Fatal("expected a CSRF cookie")
	}

	newCookieRequest := func() *http.Request {
		req := httptest.NewRequest(http.MethodPost, "/api/desktop/session-link",
			strings.NewReader(`{"profile_name":"middleware","device_name":"Browser"}`))
		req.Header.Set("Content-Type", "application/json")
		req.AddCookie(&http.Cookie{Name: auth.AuthCookieName, Value: session})
		return req
	}

	t.Run("cookie with csrf", func(t *testing.T) {
		req := newCookieRequest()
		req.Header.Set(auth.CSRFHeaderName, csrfValue)
		w := httptest.NewRecorder()
		next.ServeHTTP(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("expected 200, got %d: %s", w.Code, w.Body.String())
		}
	})

	t.Run("cookie without csrf", func(t *testing.T) {
		w := httptest.NewRecorder()
		next.ServeHTTP(w, newCookieRequest())
		if w.Code != http.StatusForbidden {
			t.Fatalf("expected 403, got %d: %s", w.Code, w.Body.String())
		}
	})

	t.Run("bearer pat", func(t *testing.T) {
		raw, _ := insertTestPAT(t, time.Now().Add(24*time.Hour))
		req := httptest.NewRequest(http.MethodPost, "/api/desktop/session-link",
			strings.NewReader(`{"profile_name":"middleware","device_name":"Browser"}`))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+raw)
		w := httptest.NewRecorder()
		next.ServeHTTP(w, req)
		if w.Code != http.StatusForbidden {
			t.Fatalf("expected 403 for PAT-authenticated request, got %d: %s", w.Code, w.Body.String())
		}
	})
}

func TestDesktopSessionUnlink(t *testing.T) {
	cleanupDesktopSessionPATs(t)

	link := func(profile, device string) DesktopSessionLinkResponse {
		t.Helper()
		w := httptest.NewRecorder()
		testHandler.LinkDesktopSession(w, desktopSessionLinkRequest(DesktopSessionLinkRequest{
			ProfileName: profile,
			DeviceName:  device,
		}))
		if w.Code != http.StatusOK {
			t.Fatalf("link %s/%s: expected 200, got %d: %s", profile, device, w.Code, w.Body.String())
		}
		return decodeDesktopSessionLink(t, w)
	}

	first := link("unlink-a", "Dev1")
	second := link("unlink-a", "Dev2")
	// A PAT with an unrelated name must survive name- and id-based unlinks.
	_, unrelated := insertTestPAT(t, time.Now().Add(24*time.Hour))

	w := httptest.NewRecorder()
	testHandler.UnlinkDesktopSession(w, desktopSessionUnlinkRequest(DesktopSessionUnlinkRequest{
		ProfileName: "unlink-a",
		DeviceName:  "Dev1",
	}))
	if w.Code != http.StatusOK {
		t.Fatalf("unlink by name: expected 200, got %d: %s", w.Code, w.Body.String())
	}
	if resp := decodeDesktopSessionUnlink(t, w); resp.RevokedCount != 1 {
		t.Fatalf("expected revoked_count 1, got %d", resp.RevokedCount)
	}
	if !desktopPATRevoked(t, first.Token.ID) {
		t.Fatal("named unlink must revoke the matching PAT")
	}
	if desktopPATRevoked(t, second.Token.ID) {
		t.Fatal("named unlink must leave a different device's PAT active")
	}
	if desktopPATRevoked(t, unrelated) {
		t.Fatal("named unlink must leave unrelated PATs active")
	}

	w = httptest.NewRecorder()
	testHandler.UnlinkDesktopSession(w, desktopSessionUnlinkRequest(DesktopSessionUnlinkRequest{
		ProfileName: "unlink-a",
		DeviceName:  "Dev1",
	}))
	if w.Code != http.StatusOK {
		t.Fatalf("second unlink: expected 200, got %d: %s", w.Code, w.Body.String())
	}
	if resp := decodeDesktopSessionUnlink(t, w); resp.RevokedCount != 0 {
		t.Fatalf("second unlink should be idempotent, got revoked_count %d", resp.RevokedCount)
	}

	byID := link("unlink-b", "Dev3")
	w = httptest.NewRecorder()
	testHandler.UnlinkDesktopSession(w, desktopSessionUnlinkRequest(DesktopSessionUnlinkRequest{
		TokenID:     byID.Token.ID,
		ProfileName: "unlink-other",
		DeviceName:  "Dev4",
	}))
	if w.Code != http.StatusOK {
		t.Fatalf("unlink by token id: expected 200, got %d: %s", w.Code, w.Body.String())
	}
	if resp := decodeDesktopSessionUnlink(t, w); resp.RevokedCount != 1 {
		t.Fatalf("expected revoked_count 1, got %d", resp.RevokedCount)
	}
	if !desktopPATRevoked(t, byID.Token.ID) {
		t.Fatal("token-id unlink must revoke that PAT")
	}
	if desktopPATRevoked(t, second.Token.ID) {
		t.Fatal("token-id unlink must leave other PATs active")
	}
	if desktopPATRevoked(t, unrelated) {
		t.Fatal("token-id unlink must leave unrelated PATs active")
	}

	// A malformed token id is caller error, not a silent no-op.
	w = httptest.NewRecorder()
	testHandler.UnlinkDesktopSession(w, desktopSessionUnlinkRequest(DesktopSessionUnlinkRequest{
		TokenID:     "not-a-uuid",
		ProfileName: "unlink-a",
	}))
	if w.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for bad token id, got %d: %s", w.Code, w.Body.String())
	}
	// The rejected request must not have revoked anything.
	if desktopPATRevoked(t, second.Token.ID) {
		t.Fatal("a rejected unlink must not revoke the named PAT")
	}
}

func TestDesktopSessionUnlink_RejectsMachineCredentials(t *testing.T) {
	cleanupDesktopSessionPATs(t)

	req := desktopSessionUnlinkRequest(DesktopSessionUnlinkRequest{ProfileName: "guard"})
	req.Header.Set("X-Actor-Source", "task_token")
	w := httptest.NewRecorder()
	testHandler.UnlinkDesktopSession(w, req)
	if w.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for machine credential, got %d: %s", w.Code, w.Body.String())
	}
	if w.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("rejections must be non-cacheable")
	}
}
