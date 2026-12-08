package handler

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/multica-ai/multica/server/internal/auth"
)

const (
	galleryAssetCapabilityVersion   = "v1"
	galleryAssetCapabilityTTL       = 4 * time.Hour
	galleryAssetCapabilityKeyDomain = "gallery-asset-capability:"
	galleryCatalogFileName          = "catalog.json"
	galleryCatalogMaxBytes          = 4 << 20
	galleryHTMLContentType          = "text/html; charset=utf-8"
)

type GalleryCredentials struct {
	Account  string `json:"account"`
	Password string `json:"password"`
}

type GalleryScreen struct {
	ID          string              `json:"id"`
	Name        string              `json:"name"`
	Summary     string              `json:"summary"`
	File        string              `json:"file,omitempty"`
	AssetURL    string              `json:"asset_url,omitempty"`
	Credentials *GalleryCredentials `json:"credentials,omitempty"`
}

type GalleryDiagram struct {
	ID          string `json:"id"`
	File        string `json:"file"`
	AssetURL    string `json:"asset_url,omitempty"`
	Title       string `json:"title"`
	ShortTitle  string `json:"short_title"`
	Caption     string `json:"caption"`
	Description string `json:"description"`
}

type GalleryWork struct {
	ID         string           `json:"id"`
	Name       string           `json:"name"`
	Tagline    string           `json:"tagline"`
	Summary    string           `json:"summary"`
	Highlights []string         `json:"highlights"`
	Screens    []GalleryScreen  `json:"screens"`
	Diagrams   []GalleryDiagram `json:"diagrams,omitempty"`
}

type GalleryCatalogResponse struct {
	Works []GalleryWork `json:"works"`
}

func galleryAssetCapabilityMAC(slug, fileName string, exp int64) []byte {
	key := sha256.Sum256(append([]byte(galleryAssetCapabilityKeyDomain), auth.JWTSecret()...))
	mac := hmac.New(sha256.New, key[:])
	mac.Write([]byte(galleryAssetCapabilityVersion + "|" + slug + "|" + fileName + "|" + strconv.FormatInt(exp, 10)))
	return mac.Sum(nil)
}

func buildGalleryAssetCapabilityURL(slug, fileName string, exp int64) string {
	return "/api/gallery/assets/" + url.PathEscape(slug) + "/" + url.PathEscape(fileName) +
		"?exp=" + strconv.FormatInt(exp, 10) + "&sig=" + hex.EncodeToString(galleryAssetCapabilityMAC(slug, fileName, exp))
}

func verifyGalleryAssetCapability(slug, fileName, rawExp, rawSig string, now time.Time) bool {
	exp, err := strconv.ParseInt(rawExp, 10, 64)
	if err != nil || exp <= now.Unix() {
		return false
	}
	sig, err := hex.DecodeString(rawSig)
	return err == nil && hmac.Equal(sig, galleryAssetCapabilityMAC(slug, fileName, exp))
}

func isSafeGallerySlug(slug string) bool {
	if slug == "" || len(slug) > 128 {
		return false
	}
	for _, ch := range slug {
		if !(ch >= 'a' && ch <= 'z' || ch >= 'A' && ch <= 'Z' || ch >= '0' && ch <= '9' || ch == '_' || ch == '-') {
			return false
		}
	}
	return true
}

func isSafeGalleryFileName(fileName string) bool {
	return fileName != "" && len(fileName) <= 255 && filepath.Base(fileName) == fileName &&
		!strings.ContainsAny(fileName, "/\\\x00") && !strings.Contains(fileName, "..") && galleryAssetContentType(fileName) != ""
}

func galleryAssetContentType(fileName string) string {
	switch strings.ToLower(filepath.Ext(fileName)) {
	case ".html", ".htm":
		return galleryHTMLContentType
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".png":
		return "image/png"
	case ".webp":
		return "image/webp"
	case ".avif":
		return "image/avif"
	case ".gif":
		return "image/gif"
	case ".svg":
		return "image/svg+xml"
	default:
		return ""
	}
}

