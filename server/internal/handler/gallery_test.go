package handler

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/multica-ai/multica/server/internal/testutil"
)

func galleryTestAssetRouter(h *Handler) http.Handler {
	router := chi.NewRouter()
	router.Get("/api/gallery/assets/{slug}/{file}", h.ServeGalleryAsset)
	return router
}

func galleryTestCatalogRequest(workspaceID string) *http.Request {
	req := newRequest(http.MethodGet, "/api/gallery", nil)
	req.Header.Set("X-Workspace-ID", workspaceID)
	return req
}

func writeGalleryTestFile(t *testing.T, dir, name string, data []byte) {
	t.Helper()
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, name), data, 0600); err != nil {
		t.Fatal(err)
	}
}

func linkGalleryTestFile(t *testing.T, target, link string) {
	t.Helper()
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
}

func TestGalleryUnconfigured(t *testing.T) {
	h := &Handler{Queries: testHandler.Queries, cfg: Config{GalleryRootDir: " \t"}}
	rec := testutil.Call(t, h.GetGallery, galleryTestCatalogRequest(testWorkspaceID)).Want(http.StatusOK).ResponseRecorder
	if got := strings.TrimSpace(rec.Body.String()); got != `{"works":[]}` {
		t.Fatalf("unconfigured catalog = %s", got)
	}
	testutil.Call(t, galleryTestAssetRouter(h).ServeHTTP, httptest.NewRequest(http.MethodGet,
		"/api/gallery/assets/handler-tests/overview.html", nil)).Want(http.StatusNotFound)
}

