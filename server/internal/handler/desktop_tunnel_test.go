package handler

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/multica-ai/multica/server/internal/auth"
	"github.com/multica-ai/multica/server/internal/middleware"
	"github.com/multica-ai/multica/server/internal/service/aigateway"
	"github.com/multica-ai/multica/server/internal/service/tunnel"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

type mockTunnelControlPlane struct {
	mu                sync.Mutex
	deletedNames      []string
	deletedIDs        []string
	createInputs      []tunnel.CreatePreAuthKeyInput
	nextKeySeq        int
	deleteByNameErr   error
	deleteByIDErr     error
	createPreAuthErr  error
	returnDeletedByID map[string][]string
}

func (m *mockTunnelControlPlane) CreatePreAuthKey(_ context.Context, input tunnel.CreatePreAuthKeyInput) (tunnel.PreAuthKey, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.createPreAuthErr != nil {
		return tunnel.PreAuthKey{}, m.createPreAuthErr
	}
	m.createInputs = append(m.createInputs, input)
	m.nextKeySeq++
	return tunnel.PreAuthKey{
		ID:         fmt.Sprintf("key-%d", m.nextKeySeq),
		Key:        fmt.Sprintf("hskey-one-time-%d", m.nextKeySeq),
		Expiration: input.Expiration.UTC(),
	}, nil
}

func (m *mockTunnelControlPlane) DeleteNodesByName(_ context.Context, hostname string) ([]string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.deleteByNameErr != nil {
		return nil, m.deleteByNameErr
	}
	m.deletedNames = append(m.deletedNames, hostname)
	if m.returnDeletedByID != nil {
		return append([]string(nil), m.returnDeletedByID[hostname]...), nil
	}
	return nil, nil
}

func (m *mockTunnelControlPlane) DeleteNodeByID(_ context.Context, nodeID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.deleteByIDErr != nil {
		return m.deleteByIDErr
	}
	m.deletedIDs = append(m.deletedIDs, nodeID)
	return nil
}

func (m *mockTunnelControlPlane) snapshotDeletedNames() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]string(nil), m.deletedNames...)
}

func (m *mockTunnelControlPlane) snapshotCreateInputs() []tunnel.CreatePreAuthKeyInput {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]tunnel.CreatePreAuthKeyInput(nil), m.createInputs...)
}

func buildDesktopTunnelTestRouter(h *Handler) chi.Router {
	r := chi.NewRouter()
	r.Get("/api/desktop/tunnel-info", h.GetDesktopTunnelInfo)
	r.Group(func(r chi.Router) {
		r.Use(middleware.Auth(h.Queries, h.PATCache, nil))
		r.With(RequireHumanActor).Post("/api/desktop/session-unlink", h.UnlinkDesktopSession)
		r.With(RequireHumanActor).Post("/api/desktop/tunnel-enroll", h.EnrollDesktopTunnel)
		r.With(RequireHumanActor).Post("/api/desktop/tunnel-revoke", h.RevokeDesktopTunnel)
		r.Route("/api/admin/desktop-tunnel", func(r chi.Router) {
			r.Use(RequireHumanActor)
			r.Delete("/users/{userId}", h.AdminRevokeDesktopTunnelUser)
		})
	})
	return r
}

func withDesktopTunnelService(t *testing.T, tunnelCfg tunnel.Config, client tunnel.ControlPlaneClient, aiAdminEmails []string) (*Handler, chi.Router) {
	t.Helper()
	h := *testHandler
	h.PATCache = nil
	h.DesktopTunnel = tunnel.NewService(tunnelCfg, client)
	h.AIGateway = aigateway.NewService(aigateway.Config{
		AdminEmails: aiAdminEmails,
	})
	return &h, buildDesktopTunnelTestRouter(&h)
}

