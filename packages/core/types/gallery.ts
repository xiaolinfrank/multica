export interface PrototypeCredentials {
  account: string;
  password: string;
}

export interface GalleryScreen {
  id: string;
  name: string;
  summary: string;
  file?: string;
  asset_url?: string;
  credentials?: PrototypeCredentials;
}

export interface GalleryDiagram {
  id: string;
  file: string;
  asset_url?: string;
  title: string;
  short_title: string;
  caption: string;
  description: string;
}

export interface GalleryWork {
  id: string;
  name: string;
  tagline: string;
  summary: string;
  highlights: string[];
  screens: GalleryScreen[];
  diagrams?: GalleryDiagram[];
}

export interface GalleryCatalogResponse {
  works: GalleryWork[];
}
