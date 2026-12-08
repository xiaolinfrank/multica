import { z, type ZodType } from "zod";
import { type Logger, noopLogger } from "../logger";
import type { GalleryCatalogResponse } from "../types/gallery";

const galleryCredentialsSchema = z.object({
  account: z.string(),
  password: z.string(),
});

const galleryScreenSchema = z.object({
  id: z.string(),
  name: z.string(),
  summary: z.string(),
  file: z.string().optional(),
  asset_url: z.string().optional(),
  credentials: galleryCredentialsSchema.optional(),
});

const galleryDiagramSchema = z.object({
  id: z.string(),
  file: z.string(),
  asset_url: z.string().optional(),
  title: z.string(),
  short_title: z.string(),
  caption: z.string(),
  description: z.string(),
});

const galleryWorkSchema = z.object({
  id: z.string(),
  name: z.string(),
  tagline: z.string(),
  summary: z.string(),
  highlights: z.array(z.string()).default([]),
  screens: z.array(galleryScreenSchema),
  diagrams: z.array(galleryDiagramSchema).optional(),
});

const galleryCatalogResponseSchema = z.object({
  works: z.array(galleryWorkSchema).default([]),
});

export function parseGalleryCatalog(data: unknown): GalleryCatalogResponse {
  return parseWithFallback(data, galleryCatalogResponseSchema, { works: [] }, {
    endpoint: "GET /api/gallery",
  });
}

// Module-level logger for schema warnings. Defaults to no-op so test
// runs don't spam stderr; the platform layer wires a real logger via
// `setSchemaLogger` at app boot.
let schemaLogger: Logger = noopLogger;

export function setSchemaLogger(logger: Logger): void {
  schemaLogger = logger;
}

export interface ParseOptions {
  /** Endpoint identifier used in the warning log so we can grep for which
   *  contract drifted in production telemetry. */
  endpoint: string;
}

/**
 * Validate a JSON value parsed from an API response against a zod schema,
 * returning the parsed value on success or `fallback` on failure.
 *
 * On failure we log a warning with the endpoint and zod's structured error,
 * but never throw — the UI layer must keep rendering. This is the boundary
 * defense that turns "API contract drifted" from a white-screen incident
 * into a degraded-but-rendering page.
 *
 * The return type is anchored to `T` (inferred from `fallback`), not to the
 * schema's `z.infer` type. Schemas are intentionally **lenient** — string
 * enums kept as `z.string()` so an unknown enum value still parses, etc. —
 * so the parsed runtime value can be wider than the strict TS type at the
 * call site. The caller asserts compatibility by typing the fallback to the
 * expected `T`; downstream code is already responsible for handling unknown
 * enum values via `default`-bearing switches and optional chaining.
 *
 * See CLAUDE.md "API Response Compatibility" for when to reach for this.
 */
export function parseWithFallback<T>(
  data: unknown,
  schema: ZodType,
  fallback: T,
  opts: ParseOptions,
): T {
  const result = schema.safeParse(data);
  if (result.success) return result.data as T;
  schemaLogger.warn(
    `API response failed schema validation: ${opts.endpoint}`,
    {
      endpoint: opts.endpoint,
      issues: result.error.issues,
      received: data,
    },
  );
  return fallback;
}