func newDesktopTunnelTestUserAndPAT(t *testing.T, namePrefix string) (userID, email, patID, rawPAT string) {
	t.Helper()
	email = fmt.Sprintf("%s-%s@example.test", namePrefix, uuid.NewString()[:8])
	userID = dbfx.User(t, namePrefix, email)
	t.Cleanup(func() {
		_, _ = testPool.Exec(context.Background(), `DELETE FROM desktop_tunnel_node WHERE user_id = $1`, parseUUID(userID))
		_, _ = testPool.Exec(context.Background(), `DELETE FROM personal_access_token WHERE user_id = $1`, parseUUID(userID))
	})

	var err error
	rawPAT, err = auth.GeneratePATToken()
	if err != nil {
		t.Fatalf("generate PAT: %v", err)
	}
	pat, err := testHandler.Queries.CreatePersonalAccessToken(context.Background(), db.CreatePersonalAccessTokenParams{
		UserID:      parseUUID(userID),
		Name:        desktopSessionPATName(desktopSessionDefaultProfile, "Laptop"),
		TokenHash:   auth.HashToken(rawPAT),
		TokenPrefix: rawPAT[:12],
		ExpiresAt:   pgtype.Timestamptz{Time: time.Now().Add(24 * time.Hour), Valid: true},
	})
	if err != nil {
		t.Fatalf("create PAT: %v", err)
	}
	return userID, email, uuidToString(pat.ID), rawPAT
}

func sampleDesktopTunnelConfig() tunnel.Config {
	return tunnel.Config{
		Enabled:           true,
		HeadscaleURL:      "https://hs.example.com:9443",
		HeadscaleAPIKey:   "never-exposed-secret",
		HeadscaleUser:     "1",
		ClientTag:         tunnel.DefaultClientTag,
		CanonicalHost:     "bayclaw.example.com",
		LANAddr:           "10.0.0.10:13000",
		ServerTailnetAddr: "100.64.0.2:13000",
		BootstrapURL:      "https://auth.example.com:9443",
		PreAuthTTLSeconds: 300,
	}
}

func TestDesktopTunnel_PublicInfoAndDisabledEnroll503(t *testing.T) {
	if testPool == nil {
		t.Skip("database not available")
	}

	_, _, _, rawPAT := newDesktopTunnelTestUserAndPAT(t, "tunnel-disabled")

	// Disabled tunnel: /api/desktop/tunnel-info returns 200 enabled=false; enroll returns 503.
	_, disabledRouter := withDesktopTunnelService(t, tunnel.Config{Enabled: false}, nil, nil)

	infoRec := doBearerRequest(disabledRouter, http.MethodGet, "/api/desktop/tunnel-info", "", nil)
	if infoRec.Code != http.StatusOK {
		t.Fatalf("disabled tunnel-info status = %d, want 200: %s", infoRec.Code, infoRec.Body.String())
	}
	if got := infoRec.Header().Get("Cache-Control"); got != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", got)
	}
	var disabledInfo DesktopTunnelInfoResponse
	if err := json.Unmarshal(infoRec.Body.Bytes(), &disabledInfo); err != nil {
		t.Fatalf("decode disabled tunnel-info: %v", err)
	}
	if disabledInfo != (DesktopTunnelInfoResponse{}) {
		t.Fatalf("expected all-empty disabled info, got %+v", disabledInfo)
	}

	enrollRec := doBearerRequest(disabledRouter, http.MethodPost, "/api/desktop/tunnel-enroll", rawPAT, map[string]any{
		"device_key":  "dev-disabled-1",
		"device_name": "Test Mac",
	})
	if enrollRec.Code != http.StatusServiceUnavailable {
		t.Fatalf("disabled tunnel-enroll status = %d, want 503: %s", enrollRec.Code, enrollRec.Body.String())
	}
	var errEnv desktopTunnelErrorEnvelope
	if err := json.Unmarshal(enrollRec.Body.Bytes(), &errEnv); err != nil {
		t.Fatalf("decode error envelope: %v", err)
	}
	if errEnv.Error.Code != "tunnel_disabled" {
		t.Fatalf("error.code = %q, want tunnel_disabled", errEnv.Error.Code)
	}

	// Enabled tunnel: /api/desktop/tunnel-info returns non-secret topology only.
	mockCP := &mockTunnelControlPlane{}
	_, enabledRouter := withDesktopTunnelService(t, sampleDesktopTunnelConfig(), mockCP, nil)
	enabledInfoRec := doBearerRequest(enabledRouter, http.MethodGet, "/api/desktop/tunnel-info", "", nil)
	if enabledInfoRec.Code != http.StatusOK {
		t.Fatalf("enabled tunnel-info status = %d, want 200: %s", enabledInfoRec.Code, enabledInfoRec.Body.String())
	}
	if strings.Contains(enabledInfoRec.Body.String(), "never-exposed-secret") {
		t.Fatal("tunnel-info leaked headscale api key")
	}
	var enabledInfo DesktopTunnelInfoResponse
	if err := json.Unmarshal(enabledInfoRec.Body.Bytes(), &enabledInfo); err != nil {
		t.Fatalf("decode enabled tunnel-info: %v", err)
	}
	wantInfo := DesktopTunnelInfoResponse{
		Enabled:          true,
		CanonicalHost:    "bayclaw.example.com",
		LANAddr:          "10.0.0.10:13000",
		BootstrapAuthURL: "https://auth.example.com:9443",
	}
	if enabledInfo != wantInfo {
		t.Fatalf("enabled info = %+v, want %+v", enabledInfo, wantInfo)
	}
}

