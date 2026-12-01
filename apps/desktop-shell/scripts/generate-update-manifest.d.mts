export interface UpdateManifestArtifactTarget {
  url: string;
  sha256: string;
  size: number;
  kind: "macos-zip" | "windows-nsis";
  fallbackUrl?: string;
}

export interface UpdateManifestDocument {
  version: string;
  publishedAt?: string;
  notes?: string;
  targets: Record<string, UpdateManifestArtifactTarget>;
}

export interface BuildUpdateManifestOptions {
  dir: string;
  version: string;
  basePath?: string;
  notes?: string;
  publishedAt?: string;
}

export function buildUpdateManifestFromDir(
  options: BuildUpdateManifestOptions,
): UpdateManifestDocument;
