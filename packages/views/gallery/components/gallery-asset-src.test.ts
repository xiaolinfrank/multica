// @vitest-environment node
import { describe, expect, it } from "vitest";
import { galleryAssetSrc, galleryAssetUrl, resolveGalleryAssetUrl } from "./gallery-asset-src";

describe("galleryAssetSrc", () => {
  it("resolves to the site root from a workspace page", () => {
    expect(new URL(galleryAssetSrc("admin-console", false), "https://app.example.com/acme/gallery").href).toBe(
      "https://app.example.com/gallery/admin-console.html",
    );
  });

  it("resolves to the packaged renderer directory from the desktop entry document", () => {
    const entry = "file:///Applications/Multica.app/Contents/Resources/app.asar/out/renderer/index.html";
    expect(new URL(galleryAssetSrc("admin-console", true), entry).href).toBe(
      "file:///Applications/Multica.app/Contents/Resources/app.asar/out/renderer/gallery/admin-console.html",
    );
  });
});

describe("resolveGalleryAssetUrl", () => {
  const assetUrl = "/api/gallery/assets/acme/diagram.jpg?exp=1796750000&sig=a%2Bb";
  const file = "diagram.jpg";

  it("preserves the signed path for web and thin desktop", () => {
    expect(resolveGalleryAssetUrl(assetUrl, file, { apiBaseUrl: "" })).toBe(assetUrl);
    expect(resolveGalleryAssetUrl(assetUrl, file)).toBe(assetUrl);
  });

  it.each([assetUrl, assetUrl.slice(1)])("resolves %s against the classic desktop API base", (path) => {
    expect(resolveGalleryAssetUrl(path, file, { apiBaseUrl: "https://api.example.com/" })).toBe(
      `https://api.example.com${assetUrl}`,
    );
  });

  it.each(["https://assets.example.com", "HTTP://assets.example.com"])("preserves absolute URLs on %s", (origin) => {
    const absolute = `${origin}${assetUrl}`;
    expect(resolveGalleryAssetUrl(absolute, file, { apiBaseUrl: "https://api.example.com" })).toBe(absolute);
  });

  it.each([undefined, ""])("uses platform-specific static files when the URL is %j", (url) => {
    expect(resolveGalleryAssetUrl(url, file, { desktop: false })).toBe(galleryAssetUrl(file, false));
    expect(resolveGalleryAssetUrl(url, file, { desktop: true, apiBaseUrl: "https://api.example.com" })).toBe(
      galleryAssetUrl(file, true),
    );
    expect(galleryAssetUrl(file, false)).toBe(`/gallery/${file}`);
    expect(galleryAssetUrl(file, true)).toBe(`./gallery/${file}`);
  });
});