func TestDesktopTunnel_EnrollAndReinstallIdempotency(t *testing.T) {
	if testPool == nil {
		t.Skip("database not available")
	}

	userID, _, patID, rawPAT := newDesktopTunnelTestUserAndPAT(t, "tunnel-enroll")
	mockCP := &mockTunnelControlPlane{}
	_, router := withDesktopTunnelService(t, sampleDesktopTunnelConfig(), mockCP, nil)

	const deviceKey = "device-stable-key-01"
	wantHostname := tunnel.DeterministicNodeName(userID, deviceKey)

	// First enroll.
	rec1 := doBearerRequest(router, http.MethodPost, "/api/desktop/tunnel-enroll", rawPAT, map[string]any{
		"device_key":  deviceKey,
		"device_name": "Work Laptop",
		"pat_id":      patID,
	})
	if rec1.Code != http.StatusOK {
		t.Fatalf("first enroll status = %d, want 200: %s", rec1.Code, rec1.Body.String())
	}
	if got := rec1.Header().Get("Cache-Control"); got != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", got)
	}
	var resp1 DesktopTunnelEnrollResponse
	if err := json.Unmarshal(rec1.Body.Bytes(), &resp1); err != nil {
		t.Fatalf("decode first enroll: %v", err)
	}
	if !resp1.Enabled || resp1.ControlURL != "https://hs.example.com:9443" || resp1.PreAuthKey != "hskey-one-time-1" ||
		resp1.Hostname != wantHostname || resp1.CanonicalHost != "bayclaw.example.com" ||
		resp1.LANAddr != "10.0.0.10:13000" || resp1.TailnetAddr != "100.64.0.2:13000" {
		t.Fatalf("unexpected enroll response: %+v", resp1)
	}
	if _, err := time.Parse(time.RFC3339, resp1.ExpiresAt); err != nil {
		t.Fatalf("invalid expiresAt %q: %v", resp1.ExpiresAt, err)
	}

	// Second enroll for the same (user, device_key) simulating reinstall:
	// must clean up stale Headscale node, issue a fresh one-time key, and
	// leave exactly one active DB record without unique-index violation.
	rec2 := doBearerRequest(router, http.MethodPost, "/api/desktop/tunnel-enroll", rawPAT, map[string]any{
		"device_key":  deviceKey,
		"device_name": "Work Laptop Reinstalled",
		"pat_id":      patID,
	})
	if rec2.Code != http.StatusOK {
		t.Fatalf("re-enroll status = %d, want 200: %s", rec2.Code, rec2.Body.String())
	}
	var resp2 DesktopTunnelEnrollResponse
	if err := json.Unmarshal(rec2.Body.Bytes(), &resp2); err != nil {
		t.Fatalf("decode second enroll: %v", err)
	}
	if resp2.PreAuthKey != "hskey-one-time-2" || resp2.Hostname != wantHostname {
		t.Fatalf("unexpected re-enroll response: %+v", resp2)
	}

	// Headscale DeleteNodesByName called before each enroll.
	if got := mockCP.snapshotDeletedNames(); !reflect.DeepEqual(got, []string{wantHostname, wantHostname}) {
		t.Fatalf("deleted hostnames = %v, want [%s %s]", got, wantHostname, wantHostname)
	}
	inputs := mockCP.snapshotCreateInputs()
	if len(inputs) != 2 || inputs[0].Reusable || inputs[0].Ephemeral || !reflect.DeepEqual(inputs[0].ACLTags, []string{tunnel.DefaultClientTag}) {
		t.Fatalf("unexpected CreatePreAuthKey inputs: %+v", inputs)
	}

	// DB must contain 1 active row and 1 revoked row for this user+device.
	activeNodes, err := testHandler.Queries.ListActiveDesktopTunnelNodesByUser(context.Background(), parseUUID(userID))
	if err != nil {
		t.Fatalf("list active nodes: %v", err)
	}
	if len(activeNodes) != 1 || activeNodes[0].DeviceName != "Work Laptop Reinstalled" {
		t.Fatalf("expected 1 active reinstalled node, got %+v", activeNodes)
	}
	var totalRows int
	if err := testPool.QueryRow(context.Background(), `SELECT count(*) FROM desktop_tunnel_node WHERE user_id = $1 AND device_key = $2`, parseUUID(userID), deviceKey).Scan(&totalRows); err != nil {
		t.Fatalf("count total rows: %v", err)
	}
	if totalRows != 2 {
		t.Fatalf("expected 2 total rows (1 revoked + 1 active), got %d", totalRows)
	}
}