func TestGalleryCatalogAndSignedAssets(t *testing.T) {
	root := t.TempDir()
	wsDir := filepath.Join(root, handlerTestWorkspaceSlug)
	html := []byte("<!doctype html><script>document.title = 'Gallery';</script>")
	image := []byte{0xff, 0xd8, 0xff, 0xd9}
	writeGalleryTestFile(t, wsDir, "overview.html", html)
	writeGalleryTestFile(t, wsDir, "demo, %中.htm", html)
	writeGalleryTestFile(t, wsDir, "architecture.jpg", image)
	outside := t.TempDir()
	writeGalleryTestFile(t, outside, "outside.jpg", image)
	linkGalleryTestFile(t, filepath.Join(outside, "outside.jpg"), filepath.Join(wsDir, "outside.jpg"))
	writeGalleryTestFile(t, wsDir, "catalog.json", []byte(`{
		"works": [{
			"id": "platform", "name": "Platform", "tagline": "Preview", "summary": "Platform overview",
			"screens": [
				{"id": "overview", "name": "Overview", "summary": "Start here", "asset_url": "https://example.test/ignored",
				 "credentials": {"account": "demo", "password": "example"}},
				{"id": "explicit", "file": "demo, %中.htm"},
				{"id": "missing"},
				{"id": "traversal", "file": "../overview.html"},
				{"id": "wrong-type", "file": "architecture.jpg"}
			],
			"diagrams": [
				{"id": "architecture", "file": "architecture.jpg", "title": "Architecture", "short_title": "Map",
				 "caption": "Caption", "description": "Description", "asset_url": "https://example.test/ignored"},
				{"id": "outside", "file": "outside.jpg"},
				{"id": "missing", "file": "missing.png"},
				{"id": "wrong-type", "file": "overview.html"}
			]
		}, {"id": "broken", "screens": [{"id": "missing"}]}]
	}`))

	h := &Handler{Queries: testHandler.Queries, cfg: Config{
		GalleryRootDir: root, AttachmentFrameAncestors: []string{"https://EXAMPLE.test/embed", "*", "https://example.test"},
	}}
	var catalog GalleryCatalogResponse
	result := testutil.Call(t, h.GetGallery, galleryTestCatalogRequest(testWorkspaceID)).Want(http.StatusOK).JSON(&catalog)
	if got := result.ResponseRecorder.Header().Get("Cache-Control"); got != "private, no-store" {
		t.Errorf("catalog Cache-Control = %q", got)
	}
	if len(catalog.Works) != 1 {
		t.Fatalf("works = %+v", catalog.Works)
	}
	work := catalog.Works[0]
	if work.ID != "platform" || work.Name != "Platform" || work.Tagline != "Preview" || work.Summary != "Platform overview" ||
		work.Highlights == nil || len(work.Highlights) != 0 || len(work.Screens) != 2 || len(work.Diagrams) != 1 {
		t.Fatalf("work = %+v", work)
	}
	screen := work.Screens[0]
	if screen.ID != "overview" || screen.Name != "Overview" || screen.Summary != "Start here" || screen.File != "overview.html" ||
		screen.Credentials == nil || *screen.Credentials != (GalleryCredentials{Account: "demo", Password: "example"}) {
		t.Errorf("default screen = %+v", screen)
	}
	diagram := work.Diagrams[0]
	if diagram.ID != "architecture" || diagram.File != "architecture.jpg" || diagram.Title != "Architecture" ||
		diagram.ShortTitle != "Map" || diagram.Caption != "Caption" || diagram.Description != "Description" {
		t.Errorf("diagram = %+v", diagram)
	}

	assets := galleryTestAssetRouter(h)
	for _, tc := range []struct {
		fileName, assetURL, contentType, csp string
		body                                 []byte
	}{
		{"overview.html", screen.AssetURL, "text/html; charset=utf-8", "frame-ancestors 'self' https://example.test;", html},
		{"demo, %中.htm", work.Screens[1].AssetURL, "text/html; charset=utf-8", "script-src 'unsafe-inline';", html},
		{"architecture.jpg", diagram.AssetURL, "image/jpeg", "frame-ancestors 'none';", image},
	} {
		t.Run(tc.fileName, func(t *testing.T) {
			u, err := url.Parse(tc.assetURL)
			if err != nil || u.IsAbs() || u.Path != "/api/gallery/assets/"+handlerTestWorkspaceSlug+"/"+tc.fileName {
				t.Fatalf("asset URL = %q, error = %v", tc.assetURL, err)
			}
			exp, err := strconv.ParseInt(u.Query().Get("exp"), 10, 64)
			if ttl := time.Until(time.Unix(exp, 0)); err != nil || ttl < 4*time.Hour-time.Minute || ttl > 4*time.Hour {
				t.Errorf("asset TTL = %v, error = %v", ttl, err)
			}
			rec := testutil.Call(t, assets.ServeHTTP, httptest.NewRequest(http.MethodGet, tc.assetURL, nil)).Want(http.StatusOK).ResponseRecorder
			if !bytes.Equal(rec.Body.Bytes(), tc.body) {
				t.Errorf("asset body = %q, want %q", rec.Body.Bytes(), tc.body)
			}
			for key, want := range map[string]string{
				"Content-Type": tc.contentType, "X-Content-Type-Options": "nosniff",
				"Referrer-Policy": "no-referrer", "Cache-Control": "private, max-age=300",
			} {
				if got := rec.Header().Get(key); got != want {
					t.Errorf("%s = %q, want %q", key, got, want)
				}
			}
			if csp := rec.Header().Get("Content-Security-Policy"); !strings.Contains(csp, tc.csp) {
				t.Errorf("CSP = %q, want %q", csp, tc.csp)
			}
		})
	}

	otherID := dbfx.Workspace(t, "Other gallery workspace", "handler-gallery-other")
	const emptySlug = "handler-gallery-empty"
	if err := os.Mkdir(filepath.Join(root, emptySlug), 0700); err != nil {
		t.Fatal(err)
	}
	emptyID := dbfx.Workspace(t, "Empty gallery workspace", emptySlug)
	for _, workspaceID := range []string{otherID, emptyID} {
		rec := testutil.Call(t, h.GetGallery, galleryTestCatalogRequest(workspaceID)).Want(http.StatusOK).ResponseRecorder
		if got := strings.TrimSpace(rec.Body.String()); got != `{"works":[]}` {
			t.Errorf("empty workspace catalog = %s", got)
		}
	}
}

func TestGalleryCatalogInvalid(t *testing.T) {
	for _, tc := range []struct {
		name, body string
		status     int
	}{
		{"null works", `{"works":null}`, http.StatusOK},
		{"invalid JSON", `{"works":`, http.StatusInternalServerError},
		{"over 4 MiB", `{"works":[]}` + strings.Repeat(" ", 4<<20), http.StatusInternalServerError},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			writeGalleryTestFile(t, filepath.Join(root, handlerTestWorkspaceSlug), "catalog.json", []byte(tc.body))
			h := &Handler{Queries: testHandler.Queries, cfg: Config{GalleryRootDir: root}}
			rec := testutil.Call(t, h.GetGallery, galleryTestCatalogRequest(testWorkspaceID)).Want(tc.status).ResponseRecorder
			if tc.status == http.StatusOK && strings.TrimSpace(rec.Body.String()) != `{"works":[]}` {
				t.Errorf("empty catalog = %s", rec.Body.String())
			}
		})
	}
}

