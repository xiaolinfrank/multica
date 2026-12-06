package handler

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/auth"
	"github.com/multica-ai/multica/server/internal/middleware"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

const (
	// desktopSessionDefaultProfile mirrors the profile directory name the
	// unified desktop shell uses when the client does not name one.
	desktopSessionDefaultProfile = "helixhelm-default"
	desktopSessionDefaultDays    = 90
	desktopSessionMaxDays        = 365
	desktopSessionMaxDeviceRunes = 80
	desktopSessionPATNameRunes   = 120
	// desktopSessionHumanOnlyMessage is deliberately distinct from the generic
	// human-actor message: exchanging a browser session for a long-lived PAT
	// is only meaningful for an interactive person, so a machine caller is
	// told exactly which credential shape is refused.
	desktopSessionHumanOnlyMessage = "desktop session link requires an interactive human session"
)

var desktopSessionProfilePattern = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,64}$`)

type DesktopSessionLinkRequest struct {
	DeviceName    string `json:"device_name"`
	ProfileName   string `json:"profile_name"`
	ExpiresInDays *int   `json:"expires_in_days"`
}

type DesktopSessionUser struct {
	ID        string  `json:"id"`
	Name      string  `json:"name"`
	Email     string  `json:"email"`
	AvatarURL *string `json:"avatar_url,omitempty"`
}

type DesktopSessionWorkspace struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Slug string `json:"slug"`
}

type DesktopSessionLinkResponse struct {
	User               DesktopSessionUser        `json:"user"`
	Workspaces         []DesktopSessionWorkspace `json:"workspaces"`
	DefaultWorkspaceID string                    `json:"default_workspace_id"`
	Token              CreatePATResponse         `json:"token"`
}

type DesktopSessionUnlinkRequest struct {
	TokenID     string `json:"token_id"`
	DeviceName  string `json:"device_name"`
	ProfileName string `json:"profile_name"`
}

type DesktopSessionUnlinkResponse struct {
	RevokedCount int `json:"revoked_count"`
}

// desktopSessionPATName is the canonical, idempotent name for a desktop
// session's PAT. Rotation and revocation both key off it, so a second link for
// the same profile/device replaces rather than accumulates credentials.
func desktopSessionPATName(profileName, deviceName string) string {
	var name string
	if deviceName != "" {
		name = fmt.Sprintf("BayClaw Desktop (%s · %s)", profileName, deviceName)
	} else {
		name = fmt.Sprintf("BayClaw Desktop (%s)", profileName)
	}
	if runes := []rune(name); len(runes) > desktopSessionPATNameRunes {
		name = string(runes[:desktopSessionPATNameRunes])
	}
	return name
}

func setDesktopSessionNoStoreHeaders(w http.ResponseWriter) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Pragma", "no-cache")
}

// desktopSessionRequiresHuman is the fail-closed backstop in front of both
// desktop session endpoints. The router already mounts RequireHumanActor, but
// these handlers also refuse anything that carries a machine-shaped credential
// even if a future route change drops the middleware.
func desktopSessionRequiresHuman(r *http.Request) bool {
	if isMachineCredentialActor(r) || middleware.IsPersonalAccessToken(r.Context()) || r.Header.Get("X-Agent-ID") != "" {
		return true
	}
	if token, ok := strings.CutPrefix(strings.TrimSpace(r.Header.Get("Authorization")), "Bearer "); ok {
		token = strings.TrimSpace(token)
		if strings.HasPrefix(token, "mul_") || strings.HasPrefix(token, "mat_") {
			return true
		}
	}
	return false
}

func normalizeDesktopProfileName(raw string) (string, bool) {
	name := strings.TrimSpace(raw)
	if name == "" {
		return desktopSessionDefaultProfile, true
	}
	return name, desktopSessionProfilePattern.MatchString(name)
}

func normalizeDesktopDeviceName(raw string) (string, bool) {
	name := strings.TrimSpace(raw)
	if name == "" {
		return "", true
	}
	if utf8.RuneCountInString(name) > desktopSessionMaxDeviceRunes {
		return "", false
	}
	for _, r := range name {
		if r <= 0x1f || r == 0x7f {
			return "", false
		}
	}
	return name, true
}

func desktopSessionExpiryDays(raw *int) (int, bool) {
	if raw == nil {
		return desktopSessionDefaultDays, true
	}
	if *raw < 1 || *raw > desktopSessionMaxDays {
		return 0, false
	}
	return *raw, true
}

func decodeDesktopSessionRequest(r *http.Request, dst any) error {
	if r.Body == nil {
		return nil
	}
	if err := json.NewDecoder(r.Body).Decode(dst); err != nil {
		if errors.Is(err, io.EOF) {
			return nil
		}
		return err
	}
	return nil
}

// LinkDesktopSession exchanges an interactive browser session for a
// device-scoped, revocable PAT plus the user and workspace metadata the
// unified desktop shell needs to start without a second round trip.
//
// Rotation is atomic: the old PAT with the same canonical name is revoked in
// the same transaction that inserts the replacement, so a failed link never
// leaves the client without a credential or the account with an orphan.
func (h *Handler) LinkDesktopSession(w http.ResponseWriter, r *http.Request) {
	setDesktopSessionNoStoreHeaders(w)
	if desktopSessionRequiresHuman(r) {
		writeError(w, http.StatusForbidden, desktopSessionHumanOnlyMessage)
		return
	}
	userID, ok := requireUserID(w, r)
	if !ok {
		return
	}

	var req DesktopSessionLinkRequest
	if err := decodeDesktopSessionRequest(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}

	profileName, ok := normalizeDesktopProfileName(req.ProfileName)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid profile_name")
		return
	}
	deviceName, ok := normalizeDesktopDeviceName(req.DeviceName)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid device_name")
		return
	}
	expiresInDays, ok := desktopSessionExpiryDays(req.ExpiresInDays)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid expires_in_days")
		return
	}

	ctx := r.Context()
	userUUID := parseUUID(userID)

	// Resolve the user before minting anything so an unknown caller gets a
	// 401 instead of a foreign-key failure from the PAT insert.
	user, err := h.Queries.GetUser(ctx, userUUID)
	switch {
	case err == nil:
	case errors.Is(err, pgx.ErrNoRows):
		writeError(w, http.StatusUnauthorized, "user not found")
		return
	default:
		writeError(w, http.StatusInternalServerError, "failed to load user")
		return
	}

	canonicalName := desktopSessionPATName(profileName, deviceName)

	tx, err := h.TxStarter.Begin(ctx)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to start transaction")
		return
	}
	defer tx.Rollback(ctx)
	qtx := h.Queries.WithTx(tx)

	existing, err := qtx.ListPersonalAccessTokensByUser(ctx, userUUID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list tokens")
		return
	}
	var revokedHashes []string
	for _, pat := range existing {
		if pat.Name != canonicalName {
			continue
		}
		hash, err := qtx.RevokePersonalAccessToken(ctx, db.RevokePersonalAccessTokenParams{
			ID:     pat.ID,
			UserID: userUUID,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			// Revoked concurrently; nothing left to rotate.
			continue
		}
		if err != nil {
			writeError(w, http.StatusInternalServerError, "failed to revoke token")
			return
		}
		revokedHashes = append(revokedHashes, hash)
	}

	rawToken, err := auth.GeneratePATToken()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to generate token")
		return
	}

	prefix := rawToken
	if len(prefix) > 12 {
		prefix = prefix[:12]
	}

	pat, err := qtx.CreatePersonalAccessToken(ctx, db.CreatePersonalAccessTokenParams{
		UserID:      userUUID,
		Name:        canonicalName,
		TokenHash:   auth.HashToken(rawToken),
		TokenPrefix: prefix,
		ExpiresAt: pgtype.Timestamptz{
			Time:  time.Now().Add(time.Duration(expiresInDays) * 24 * time.Hour),
			Valid: true,
		},
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to create token")
		return
	}
	if err := tx.Commit(ctx); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to commit token rotation")
		return
	}

	// Only after the rotation is durable: revoking before commit would let a
	// rolled-back request invalidate a live credential.
	for _, hash := range revokedHashes {
		h.PATCache.Invalidate(ctx, hash)
	}

	workspaces, err := h.Queries.ListWorkspaces(ctx, userUUID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list workspaces")
		return
	}
	workspacePayload := make([]DesktopSessionWorkspace, 0, len(workspaces))
	defaultWorkspaceID := ""
	for i, ws := range workspaces {
		id := uuidToString(ws.ID)
		if i == 0 {
			defaultWorkspaceID = id
		}
		workspacePayload = append(workspacePayload, DesktopSessionWorkspace{
			ID:   id,
			Name: ws.Name,
			Slug: ws.Slug,
		})
	}

	var avatarURL *string
	if user.AvatarUrl.Valid {
		avatar := user.AvatarUrl.String
		avatarURL = &avatar
	}

	writeJSON(w, http.StatusOK, DesktopSessionLinkResponse{
		User: DesktopSessionUser{
			ID:        uuidToString(user.ID),
			Name:      user.Name,
			Email:     user.Email,
			AvatarURL: avatarURL,
		},
		Workspaces:         workspacePayload,
		DefaultWorkspaceID: defaultWorkspaceID,
		Token: CreatePATResponse{
			PersonalAccessTokenResponse: patToResponse(pat),
			Token:                       rawToken,
		},
	})
}

// UnlinkDesktopSession revokes a desktop session's PAT either by explicit
// token id or by the canonical profile/device name. Both selectors are
// idempotent: an already-revoked or missing token reports zero revocations
// rather than an error, so a desktop logout can be retried safely.
func (h *Handler) UnlinkDesktopSession(w http.ResponseWriter, r *http.Request) {
	setDesktopSessionNoStoreHeaders(w)
	if desktopSessionRequiresHuman(r) {
		writeError(w, http.StatusForbidden, desktopSessionHumanOnlyMessage)
		return
	}
	userID, ok := requireUserID(w, r)
	if !ok {
		return
	}

	var req DesktopSessionUnlinkRequest
	if err := decodeDesktopSessionRequest(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}

	profileName, ok := normalizeDesktopProfileName(req.ProfileName)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid profile_name")
		return
	}
	deviceName, ok := normalizeDesktopDeviceName(req.DeviceName)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid device_name")
		return
	}

	ctx := r.Context()
	userUUID := parseUUID(userID)
	revokedCount := 0
	var revokedHashes []string
	var revokedPATIDs []pgtype.UUID

	if req.TokenID != "" {
		tokenUUID, ok := parseUUIDOrBadRequest(w, req.TokenID, "token_id")
		if !ok {
			return
		}
		revokedPATIDs = append(revokedPATIDs, tokenUUID)
		hash, err := h.Queries.RevokePersonalAccessToken(ctx, db.RevokePersonalAccessTokenParams{
			ID:     tokenUUID,
			UserID: userUUID,
		})
		switch {
		case err == nil:
			revokedCount++
			revokedHashes = append(revokedHashes, hash)
		case errors.Is(err, pgx.ErrNoRows):
			// Missing, already revoked, or owned by someone else — idempotent.
		default:
			writeError(w, http.StatusInternalServerError, "failed to revoke token")
			return
		}
	}

	revokeByName := req.TokenID == "" || strings.TrimSpace(req.ProfileName) != "" || strings.TrimSpace(req.DeviceName) != ""
	if revokeByName {
		canonicalName := desktopSessionPATName(profileName, deviceName)
		pats, err := h.Queries.ListPersonalAccessTokensByUser(ctx, userUUID)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "failed to list tokens")
			return
		}
		for _, pat := range pats {
			if pat.Name != canonicalName {
				continue
			}
			hash, err := h.Queries.RevokePersonalAccessToken(ctx, db.RevokePersonalAccessTokenParams{
				ID:     pat.ID,
				UserID: userUUID,
			})
			if errors.Is(err, pgx.ErrNoRows) {
				continue
			}
			if err != nil {
				writeError(w, http.StatusInternalServerError, "failed to revoke token")
				return
			}
			revokedCount++
			revokedHashes = append(revokedHashes, hash)
			revokedPATIDs = append(revokedPATIDs, pat.ID)
		}
	}

	for _, hash := range revokedHashes {
		h.PATCache.Invalidate(ctx, hash)
	}

	// Best-effort cleanup of desktop tunnel nodes associated with the revoked
	// PAT(s) or user. Control-plane errors are logged and never block unlink.
	h.cleanupDesktopTunnelNodesForUnlink(ctx, userUUID, revokedPATIDs, deviceName, revokedCount > 0)

	writeJSON(w, http.StatusOK, DesktopSessionUnlinkResponse{RevokedCount: revokedCount})
}
