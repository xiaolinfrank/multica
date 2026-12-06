package handler

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/auth"
	"github.com/multica-ai/multica/server/internal/service/tunnel"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

const (
	desktopTunnelMaxDeviceKeyRunes   = 128
	desktopTunnelUnlinkDeleteTimeout = 5 * time.Second
)

type desktopTunnelErrorBody struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

type desktopTunnelErrorEnvelope struct {
	Error desktopTunnelErrorBody `json:"error"`
}

type DesktopTunnelInfoResponse struct {
	Enabled          bool   `json:"enabled"`
	CanonicalHost    string `json:"canonicalHost"`
	LANAddr          string `json:"lanAddr"`
	BootstrapAuthURL string `json:"bootstrapAuthUrl"`
}

type DesktopTunnelEnrollRequest struct {
	DeviceKey  string `json:"device_key"`
	DeviceName string `json:"device_name"`
	PATID      string `json:"pat_id,omitempty"`
}

type DesktopTunnelEnrollResponse struct {
	Enabled       bool   `json:"enabled"`
	ControlURL    string `json:"controlUrl"`
	PreAuthKey    string `json:"preAuthKey"`
	Hostname      string `json:"hostname"`
	CanonicalHost string `json:"canonicalHost"`
	LANAddr       string `json:"lanAddr"`
	TailnetAddr   string `json:"tailnetAddr"`
	ExpiresAt     string `json:"expiresAt"`
}

type DesktopTunnelRevokeRequest struct {
	DeviceKey string `json:"device_key"`
}

type DesktopTunnelRevokeResponse struct {
	RevokedCount int `json:"revoked_count"`
}

func writeDesktopTunnelError(w http.ResponseWriter, status int, code, message string) {
	writeJSON(w, status, desktopTunnelErrorEnvelope{
		Error: desktopTunnelErrorBody{
			Code:    code,
			Message: message,
		},
	})
}

func (h *Handler) desktopTunnelService() *tunnel.Service {
	if h.DesktopTunnel != nil {
		return h.DesktopTunnel
	}
	return tunnel.NewService(tunnel.Config{}, nil)
}

// requireDesktopTunnelUser enforces human browser sessions or device-level PATs
// (mul_), while refusing machine/task tokens (mat_ / X-Agent-ID / task_token).
func (h *Handler) requireDesktopTunnelUser(w http.ResponseWriter, r *http.Request) (pgtype.UUID, string, bool) {
	if isAIGatewayMachineActor(r) {
		writeDesktopTunnelError(w, http.StatusForbidden, "machine_token_not_allowed", humanActorOnlyMessage)
		return pgtype.UUID{}, "", false
	}
	userIDStr := requestUserID(r)
	if userIDStr == "" {
		writeDesktopTunnelError(w, http.StatusUnauthorized, "unauthorized", "user not authenticated")
		return pgtype.UUID{}, "", false
	}
	uid, err := pgUUIDFromString(userIDStr)
	if err != nil {
		writeDesktopTunnelError(w, http.StatusUnauthorized, "unauthorized", "invalid user identity")
		return pgtype.UUID{}, "", false
	}
	return uid, uuidToString(uid), true
}

func normalizeDesktopTunnelDeviceKey(raw string) (string, bool) {
	key := strings.TrimSpace(raw)
	n := utf8.RuneCountInString(key)
	if n < 1 || n > desktopTunnelMaxDeviceKeyRunes {
		return "", false
	}
	for _, r := range key {
		if r <= 0x1f || r == 0x7f {
			return "", false
		}
	}
	return key, true
}