func resolveSafeGalleryPath(rootDir, slug, fileName string) (string, error) {
	if !isSafeGallerySlug(slug) || (fileName != "" && fileName != galleryCatalogFileName && !isSafeGalleryFileName(fileName)) {
		return "", os.ErrInvalid
	}
	absRoot, err := filepath.Abs(rootDir)
	if err != nil {
		return "", err
	}
	absRoot, err = filepath.EvalSymlinks(absRoot)
	if err != nil {
		return "", err
	}
	wsDir := filepath.Join(absRoot, slug)
	realWsDir, err := filepath.EvalSymlinks(wsDir)
	if err != nil {
		return "", err
	}
	// A workspace directory must retain its own name under the resolved root.
	// An alias to another workspace under that root would mix their catalogs.
	if rel, err := filepath.Rel(absRoot, realWsDir); err != nil || rel != slug {
		return "", os.ErrPermission
	}
	if fileName == "" {
		return realWsDir, nil
	}
	target, err := filepath.EvalSymlinks(filepath.Join(realWsDir, fileName))
	if err != nil {
		return "", err
	}
	rel, err := filepath.Rel(realWsDir, target)
	if err != nil || !filepath.IsLocal(rel) || rel == "." {
		return "", os.ErrPermission
	}
	info, err := os.Stat(target)
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() {
		return "", os.ErrInvalid
	}
	return target, nil
}

func readGalleryCatalog(path string) (GalleryCatalogResponse, error) {
	var catalog GalleryCatalogResponse
	f, err := os.Open(path)
	if err != nil {
		return catalog, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, galleryCatalogMaxBytes+1))
	if err != nil {
		return catalog, err
	}
	if len(data) > galleryCatalogMaxBytes {
		return catalog, errors.New("gallery catalog exceeds 4 MiB")
	}
	err = json.Unmarshal(data, &catalog)
	return catalog, err
}

func (h *Handler) GetGallery(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "private, no-store")
	wsID, ok := parseUUIDOrBadRequest(w, h.resolveWorkspaceID(r), "workspace_id")
	if !ok {
		return
	}
	ws, err := h.Queries.GetWorkspace(r.Context(), wsID)
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusNotFound, "workspace not found")
		return
	}
	if err != nil {
		slog.Warn("look up gallery workspace", "workspace_id", wsID, "error", err)
		writeError(w, http.StatusInternalServerError, "failed to load gallery catalog")
		return
	}

	response := GalleryCatalogResponse{Works: []GalleryWork{}}
	rootDir := strings.TrimSpace(h.cfg.GalleryRootDir)
	if rootDir == "" || !isSafeGallerySlug(ws.Slug) {
		writeJSON(w, http.StatusOK, response)
		return
	}
	path, err := resolveSafeGalleryPath(rootDir, ws.Slug, galleryCatalogFileName)
	var catalog GalleryCatalogResponse
	if err == nil {
		catalog, err = readGalleryCatalog(path)
	}
	if os.IsNotExist(err) {
		writeJSON(w, http.StatusOK, response)
		return
	}
	if err != nil {
		slog.Warn("load gallery catalog", "workspace_slug", ws.Slug, "error", err)
		writeError(w, http.StatusInternalServerError, "failed to load gallery catalog")
		return
	}

	exp := time.Now().Add(galleryAssetCapabilityTTL).Unix()
	for _, work := range catalog.Works {
		screens := work.Screens[:0]
		for _, screen := range work.Screens {
			if screen.File == "" {
				screen.File = screen.ID + ".html"
			}
			screen.AssetURL = galleryCatalogAssetURL(rootDir, ws.Slug, screen.File, true, exp)
			if screen.AssetURL != "" {
				screens = append(screens, screen)
			}
		}
		if len(screens) == 0 {
			continue
		}
		work.Screens = screens
		if work.Highlights == nil {
			work.Highlights = []string{}
		}
		diagrams := work.Diagrams[:0]
		for _, diagram := range work.Diagrams {
			diagram.AssetURL = galleryCatalogAssetURL(rootDir, ws.Slug, diagram.File, false, exp)
			if diagram.AssetURL != "" {
				diagrams = append(diagrams, diagram)
			}
		}
		work.Diagrams = diagrams
		response.Works = append(response.Works, work)
	}
	writeJSON(w, http.StatusOK, response)
}

