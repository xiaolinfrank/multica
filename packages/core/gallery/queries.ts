import { queryOptions } from "@tanstack/react-query";
import { api } from "../api";

export const galleryKeys = {
  all: (wsId: string) => ["gallery", wsId] as const,
  catalog: (wsId: string) => [...galleryKeys.all(wsId), "catalog"] as const,
};

// Signed asset URLs are valid for four hours. Mark the catalog stale sooner
// so the next refetch can renew them before they expire.
const GALLERY_STALE_TIME_MS = 30 * 60 * 1000;

export function galleryCatalogOptions(wsId: string) {
  return queryOptions({
    queryKey: galleryKeys.catalog(wsId),
    queryFn: () => api.getGallery(wsId),
    enabled: !!wsId,
    staleTime: GALLERY_STALE_TIME_MS,
  });
}