// GetDesktopTunnelInfo exposes non-secret desktop tunnel topology discovery
// metadata without requiring authentication.
func (h *Handler) GetDesktopTunnelInfo(w http.ResponseWriter, r *http.Request) {
	setDesktopSessionNoStoreHeaders(w)
	svc := h.desktopTunnelService()
	if !svc.Config.Enabled {
		writeJSON(w, http.StatusOK, DesktopTunnelInfoResponse{
			Enabled:          false,
			CanonicalHost:    "",
			LANAddr:          "",
			BootstrapAuthURL: "",
		})
		return
	}

	writeJSON(w, http.StatusOK, DesktopTunnelInfoResponse{
		Enabled:          true,
		CanonicalHost:    svc.Config.CanonicalHost,
		LANAddr:          svc.Config.LANAddr,
		BootstrapAuthURL: svc.Config.BootstrapURL,
	})
}

// EnrollDesktopTunnel cleans up any prior Headscale node for the caller's
// device, issues a short-lived one-time PreAuthKey, and records the active
// device binding.
func (h *Handler) EnrollDesktopTunnel(w http.ResponseWriter, r *http.Request) {
	setDesktopSessionNoStoreHeaders(w)
	userUUID, userIDStr, ok := h.requireDesktopTunnelUser(w, r)
	if !ok {
		return
	}

	svc := h.desktopTunnelService()
	if !svc.Config.Enabled {
		writeDesktopTunnelError(w, http.StatusServiceUnavailable, "tunnel_disabled", "desktop tunnel is not enabled on this server")
		return
	}

	var req DesktopTunnelEnrollRequest
	if err := decodeDesktopSessionRequest(r, &req); err != nil {
		writeDesktopTunnelError(w, http.StatusBadRequest, "invalid_request", "invalid request body")
		return
	}

	deviceKey, ok := normalizeDesktopTunnelDeviceKey(req.DeviceKey)
	if !ok {
		writeDesktopTunnelError(w, http.StatusBadRequest, "invalid_device_key", "device_key must be 1 to 128 printable characters")
		return
	}
	deviceName, ok := normalizeDesktopDeviceName(req.DeviceName)
	if !ok {
		writeDesktopTunnelError(w, http.StatusBadRequest, "invalid_device_name", "invalid device_name")
		return
	}

	var patUUID pgtype.UUID
	if trimmedPAT := strings.TrimSpace(req.PATID); trimmedPAT != "" {
		parsed, err := pgUUIDFromString(trimmedPAT)
		if err != nil {
			writeDesktopTunnelError(w, http.StatusBadRequest, "invalid_pat_id", "invalid pat_id")
			return
		}
		patUUID = parsed
	} else if token, hasBearer := strings.CutPrefix(strings.TrimSpace(r.Header.Get("Authorization")), "Bearer "); hasBearer {
		token = strings.TrimSpace(token)
		if strings.HasPrefix(token, "mul_") {
			if pat, err := h.Queries.GetPersonalAccessTokenByHash(r.Context(), auth.HashToken(token)); err == nil && pat.UserID == userUUID {
				patUUID = pat.ID
			}
		}
	}

	ctx := r.Context()
	if len(svc.Config.AllowedEmails) > 0 {
		user, err := h.Queries.GetUser(ctx, userUUID)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				writeDesktopTunnelError(w, http.StatusForbidden, "tunnel_not_allowed", "desktop tunnel is not allowed for this account")
				return
			}
			slog.Error("desktop_tunnel: load user for allowlist check failed", "user_id", userIDStr, "error", err)
			writeDesktopTunnelError(w, http.StatusInternalServerError, "user_lookup_failed", "failed to verify tunnel access")
			return
		}
		if !svc.Config.IsEmailAllowed(user.Email) {
			writeDesktopTunnelError(w, http.StatusForbidden, "tunnel_not_allowed", "desktop tunnel is not allowed for this account")
			return
		}
	}

	if svc.Client == nil {
		writeDesktopTunnelError(w, http.StatusServiceUnavailable, "tunnel_not_configured", "desktop tunnel control plane is not configured")
		return
	}

	hostname := tunnel.DeterministicNodeName(userIDStr, deviceKey)
	if _, err := svc.Client.DeleteNodesByName(ctx, hostname); err != nil {
		slog.Error("desktop_tunnel: cleanup stale headscale nodes failed", "user_id", userIDStr, "hostname", hostname, "error", err)
		writeDesktopTunnelError(w, http.StatusBadGateway, "control_plane_error", "failed to prepare tunnel control plane")
		return
	}

	expiresAt := time.Now().UTC().Add(svc.Config.PreAuthTTL())
	var aclTags []string
	if tag := strings.TrimSpace(svc.Config.ClientTag); tag != "" {
		aclTags = []string{tag}
	}
	preAuthKey, err := svc.Client.CreatePreAuthKey(ctx, tunnel.CreatePreAuthKeyInput{
		Reusable:   false,
		Ephemeral:  false,
		Expiration: expiresAt,
		ACLTags:    aclTags,
	})
	if err != nil {
		slog.Error("desktop_tunnel: create headscale preauthkey failed", "user_id", userIDStr, "hostname", hostname, "error", err)
		writeDesktopTunnelError(w, http.StatusBadGateway, "control_plane_error", "failed to issue tunnel pre-auth key")
		return
	}

	tx, err := h.TxStarter.Begin(ctx)
	if err != nil {
		slog.Error("desktop_tunnel: begin enroll transaction failed", "user_id", userIDStr, "error", err)
		writeDesktopTunnelError(w, http.StatusInternalServerError, "tunnel_persist_failed", "failed to record tunnel enrollment")
		return
	}
	defer tx.Rollback(ctx)
	qtx := h.Queries.WithTx(tx)

	if _, err := qtx.MarkDesktopTunnelNodesRevokedByUserAndDevice(ctx, db.MarkDesktopTunnelNodesRevokedByUserAndDeviceParams{
		UserID:    userUUID,
		DeviceKey: deviceKey,
	}); err != nil {
		slog.Error("desktop_tunnel: revoke previous active node failed", "user_id", userIDStr, "error", err)
		writeDesktopTunnelError(w, http.StatusInternalServerError, "tunnel_persist_failed", "failed to record tunnel enrollment")
		return
	}

	if _, err := qtx.InsertDesktopTunnelNode(ctx, db.InsertDesktopTunnelNodeParams{
		UserID:            userUUID,
		PatID:             patUUID,
		DeviceKey:         deviceKey,
		DeviceName:        deviceName,
		HeadscaleNodeName: hostname,
		HeadscaleNodeID:   "",
	}); err != nil {
		slog.Error("desktop_tunnel: insert active node failed", "user_id", userIDStr, "error", err)
		writeDesktopTunnelError(w, http.StatusInternalServerError, "tunnel_persist_failed", "failed to record tunnel enrollment")
		return
	}

	if err := tx.Commit(ctx); err != nil {
		slog.Error("desktop_tunnel: commit enroll transaction failed", "user_id", userIDStr, "error", err)
		writeDesktopTunnelError(w, http.StatusInternalServerError, "tunnel_persist_failed", "failed to record tunnel enrollment")
		return
	}

	respExpires := expiresAt
	if !preAuthKey.Expiration.IsZero() {
		respExpires = preAuthKey.Expiration.UTC()
	}

	writeJSON(w, http.StatusOK, DesktopTunnelEnrollResponse{
		Enabled:       true,
		ControlURL:    svc.Config.HeadscaleURL,
		PreAuthKey:    preAuthKey.Key,
		Hostname:      hostname,
		CanonicalHost: svc.Config.CanonicalHost,
		LANAddr:       svc.Config.LANAddr,
		TailnetAddr:   svc.Config.ServerTailnetAddr,
		ExpiresAt:     respExpires.Format(time.RFC3339),
	})
}

