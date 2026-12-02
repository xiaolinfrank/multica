/**
 * Registry of workspace IDs whose LEAVE was initiated by THIS client.
 *
 * Marked in useLeaveWorkspace.onMutate. The realtime `member:removed`
 * handler checks it and no-ops for a self-initiated leave: the mutation flow
 * owns storage cleanup and navigation (both run after the LEAVE resolves),
 * and letting the handler react too would race that flow's navigation with
 * its own full-page relocate.
 *
 * Lifted only when the LEAVE fails — the membership still exists, so a later
 * external removal from the same workspace must be handled normally. On
 * success the mark is kept so the WS echo of our own leave is suppressed no
 * matter when it arrives.
 *
 * Module scope rather than React state because the realtime handler runs
 * outside the component tree. Per-tab by construction: other tabs/devices
 * have an empty registry, so their handlers process the event normally.
 */
const pendingLeaves = new Set<string>();

export function markWorkspaceLeavePending(workspaceId: string) {
  pendingLeaves.add(workspaceId);
}

export function unmarkWorkspaceLeavePending(workspaceId: string) {
  pendingLeaves.delete(workspaceId);
}

/** True if this client initiated a LEAVE for the workspace. */
export function isWorkspaceLeavePending(workspaceId: string): boolean {
  return pendingLeaves.has(workspaceId);
}
