-- Workspace discovery and the workspace-level NAS toggle.
--
-- discoverable defaults to TRUE so every existing workspace stays visible in
-- the discovery directory until an owner/admin opts out.
ALTER TABLE workspace
  ADD COLUMN IF NOT EXISTS discoverable BOOLEAN NOT NULL DEFAULT TRUE;

-- Only the Biomedical Innovation Center workspace had NAS enabled before the
-- toggle existed. The guard keeps this idempotent and preserves an explicit
-- value already stored there.
UPDATE workspace
SET settings = COALESCE(settings, '{}'::jsonb) || '{"nas_enabled": true}'::jsonb
WHERE slug = 'fosun-bio'
  AND NOT (COALESCE(settings, '{}'::jsonb) ? 'nas_enabled');