// RevokeDesktopTunnel revokes either a single device (when device_key is
// provided) or all active tunnel devices belonging to the authenticated user.
func (h *Handler) RevokeDesktopTunnel(w http.ResponseWriter, r *http.Request) {
	setDesktopSessionNoStoreHeaders(w)
	userUUID, userIDStr, ok := h.requireDesktopTunnelUser(w, r)
	if !ok {
		return
	}

	var req DesktopTunnelRevokeRequest
	if err := decodeDesktopSessionRequest(r, &req); err != nil {
		writeDesktopTunnelError(w, http.StatusBadRequest, "invalid_request", "invalid request body")
		return
	}

	ctx := r.Context()
	svc := h.desktopTunnelService()

	if strings.TrimSpace(req.DeviceKey) != "" {
		deviceKey, ok := normalizeDesktopTunnelDeviceKey(req.DeviceKey)
		if !ok {
			writeDesktopTunnelError(w, http.StatusBadRequest, "invalid_device_key", "device_key must be 1 to 128 printable characters")
			return
		}

		nodes, err := h.Queries.ListActiveDesktopTunnelNodesByUserAndDevice(ctx, db.ListActiveDesktopTunnelNodesByUserAndDeviceParams{
			UserID:    userUUID,
			DeviceKey: deviceKey,
		})
		if err != nil {
			slog.Error("desktop_tunnel: list active device nodes failed", "user_id", userIDStr, "error", err)
			writeDesktopTunnelError(w, http.StatusInternalServerError, "tunnel_revoke_failed", "failed to load tunnel nodes")
			return
		}

		extraHostnames := []string{tunnel.DeterministicNodeName(userIDStr, deviceKey)}
		if err := deleteHeadscaleNodes(ctx, svc.Client, nodes, extraHostnames); err != nil {
			slog.Error("desktop_tunnel: delete headscale device node failed", "user_id", userIDStr, "error", err)
			writeDesktopTunnelError(w, http.StatusBadGateway, "control_plane_error", "failed to revoke tunnel node")
			return
		}

		revoked, err := h.Queries.MarkDesktopTunnelNodesRevokedByUserAndDevice(ctx, db.MarkDesktopTunnelNodesRevokedByUserAndDeviceParams{
			UserID:    userUUID,
			DeviceKey: deviceKey,
		})
		if err != nil {
			slog.Error("desktop_tunnel: mark device node revoked failed", "user_id", userIDStr, "error", err)
			writeDesktopTunnelError(w, http.StatusInternalServerError, "tunnel_revoke_failed", "failed to update tunnel state")
			return
		}

		writeJSON(w, http.StatusOK, DesktopTunnelRevokeResponse{RevokedCount: int(revoked)})
		return
	}

	nodes, err := h.Queries.ListActiveDesktopTunnelNodesByUser(ctx, userUUID)
	if err != nil {
		slog.Error("desktop_tunnel: list active user nodes failed", "user_id", userIDStr, "error", err)
		writeDesktopTunnelError(w, http.StatusInternalServerError, "tunnel_revoke_failed", "failed to load tunnel nodes")
		return
	}

	if err := deleteHeadscaleNodes(ctx, svc.Client, nodes, nil); err != nil {
		slog.Error("desktop_tunnel: delete headscale user nodes failed", "user_id", userIDStr, "error", err)
		writeDesktopTunnelError(w, http.StatusBadGateway, "control_plane_error", "failed to revoke tunnel nodes")
		return
	}

	revoked, err := h.Queries.MarkAllDesktopTunnelNodesRevokedByUser(ctx, userUUID)
	if err != nil {
		slog.Error("desktop_tunnel: mark user nodes revoked failed", "user_id", userIDStr, "error", err)
		writeDesktopTunnelError(w, http.StatusInternalServerError, "tunnel_revoke_failed", "failed to update tunnel state")
		return
	}

	writeJSON(w, http.StatusOK, DesktopTunnelRevokeResponse{RevokedCount: int(revoked)})
}

