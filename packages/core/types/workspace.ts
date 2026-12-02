/**
 * A guest (MUL-9420) sees only the projects in its `project_ids`, cannot edit
 * issue properties or run agents, and takes no seat.
 */
export type MemberRole = "owner" | "admin" | "member" | "guest";

export interface WorkspaceRepo {
  url: string;
  description?: string;
}

export interface Workspace {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  context: string | null;
  settings: Record<string, unknown>;
  repos: WorkspaceRepo[];
  issue_prefix: string;
  avatar_url: string | null;
  /**
   * Whether the workspace is listed in the workspace directory. Defaults to
   * true; absent only on responses from servers that predate discoverability,
   * which must be treated as discoverable.
   */
  discoverable?: boolean;
  created_at: string;
  updated_at: string;
  pinned_at?: string | null;
}

export interface CreateWorkspaceRequest {
  name: string;
  slug: string;
  description?: string;
  context?: string;
  issue_prefix?: string;
  /** Omit to accept the server default (true). */
  discoverable?: boolean;
}

export interface UpdateWorkspaceRequest {
  name?: string;
  description?: string;
  context?: string;
  settings?: Record<string, unknown>;
  repos?: WorkspaceRepo[];
  issue_prefix?: string;
  avatar_url?: string;
  discoverable?: boolean;
}

/**
 * One MCP server in the workspace's library.
 *
 * This is the WHOLE read shape: the stored configuration is write-only, so
 * urls, commands, headers, and env never leave the server for any role. UI
 * that needs to change an entry sends a replacement rather than editing what
 * it read back.
 *
 * `enabled` is only present on an AGENT's assignment list, where it is the
 * per-agent toggle; the workspace library listing has no binding to report.
 */
export interface WorkspaceMcpServer {
  id: string;
  workspace_id: string;
  name: string;
  transport: string;
  enabled?: boolean;
  /**
   * Live agents the entry is assigned to. Only the workspace library listing
   * carries it, and servers older than this field omit it.
   */
  agent_count?: number;
  created_at: string;
  updated_at: string;
}

export interface Member {
  id: string;
  workspace_id: string;
  user_id: string;
  role: MemberRole;
  created_at: string;
}

export interface User {
  id: string;
  name: string;
  email: string;
  avatar_url: string | null;
  onboarded_at: string | null;
  /**
   * JSONB payload from the server. Typed as `unknown` here so this module
   * stays independent of the questionnaire shape — the onboarding views
   * cast into `Partial<QuestionnaireAnswers>` when reading. Server always
   * returns an object (defaults to `{}`), never null.
   */
  onboarding_questionnaire: Record<string, unknown>;
  /** Preferred UI language. null means "follow client/system". */
  language: string | null;
  /**
   * Free-form self-description (role, stack, preferences). Injected into
   * the agent brief so coding agents have cheap, durable context about
   * who is requesting the work. Server always returns a string —
   * NOT NULL DEFAULT '' at the column level, empty when unset.
   */
  profile_description: string;
  /** Pinned IANA tz; null means "use browser-detected tz at render time". */
  timezone: string | null;
  /**
   * Free-form office presence status shown above the user's figure in the
   * Agent Office. Global to the user (not per workspace); server always
   * returns a string — NOT NULL DEFAULT '' at the column level.
   */
  custom_status: string;
  /**
   * Preset key behind the status ("" = free text). Routes the figure to a
   * floor zone; the server resolves the 2h expiry, so an expired status
   * reads back as "" here too.
   */
  custom_status_key: string;
  /**
   * Newest release whose What's new highlights the user has dismissed.
   * null = never dismissed; undefined = the server predates read tracking,
   * so the client must not auto-open the card (it would reappear forever).
   */
  whats_new_seen_version?: string | null;
  /**
   * "Star us on GitHub" prompt bookkeeping. An undefined count means the
   * server predates it, so the client must never show the prompt.
   */
  star_prompt_shown_count?: number;
  star_prompt_last_shown_at?: string | null;
  star_prompt_starred_at?: string | null;
  created_at: string;
  updated_at: string;
}

export interface MemberWithUser {
  id: string;
  workspace_id: string;
  user_id: string;
  role: MemberRole;
  created_at: string;
  name: string;
  email: string;
  avatar_url: string | null;
  /** User's office presence status; empty string when unset. */
  custom_status?: string;
  /** Preset key behind the status ("" = free text); empty when unset/expired. */
  custom_status_key?: string;
  /** The projects a guest can access. Absent for every other role. */
  project_ids?: string[];
}

export interface Invitation {
  id: string;
  workspace_id: string;
  inviter_id: string;
  invitee_email: string;
  invitee_user_id: string | null;
  role: MemberRole;
  status: "pending" | "accepted" | "declined" | "expired";
  created_at: string;
  updated_at: string;
  expires_at: string;
  inviter_name?: string;
  inviter_email?: string;
  workspace_name?: string;
  /** The projects a guest invitation grants. */
  project_ids?: string[];
}

export interface ShareLink {
  id: string;
  workspace_id: string;
  code: string;
  created_by: string;
  role: MemberRole;
  expires_at: string | null;
  max_uses: number | null;
  use_count: number;
  is_active: boolean;
  created_at: string;
  creator_name?: string;
  creator_email?: string;
}

export interface ShareLinkInfo {
  workspace_name: string;
  workspace_slug: string;
  creator_name?: string;
  role: MemberRole;
}

/** One workspace in the discoverable directory (`GET /api/workspaces/discover`). */
export interface DiscoverableWorkspace {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  avatar_url: string | null;
  member_count: number;
  /** Display names of up to five owners/admins. */
  admin_names: string[];
  membership_status: "member" | "pending" | "none";
  /** The caller's pending request, when `membership_status` is "pending". */
  pending_request_id?: string | null;
  /** The caller already has an unexpired email invitation for this workspace. */
  has_pending_invitation: boolean;
}

export interface DiscoverWorkspacesResponse {
  items: DiscoverableWorkspace[];
  total: number;
}

export type WorkspaceJoinRequestStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "cancelled";

/** A join request as seen by the workspace's admins. */
export interface WorkspaceJoinRequest {
  id: string;
  workspace_id: string;
  user_id: string;
  status: WorkspaceJoinRequestStatus;
  message: string;
  reviewed_by: string | null;
  reviewed_at: string | null;
  review_note: string;
  created_at: string;
  updated_at: string;
  user_name?: string;
  user_email?: string;
  user_avatar_url?: string | null;
  reviewer_name?: string | null;
}

/** A join request as seen by the applicant, with its workspace. */
export interface MyWorkspaceJoinRequest {
  id: string;
  workspace_id: string;
  workspace_name: string;
  workspace_slug: string;
  workspace_avatar_url: string | null;
  workspace_description: string | null;
  admin_names: string[];
  status: WorkspaceJoinRequestStatus;
  message: string;
  review_note: string;
  created_at: string;
  reviewed_at: string | null;
  updated_at: string;
}

export interface WorkspaceJoinRequestListResponse {
  items: WorkspaceJoinRequest[];
  total: number;
  pending_count: number;
}

export interface TransferWorkspaceOwnershipRequest {
  target_member_id: string;
  /** Role the current owner takes after the transfer. Defaults to "admin". */
  demote_self_to?: "admin" | "member";
}

export interface TransferWorkspaceOwnershipResponse {
  target: MemberWithUser;
  actor: MemberWithUser;
}
