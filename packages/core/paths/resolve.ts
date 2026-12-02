import type { Workspace } from "../types";
import { useAuthStore } from "../auth";
import { paths } from "./paths";
import { useWorkspaceStartStore } from "./workspace-start-store";

/**
 * Priority (zero-workspace users discover first):
 *   no workspace                  → /workspaces/discover
 *   workspace + !hasOnboarded     → /onboarding
 *   workspace + hasOnboarded      → /<first.slug>/<preferred page>
 *
 * A user with zero workspaces — brand-new (`onboarded_at == null`) or a
 * returning user who left them all — lands on discovery. The page shows
 * pending invitations and join requests at the top, so it replaces the old
 * "create a workspace or log out" dead-end.
 *
 * V3 invariant: `onboarded_at != null` is the single source of truth for
 * "may access /<slug>/*". The web workspace layout and the desktop App.tsx
 * overlay decision both gate on this — sending an un-onboarded user
 * straight to /issues would just be redirected back to /onboarding by
 * the layout gate, costing a navigation round-trip. Check the zero-workspace
 * case first, then onboarded.
 *
 * Callers that need invitation-aware routing (callback / login) handle
 * the "un-onboarded with pending invites" branch themselves before calling
 * this resolver — this resolver only deals with the post-invite-check
 * destination.
 */
export function resolvePostAuthDestination(
  workspaces: Workspace[],
  hasOnboarded: boolean,
): string {
  const first = workspaces[0];
  if (!first) {
    return paths.discoverWorkspaces();
  }
  if (!hasOnboarded) {
    return paths.onboarding();
  }
  return preferredWorkspacePath(first.slug);
}

/**
 * Single source of truth: backed by `users.onboarded_at`, which
 * arrives with the user object on every auth response.
 */
export function useHasOnboarded(): boolean {
  return useAuthStore((s) => s.user?.onboarded_at != null);
}

/** Fresh entry only; explicit object links keep their own destination. */
export function preferredWorkspacePath(slug: string): string {
  return paths.workspace(slug, useWorkspaceStartStore.getState().page).root();
}