// AdminRevokeDesktopTunnelUser removes all Headscale tunnel nodes for the
// target user and marks all their active tunnel records revoked.
func (h *Handler) AdminRevokeDesktopTunnelUser(w http.ResponseWriter, r *http.Request) {
	setDesktopSessionNoStoreHeaders(w)
	_, _, ok := h.requireAIGatewayAdmin(w, r)
	if !ok {
		return
	}

	targetUserID, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "userId"), "userId")
	if !ok {
		return
	}

	ctx := r.Context()
	nodes, err := h.Queries.ListActiveDesktopTunnelNodesByUser(ctx, targetUserID)
	if err != nil {
		slog.Error("desktop_tunnel: admin list active user nodes failed", "target_user_id", uuidToString(targetUserID), "error", err)
		writeDesktopTunnelError(w, http.StatusInternalServerError, "tunnel_revoke_failed", "failed to load tunnel nodes")
		return
	}

	svc := h.desktopTunnelService()
	if err := deleteHeadscaleNodes(ctx, svc.Client, nodes, nil); err != nil {
		slog.Error("desktop_tunnel: admin delete headscale nodes failed", "target_user_id", uuidToString(targetUserID), "error", err)
		writeDesktopTunnelError(w, http.StatusBadGateway, "control_plane_error", "failed to revoke user tunnel nodes")
		return
	}

	revoked, err := h.Queries.MarkAllDesktopTunnelNodesRevokedByUser(ctx, targetUserID)
	if err != nil {
		slog.Error("desktop_tunnel: admin mark user nodes revoked failed", "target_user_id", uuidToString(targetUserID), "error", err)
		writeDesktopTunnelError(w, http.StatusInternalServerError, "tunnel_revoke_failed", "failed to update tunnel state")
		return
	}

	writeJSON(w, http.StatusOK, DesktopTunnelRevokeResponse{RevokedCount: int(revoked)})
}

