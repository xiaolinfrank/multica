import type { GalleryWork } from "@multica/core/types";

export type { PrototypeCredentials, GalleryScreen, GalleryDiagram, GalleryWork } from "@multica/core/types";

export const GALLERY_DIAGRAM_WIDTH = 1536;
export const GALLERY_DIAGRAM_HEIGHT = 864;

// Workspace catalogs come from GET /api/gallery. This empty catalog is available to fixtures.
export const GALLERY_WORKS: GalleryWork[] = [];