func galleryCatalogAssetURL(rootDir, slug, fileName string, html bool, exp int64) string {
	if !isSafeGalleryFileName(fileName) || (galleryAssetContentType(fileName) == galleryHTMLContentType) != html {
		slog.Warn("skip invalid gallery asset filename", "workspace_slug", slug, "file", fileName)
		return ""
	}
	if _, err := resolveSafeGalleryPath(rootDir, slug, fileName); err != nil {
		slog.Warn("skip unavailable gallery asset", "workspace_slug", slug, "file", fileName, "error", err)
		return ""
	}
	return buildGalleryAssetCapabilityURL(slug, fileName, exp)
}

func (h *Handler) ServeGalleryAsset(w http.ResponseWriter, r *http.Request) {
	rootDir := strings.TrimSpace(h.cfg.GalleryRootDir)
	if rootDir == "" {
		writeError(w, http.StatusNotFound, "gallery not configured")
		return
	}
	slug, fileName := chi.URLParam(r, "slug"), chi.URLParam(r, "file")
	// Chi matches RawPath when present, so its parameters need decoding in that case.
	if r.URL.RawPath != "" {
		var err error
		if slug, err = url.PathUnescape(slug); err != nil {
			writeError(w, http.StatusForbidden, "invalid or expired gallery asset link")
			return
		}
		if fileName, err = url.PathUnescape(fileName); err != nil {
			writeError(w, http.StatusForbidden, "invalid or expired gallery asset link")
			return
		}
	}
	query := r.URL.Query()
	if !isSafeGallerySlug(slug) || !isSafeGalleryFileName(fileName) ||
		!verifyGalleryAssetCapability(slug, fileName, query.Get("exp"), query.Get("sig"), time.Now()) {
		writeError(w, http.StatusForbidden, "invalid or expired gallery asset link")
		return
	}
	path, err := resolveSafeGalleryPath(rootDir, slug, fileName)
	if err != nil {
		writeError(w, http.StatusNotFound, "gallery asset not found")
		return
	}
	f, err := os.Open(path)
	if err != nil {
		writeError(w, http.StatusNotFound, "gallery asset not found")
		return
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		writeError(w, http.StatusNotFound, "gallery asset not found")
		return
	}

	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("Cache-Control", "private, max-age=300")
	contentType := galleryAssetContentType(fileName)
	w.Header().Set("Content-Type", contentType)
	if contentType == galleryHTMLContentType {
		w.Header().Set("Content-Security-Policy", galleryHTMLCSPHeader(h.cfg.AttachmentFrameAncestors))
	} else {
		w.Header().Set("Content-Security-Policy", "default-src 'none'; img-src 'self' data:; frame-ancestors 'none'; object-src 'none'")
	}
	http.ServeContent(w, r, fileName, info.ModTime(), f)
}

func galleryHTMLCSPHeader(frameAncestors []string) string {
	ancestors := []string{"'self'"}
	seen := map[string]bool{"'self'": true}
	for _, raw := range frameAncestors {
		if source, ok := normalizeFrameAncestorSource(raw); ok && !seen[source] {
			seen[source] = true
			ancestors = append(ancestors, source)
		}
	}
	return "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
		"img-src 'self' data:; font-src 'self' data:; media-src 'self' data:; connect-src 'none'; " +
		"frame-ancestors " + strings.Join(ancestors, " ") + "; object-src 'none'; base-uri 'none'; form-action 'self'"
}