// deleteHeadscaleNodes removes every unique hostname/node ID in Headscale.
// When client is nil (tunnel disabled / not configured), it is a no-op.
func deleteHeadscaleNodes(ctx context.Context, client tunnel.ControlPlaneClient, nodes []db.DesktopTunnelNode, extraHostnames []string) error {
	if client == nil {
		return nil
	}

	seenNames := make(map[string]struct{}, len(nodes)+len(extraHostnames))
	deletedIDs := make(map[string]struct{})

	deleteName := func(name string) error {
		name = strings.TrimSpace(name)
		if name == "" {
			return nil
		}
		if _, dup := seenNames[name]; dup {
			return nil
		}
		seenNames[name] = struct{}{}
		ids, err := client.DeleteNodesByName(ctx, name)
		if err != nil {
			return err
		}
		for _, id := range ids {
			deletedIDs[id] = struct{}{}
		}
		return nil
	}

	for _, name := range extraHostnames {
		if err := deleteName(name); err != nil {
			return err
		}
	}
	for _, node := range nodes {
		if err := deleteName(node.HeadscaleNodeName); err != nil {
			return err
		}
	}
	for _, node := range nodes {
		id := strings.TrimSpace(node.HeadscaleNodeID)
		if id == "" {
			continue
		}
		if _, already := deletedIDs[id]; already {
			continue
		}
		if err := client.DeleteNodeByID(ctx, id); err != nil {
			return err
		}
		deletedIDs[id] = struct{}{}
	}
	return nil
}

