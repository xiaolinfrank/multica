"use client";

import type { Workspace } from "../types";
import { useCurrentWorkspace } from "../paths/hooks";

/**
 * Workspace-level NAS integration flags. Stored inside `workspace.settings`
 * so the toggle travels with the workspace row rather than a separate table.
 */
export interface WorkspaceNasSettings {
  enabled: boolean;
}

/**
 * Reads `settings.nas_enabled` with a strict boolean check: only a literal
 * `true` enables NAS. Missing, legacy truthy values, and older servers that
 * never sent the key all mean "disabled".
 */
export function deriveWorkspaceNasSettings(
  workspace: Pick<Workspace, "settings"> | null | undefined,
): WorkspaceNasSettings {
  const settings = workspace?.settings as Record<string, unknown> | undefined;
  return { enabled: settings?.nas_enabled === true };
}

/**
 * Whether the current workspace has the NAS shared-directory integration on.
 * False outside a workspace route, so non-workspace surfaces never route
 * `/Volumes/*` paths to the shared NAS host.
 */
export function useWorkspaceNasEnabled(): boolean {
  return deriveWorkspaceNasSettings(useCurrentWorkspace()).enabled;
}