func TestDesktopTunnel_RejectsMachineTaskToken(t *testing.T) {
	if testPool == nil {
		t.Skip("database not available")
	}

	agentID := dbfx.Agent(t, "tunnel-mat-agent", testRuntimeID)
	taskID := dbfx.Task(t, agentID, testutil.Cols{"runtime_id": testRuntimeID})
	matToken := "mat_" + uuid.NewString()
	dbfx.Insert(t, "task_token", testutil.Cols{
		"token_hash":   auth.HashToken(matToken),
		"task_id":      taskID,
		"agent_id":     agentID,
		"workspace_id": testWorkspaceID,
		"user_id":      testUserID,
		"expires_at":   time.Now().Add(time.Hour),
	})

	mockCP := &mockTunnelControlPlane{}
	_, router := withDesktopTunnelService(t, sampleDesktopTunnelConfig(), mockCP, []string{handlerTestEmail})

	cases := []struct {
		method string
		path   string
		body   any
	}{
		{http.MethodPost, "/api/desktop/tunnel-enroll", map[string]any{"device_key": "dev-mat-1"}},
		{http.MethodPost, "/api/desktop/tunnel-revoke", map[string]any{"device_key": "dev-mat-1"}},
		{http.MethodDelete, "/api/admin/desktop-tunnel/users/" + testUserID, nil},
	}
	for _, tc := range cases {
		rec := doBearerRequest(router, tc.method, tc.path, matToken, tc.body)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("mat_ token %s %s: status = %d, want 403: %s", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}
}

func TestDesktopTunnel_PilotEmailAllowlist(t *testing.T) {
	if testPool == nil {
		t.Skip("database not available")
	}

	_, allowedEmail, _, allowedPAT := newDesktopTunnelTestUserAndPAT(t, "tunnel-pilot-ok")
	_, blockedEmail, _, blockedPAT := newDesktopTunnelTestUserAndPAT(t, "tunnel-pilot-no")

	cfg := sampleDesktopTunnelConfig()
	cfg.AllowedEmails = []string{strings.ToUpper(allowedEmail)}
	mockCP := &mockTunnelControlPlane{}
	_, router := withDesktopTunnelService(t, cfg, mockCP, nil)

	// Non-allowlisted user -> 403 tunnel_not_allowed, Headscale never called.
	blockedRec := doBearerRequest(router, http.MethodPost, "/api/desktop/tunnel-enroll", blockedPAT, map[string]any{
		"device_key": "dev-blocked-1",
	})
	if blockedRec.Code != http.StatusForbidden {
		t.Fatalf("blocked email %s status = %d, want 403: %s", blockedEmail, blockedRec.Code, blockedRec.Body.String())
	}
	var errEnv desktopTunnelErrorEnvelope
	_ = json.Unmarshal(blockedRec.Body.Bytes(), &errEnv)
	if errEnv.Error.Code != "tunnel_not_allowed" {
		t.Fatalf("error.code = %q, want tunnel_not_allowed", errEnv.Error.Code)
	}
	if len(mockCP.snapshotCreateInputs()) != 0 {
		t.Fatal("control plane should not be called for blocked email")
	}

	// Allowlisted user -> 200 OK.
	okRec := doBearerRequest(router, http.MethodPost, "/api/desktop/tunnel-enroll", allowedPAT, map[string]any{
		"device_key": "dev-allowed-1",
	})
	if okRec.Code != http.StatusOK {
		t.Fatalf("allowed email %s status = %d, want 200: %s", allowedEmail, okRec.Code, okRec.Body.String())
	}
}

func TestDesktopTunnel_UserSelfRevokeSingleAndAll(t *testing.T) {
	if testPool == nil {
		t.Skip("database not available")
	}

	userID, _, _, rawPAT := newDesktopTunnelTestUserAndPAT(t, "tunnel-self-revoke")
	mockCP := &mockTunnelControlPlane{}
	_, router := withDesktopTunnelService(t, sampleDesktopTunnelConfig(), mockCP, nil)

	for _, dk := range []string{"dev-one", "dev-two", "dev-three"} {
		rec := doBearerRequest(router, http.MethodPost, "/api/desktop/tunnel-enroll", rawPAT, map[string]any{
			"device_key": dk,
		})
		if rec.Code != http.StatusOK {
			t.Fatalf("enroll %s failed: %d %s", dk, rec.Code, rec.Body.String())
		}
	}

	// Revoke single device.
	singleRec := doBearerRequest(router, http.MethodPost, "/api/desktop/tunnel-revoke", rawPAT, map[string]any{
		"device_key": "dev-one",
	})
	if singleRec.Code != http.StatusOK {
		t.Fatalf("single revoke status = %d, want 200: %s", singleRec.Code, singleRec.Body.String())
	}
	var singleResp DesktopTunnelRevokeResponse
	_ = json.Unmarshal(singleRec.Body.Bytes(), &singleResp)
	if singleResp.RevokedCount != 1 {
		t.Fatalf("single revoke count = %d, want 1", singleResp.RevokedCount)
	}

	activeAfterSingle, err := testHandler.Queries.ListActiveDesktopTunnelNodesByUser(context.Background(), parseUUID(userID))
	if err != nil {
		t.Fatalf("list active after single revoke: %v", err)
	}
	if len(activeAfterSingle) != 2 {
		t.Fatalf("expected 2 remaining active devices, got %d", len(activeAfterSingle))
	}

	// Revoke all remaining devices with empty device_key.
	allRec := doBearerRequest(router, http.MethodPost, "/api/desktop/tunnel-revoke", rawPAT, map[string]any{})
	if allRec.Code != http.StatusOK {
		t.Fatalf("revoke-all status = %d, want 200: %s", allRec.Code, allRec.Body.String())
	}
	var allResp DesktopTunnelRevokeResponse
	_ = json.Unmarshal(allRec.Body.Bytes(), &allResp)
	if allResp.RevokedCount != 2 {
		t.Fatalf("revoke-all count = %d, want 2", allResp.RevokedCount)
	}

	activeAfterAll, err := testHandler.Queries.ListActiveDesktopTunnelNodesByUser(context.Background(), parseUUID(userID))
	if err != nil {
		t.Fatalf("list active after revoke-all: %v", err)
	}
	if len(activeAfterAll) != 0 {
		t.Fatalf("expected 0 active devices, got %d", len(activeAfterAll))
	}
}

func TestDesktopTunnel_AdminRevokeUserAndFailClosed(t *testing.T) {
	if testPool == nil {
		t.Skip("database not available")
	}

	_, adminEmail, _, adminPAT := newDesktopTunnelTestUserAndPAT(t, "tunnel-admin")
	targetUserID, _, _, targetPAT := newDesktopTunnelTestUserAndPAT(t, "tunnel-target")
	otherUserID, _, _, otherPAT := newDesktopTunnelTestUserAndPAT(t, "tunnel-other")

	// 1. Fail-closed 403 when AI_GATEWAY_ADMIN_EMAILS is empty.
	_, closedRouter := withDesktopTunnelService(t, sampleDesktopTunnelConfig(), &mockTunnelControlPlane{}, nil)
	closedRec := doBearerRequest(closedRouter, http.MethodDelete, "/api/admin/desktop-tunnel/users/"+targetUserID, adminPAT, nil)
	if closedRec.Code != http.StatusForbidden {
		t.Fatalf("empty admin emails status = %d, want 403: %s", closedRec.Code, closedRec.Body.String())
	}

	// 2. Configured admin can kick target user, non-admin gets 403.
	mockCP := &mockTunnelControlPlane{}
	_, router := withDesktopTunnelService(t, sampleDesktopTunnelConfig(), mockCP, []string{adminEmail})

	for _, tc := range []struct {
		pat string
		dk  string
	}{
		{targetPAT, "target-dev-a"},
		{targetPAT, "target-dev-b"},
		{otherPAT, "other-dev-a"},
	} {
		rec := doBearerRequest(router, http.MethodPost, "/api/desktop/tunnel-enroll", tc.pat, map[string]any{"device_key": tc.dk})
		if rec.Code != http.StatusOK {
			t.Fatalf("enroll %s failed: %d %s", tc.dk, rec.Code, rec.Body.String())
		}
	}

	// Non-admin caller -> 403.
	nonAdminRec := doBearerRequest(router, http.MethodDelete, "/api/admin/desktop-tunnel/users/"+targetUserID, otherPAT, nil)
	if nonAdminRec.Code != http.StatusForbidden {
		t.Fatalf("non-admin delete status = %d, want 403: %s", nonAdminRec.Code, nonAdminRec.Body.String())
	}

	// Invalid UUID -> 400.
	badUUIDRec := doBearerRequest(router, http.MethodDelete, "/api/admin/desktop-tunnel/users/not-a-uuid", adminPAT, nil)
	if badUUIDRec.Code != http.StatusBadRequest {
		t.Fatalf("invalid userId status = %d, want 400: %s", badUUIDRec.Code, badUUIDRec.Body.String())
	}

	// Admin kicks targetUserID.
	beforeDeletes := len(mockCP.snapshotDeletedNames())
	kickRec := doBearerRequest(router, http.MethodDelete, "/api/admin/desktop-tunnel/users/"+targetUserID, adminPAT, nil)
	if kickRec.Code != http.StatusOK {
		t.Fatalf("admin kick status = %d, want 200: %s", kickRec.Code, kickRec.Body.String())
	}
	var kickResp DesktopTunnelRevokeResponse
	_ = json.Unmarshal(kickRec.Body.Bytes(), &kickResp)
	if kickResp.RevokedCount != 2 {
		t.Fatalf("admin kick revoked_count = %d, want 2", kickResp.RevokedCount)
	}

	newDeletes := mockCP.snapshotDeletedNames()[beforeDeletes:]
	wantSet := map[string]bool{
		tunnel.DeterministicNodeName(targetUserID, "target-dev-a"): true,
		tunnel.DeterministicNodeName(targetUserID, "target-dev-b"): true,
	}
	if len(newDeletes) != 2 || !wantSet[newDeletes[0]] || !wantSet[newDeletes[1]] {
		t.Fatalf("unexpected headscale deletions on admin kick: %v", newDeletes)
	}

	targetActive, err := testHandler.Queries.ListActiveDesktopTunnelNodesByUser(context.Background(), parseUUID(targetUserID))
	if err != nil {
		t.Fatalf("list target active: %v", err)
	}
	if len(targetActive) != 0 {
		t.Fatalf("expected 0 active nodes for kicked user, got %d", len(targetActive))
	}

	otherActive, err := testHandler.Queries.ListActiveDesktopTunnelNodesByUser(context.Background(), parseUUID(otherUserID))
	if err != nil {
		t.Fatalf("list other active: %v", err)
	}
	if len(otherActive) != 1 {
		t.Fatalf("other user's active node should remain intact, got %d", len(otherActive))
	}
}

func TestDesktopTunnel_UnlinkDesktopSessionLinkageAndBestEffort(t *testing.T) {
	if testPool == nil {
		t.Skip("database not available")
	}

	// Case 1: Normal Headscale reachable -> unlink revokes PAT + cleans up Headscale node + marks DB revoked.
	userID1, _, patID1, rawPAT1 := newDesktopTunnelTestUserAndPAT(t, "tunnel-unlink-ok")
	mockCP1 := &mockTunnelControlPlane{}
	h1, router1 := withDesktopTunnelService(t, sampleDesktopTunnelConfig(), mockCP1, nil)

	const dk1 = "unlink-dev-1"
	enrollRec1 := doBearerRequest(router1, http.MethodPost, "/api/desktop/tunnel-enroll", rawPAT1, map[string]any{
		"device_key":  dk1,
		"device_name": "Laptop",
		"pat_id":      patID1,
	})
	if enrollRec1.Code != http.StatusOK {
		t.Fatalf("enroll failed: %d %s", enrollRec1.Code, enrollRec1.Body.String())
	}

	beforeDeletes := len(mockCP1.snapshotDeletedNames())
	// UnlinkDesktopSession requires an interactive browser session (JWT / X-User-ID without mul_ PAT).
	unlinkReq1 := httptest.NewRequest(http.MethodPost, "/api/desktop/session-unlink", strings.NewReader(fmt.Sprintf(`{"token_id":%q}`, patID1)))
	unlinkReq1.Header.Set("Content-Type", "application/json")
	unlinkReq1.Header.Set("X-User-ID", userID1)
	unlinkRec1 := httptest.NewRecorder()
	h1.UnlinkDesktopSession(unlinkRec1, unlinkReq1)
	if unlinkRec1.Code != http.StatusOK {
		t.Fatalf("unlink status = %d, want 200: %s", unlinkRec1.Code, unlinkRec1.Body.String())
	}
	var unlinkResp1 DesktopSessionUnlinkResponse
	_ = json.Unmarshal(unlinkRec1.Body.Bytes(), &unlinkResp1)
	if unlinkResp1.RevokedCount != 1 {
		t.Fatalf("unlink revoked_count = %d, want 1", unlinkResp1.RevokedCount)
	}

	wantHost1 := tunnel.DeterministicNodeName(userID1, dk1)
	if got := mockCP1.snapshotDeletedNames()[beforeDeletes:]; !reflect.DeepEqual(got, []string{wantHost1}) {
		t.Fatalf("expected Headscale delete for %s on unlink, got %v", wantHost1, got)
	}
	active1, err := testHandler.Queries.ListActiveDesktopTunnelNodesByUser(context.Background(), parseUUID(userID1))
	if err != nil {
		t.Fatalf("list active after unlink: %v", err)
	}
	if len(active1) != 0 {
		t.Fatalf("expected 0 active tunnel nodes after unlink, got %d", len(active1))
	}

	// Case 2: Headscale unreachable -> PAT revocation still succeeds 200 (best-effort cleanup).
	userID2, _, patID2, rawPAT2 := newDesktopTunnelTestUserAndPAT(t, "tunnel-unlink-down")
	mockCP2 := &mockTunnelControlPlane{}
	h2, router2 := withDesktopTunnelService(t, sampleDesktopTunnelConfig(), mockCP2, nil)

	enrollRec2 := doBearerRequest(router2, http.MethodPost, "/api/desktop/tunnel-enroll", rawPAT2, map[string]any{
		"device_key":  "unlink-dev-2",
		"device_name": "Laptop",
		"pat_id":      patID2,
	})
	if enrollRec2.Code != http.StatusOK {
		t.Fatalf("enroll2 failed: %d %s", enrollRec2.Code, enrollRec2.Body.String())
	}

	// Simulate Headscale outage before unlink.
	mockCP2.mu.Lock()
	mockCP2.deleteByNameErr = errors.New("headscale unreachable")
	mockCP2.mu.Unlock()

	unlinkReq2 := httptest.NewRequest(http.MethodPost, "/api/desktop/session-unlink", strings.NewReader(fmt.Sprintf(`{"token_id":%q}`, patID2)))
	unlinkReq2.Header.Set("Content-Type", "application/json")
	unlinkReq2.Header.Set("X-User-ID", userID2)
	unlinkRec2 := httptest.NewRecorder()
	h2.UnlinkDesktopSession(unlinkRec2, unlinkReq2)
	if unlinkRec2.Code != http.StatusOK {
		t.Fatalf("unlink during headscale outage status = %d, want 200: %s", unlinkRec2.Code, unlinkRec2.Body.String())
	}
	var unlinkResp2 DesktopSessionUnlinkResponse
	_ = json.Unmarshal(unlinkRec2.Body.Bytes(), &unlinkResp2)
	if unlinkResp2.RevokedCount != 1 {
		t.Fatalf("unlink2 revoked_count = %d, want 1", unlinkResp2.RevokedCount)
	}

	// DB tunnel row is still marked revoked even though Headscale call failed.
	active2, err := testHandler.Queries.ListActiveDesktopTunnelNodesByUser(context.Background(), parseUUID(userID2))
	if err != nil {
		t.Fatalf("list active2 after unlink: %v", err)
	}
	if len(active2) != 0 {
		t.Fatalf("expected 0 active tunnel nodes in DB after unlink, got %d", len(active2))
	}
}