// cleanupDesktopTunnelNodesForUnlink performs best-effort tunnel node cleanup
// after UnlinkDesktopSession revokes desktop PATs. Failures are logged as
// warnings and never block PAT revocation.
func (h *Handler) cleanupDesktopTunnelNodesForUnlink(ctx context.Context, userUUID pgtype.UUID, patIDs []pgtype.UUID, deviceName string, patRevoked bool) {
	userIDStr := uuidToString(userUUID)
	seenPATs := make(map[pgtype.UUID]struct{}, len(patIDs))
	uniquePATs := make([]pgtype.UUID, 0, len(patIDs))
	for _, id := range patIDs {
		if !id.Valid {
			continue
		}
		if _, dup := seenPATs[id]; dup {
			continue
		}
		seenPATs[id] = struct{}{}
		uniquePATs = append(uniquePATs, id)
	}

	var matchedNodes []db.DesktopTunnelNode
	seenNodeIDs := make(map[pgtype.UUID]struct{})
	addNode := func(node db.DesktopTunnelNode) {
		if _, dup := seenNodeIDs[node.ID]; dup {
			return
		}
		seenNodeIDs[node.ID] = struct{}{}
		matchedNodes = append(matchedNodes, node)
	}

	for _, patID := range uniquePATs {
		nodes, err := h.Queries.ListActiveDesktopTunnelNodesByPAT(ctx, db.ListActiveDesktopTunnelNodesByPATParams{
			UserID: userUUID,
			PatID:  patID,
		})
		if err != nil {
			slog.Warn("desktop_tunnel: list active nodes by pat during unlink failed", "user_id", userIDStr, "error", err)
			continue
		}
		for _, node := range nodes {
			addNode(node)
		}
	}

	// If no tunnel node was bound explicitly to the revoked PAT(s), fall back
	// to unbound nodes matching device_name, or all remaining nodes when the
	// user has no remaining active desktop PATs.
	var fallbackDeviceKeys []string
	if len(matchedNodes) == 0 && patRevoked {
		allNodes, err := h.Queries.ListActiveDesktopTunnelNodesByUser(ctx, userUUID)
		if err != nil {
			slog.Warn("desktop_tunnel: list active user nodes during unlink failed", "user_id", userIDStr, "error", err)
		} else if len(allNodes) > 0 {
			remainingDesktopPAT := false
			if pats, err := h.Queries.ListPersonalAccessTokensByUser(ctx, userUUID); err == nil {
				for _, pat := range pats {
					if strings.HasPrefix(pat.Name, "BayClaw Desktop (") {
						remainingDesktopPAT = true
						break
					}
				}
			}
			for _, node := range allNodes {
				if !remainingDesktopPAT || (!node.PatID.Valid && (deviceName == "" || node.DeviceName == deviceName)) {
					addNode(node)
					fallbackDeviceKeys = append(fallbackDeviceKeys, node.DeviceKey)
				}
			}
		}
	}

	if len(matchedNodes) == 0 {
		return
	}

	if svc := h.desktopTunnelService(); svc.Client != nil {
		hsCtx, cancel := context.WithTimeout(ctx, desktopTunnelUnlinkDeleteTimeout)
		defer cancel()
		seenNames := make(map[string]struct{}, len(matchedNodes))
		for _, node := range matchedNodes {
			name := strings.TrimSpace(node.HeadscaleNodeName)
			if name != "" {
				if _, dup := seenNames[name]; !dup {
					seenNames[name] = struct{}{}
					if _, err := svc.Client.DeleteNodesByName(hsCtx, name); err != nil {
						slog.Warn("desktop_tunnel: best-effort headscale cleanup on unlink failed", "user_id", userIDStr, "hostname", name, "error", err)
					}
				}
			}
			if nodeID := strings.TrimSpace(node.HeadscaleNodeID); nodeID != "" {
				if err := svc.Client.DeleteNodeByID(hsCtx, nodeID); err != nil {
					slog.Warn("desktop_tunnel: best-effort headscale node delete on unlink failed", "user_id", userIDStr, "node_id", nodeID, "error", err)
				}
			}
		}
	}

	for _, patID := range uniquePATs {
		if _, err := h.Queries.MarkDesktopTunnelNodesRevokedByPAT(ctx, db.MarkDesktopTunnelNodesRevokedByPATParams{
			UserID: userUUID,
			PatID:  patID,
		}); err != nil {
			slog.Warn("desktop_tunnel: mark nodes revoked by pat on unlink failed", "user_id", userIDStr, "error", err)
		}
	}
	for _, deviceKey := range fallbackDeviceKeys {
		if _, err := h.Queries.MarkDesktopTunnelNodesRevokedByUserAndDevice(ctx, db.MarkDesktopTunnelNodesRevokedByUserAndDeviceParams{
			UserID:    userUUID,
			DeviceKey: deviceKey,
		}); err != nil {
			slog.Warn("desktop_tunnel: mark fallback node revoked on unlink failed", "user_id", userIDStr, "error", err)
		}
	}
}