func TestServeGalleryRejectsInvalidCapabilities(t *testing.T) {
	root := t.TempDir()
	wsDir := filepath.Join(root, "workspace-a")
	writeGalleryTestFile(t, wsDir, "overview.html", []byte("overview"))
	writeGalleryTestFile(t, wsDir, "other.html", []byte("other"))
	writeGalleryTestFile(t, filepath.Join(root, "workspace-b"), "overview.html", []byte("workspace B"))
	assets := galleryTestAssetRouter(&Handler{cfg: Config{GalleryRootDir: root}})
	exp := time.Now().Add(time.Hour).Unix()
	valid := buildGalleryAssetCapabilityURL("workspace-a", "overview.html", exp)
	base, _, _ := strings.Cut(valid, "?")
	for name, assetURL := range map[string]string{
		"missing query":   base,
		"missing expiry":  base + "?sig=" + strings.Split(valid, "&sig=")[1],
		"missing sig":     base + "?exp=" + strconv.FormatInt(exp, 10),
		"malformed sig":   base + "?exp=" + strconv.FormatInt(exp, 10) + "&sig=invalid",
		"tampered sig":    valid + "00",
		"tampered expiry": strings.Replace(valid, "exp="+strconv.FormatInt(exp, 10), "exp="+strconv.FormatInt(exp+1, 10), 1),
		"expired":         buildGalleryAssetCapabilityURL("workspace-a", "overview.html", time.Now().Add(-time.Minute).Unix()),
		"cross workspace": strings.Replace(valid, "/workspace-a/", "/workspace-b/", 1),
		"cross file":      strings.Replace(valid, "/overview.html?", "/other.html?", 1),
	} {
		t.Run(name, func(t *testing.T) {
			testutil.Call(t, assets.ServeHTTP, httptest.NewRequest(http.MethodGet, assetURL, nil)).Want(http.StatusForbidden)
		})
	}
}

func TestServeGalleryRejectsUnsafePaths(t *testing.T) {
	root := t.TempDir()
	wsDir := filepath.Join(root, "workspace-a")
	otherDir := filepath.Join(root, "workspace-b")
	outsideDir := t.TempDir()
	writeGalleryTestFile(t, wsDir, "overview.html", []byte("overview"))
	writeGalleryTestFile(t, otherDir, "outside.html", []byte("other workspace"))
	writeGalleryTestFile(t, outsideDir, "outside.html", []byte("outside root"))
	linkGalleryTestFile(t, outsideDir, filepath.Join(root, "outside-workspace"))
	linkGalleryTestFile(t, otherDir, filepath.Join(root, "other-workspace"))
	linkGalleryTestFile(t, filepath.Join(otherDir, "outside.html"), filepath.Join(wsDir, "other-workspace.html"))
	linkGalleryTestFile(t, filepath.Join(outsideDir, "outside.html"), filepath.Join(wsDir, "outside-root.html"))
	if err := os.Mkdir(filepath.Join(wsDir, "directory.html"), 0700); err != nil {
		t.Fatal(err)
	}
	assets := galleryTestAssetRouter(&Handler{cfg: Config{GalleryRootDir: root}})
	exp := time.Now().Add(time.Hour).Unix()
	for _, tc := range []struct {
		slug, fileName string
		status         int
	}{
		{"..", "overview.html", http.StatusForbidden},
		{"workspace-a", "../overview.html", http.StatusForbidden},
		{"workspace-a", "dir/overview.html", http.StatusForbidden},
		{"workspace-a", `dir\overview.html`, http.StatusForbidden},
		{"workspace-a", ".env", http.StatusForbidden},
		{"workspace-a", "catalog.json", http.StatusForbidden},
		{"workspace-a", "notes.txt", http.StatusForbidden},
		{"workspace-a", "outside-root.html", http.StatusNotFound},
		{"workspace-a", "other-workspace.html", http.StatusNotFound},
		{"workspace-a", "directory.html", http.StatusNotFound},
		{"workspace-a", "missing.html", http.StatusNotFound},
		{"outside-workspace", "outside.html", http.StatusNotFound},
		{"other-workspace", "outside.html", http.StatusNotFound},
	} {
		t.Run(tc.slug+"/"+tc.fileName, func(t *testing.T) {
			assetURL := buildGalleryAssetCapabilityURL(tc.slug, tc.fileName, exp)
			testutil.Call(t, assets.ServeHTTP, httptest.NewRequest(http.MethodGet, assetURL, nil)).Want(tc.status)
		})
	}
}
