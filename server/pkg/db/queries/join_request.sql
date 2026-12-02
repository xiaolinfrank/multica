-- Join requests against discoverable workspaces.
--
-- A request is the applicant's own row: they may read and cancel it, admins of
-- its workspace read and decide it. The partial unique index built by migration
-- 9179 keeps at most one pending request per (workspace, user); concluded rows
-- stay as history.

-- name: CreateWorkspaceJoinRequest :one
INSERT INTO workspace_join_request (workspace_id, user_id, message)
VALUES ($1, $2, $3)
RETURNING *;

-- name: GetWorkspaceJoinRequest :one
SELECT * FROM workspace_join_request
WHERE id = $1 AND workspace_id = $2;

-- name: GetWorkspaceJoinRequestWithUser :one
SELECT r.*,
       applicant.name       AS user_name,
       applicant.email      AS user_email,
       applicant.avatar_url AS user_avatar_url,
       reviewer.name        AS reviewer_name
FROM workspace_join_request r
JOIN "user" applicant ON applicant.id = r.user_id
LEFT JOIN "user" reviewer ON reviewer.id = r.reviewed_by
WHERE r.id = $1 AND r.workspace_id = $2;

-- name: ListWorkspaceJoinRequests :many
-- Admin view of one workspace's requests. An empty status_filter returns every
-- status so the UI can show recent decisions next to the pending queue.
SELECT r.*,
       applicant.name       AS user_name,
       applicant.email      AS user_email,
       applicant.avatar_url AS user_avatar_url,
       reviewer.name        AS reviewer_name
FROM workspace_join_request r
JOIN "user" applicant ON applicant.id = r.user_id
LEFT JOIN "user" reviewer ON reviewer.id = r.reviewed_by
WHERE r.workspace_id = $1
  AND (sqlc.arg('status_filter')::text = '' OR r.status = sqlc.arg('status_filter')::text)
ORDER BY r.created_at DESC
LIMIT sqlc.arg('page_limit') OFFSET sqlc.arg('page_offset');

-- name: CountWorkspaceJoinRequestsByStatus :one
-- total_count follows the filter (for pagination), pending_count is always the
-- workspace's whole pending queue (for the badge).
SELECT COUNT(*) FILTER (
         WHERE sqlc.arg('status_filter')::text = ''
            OR status = sqlc.arg('status_filter')::text
       ) AS total_count,
       COUNT(*) FILTER (WHERE status = 'pending') AS pending_count
FROM workspace_join_request
WHERE workspace_id = $1;

-- name: ListMyWorkspaceJoinRequests :many
-- The applicant's own request history, with the workspace identity and its
-- owner/admin names so each card renders without a second round trip.
SELECT r.*,
       w.name        AS workspace_name,
       w.slug        AS workspace_slug,
       w.avatar_url  AS workspace_avatar_url,
       w.description AS workspace_description,
       COALESCE((
         SELECT ARRAY_AGG(sub.name ORDER BY sub.role_rank, sub.name)::text[]
         FROM (
           SELECT u2.name,
                  CASE WHEN m2.role = 'owner' THEN 0 ELSE 1 END AS role_rank
           FROM member m2
           JOIN "user" u2 ON u2.id = m2.user_id
           WHERE m2.workspace_id = w.id AND m2.role IN ('owner', 'admin')
           ORDER BY role_rank, u2.name
           LIMIT 5
         ) sub
       ), ARRAY[]::text[])::text[] AS admin_names
FROM workspace_join_request r
JOIN workspace w ON w.id = r.workspace_id
WHERE r.user_id = $1
ORDER BY r.created_at DESC
LIMIT $2;

-- name: DecideWorkspaceJoinRequest :one
-- The status guard makes a decision one-shot: a second approve/reject matches
-- nothing, so a concurrent admin action can never overwrite the first.
UPDATE workspace_join_request
SET status = $3,
    reviewed_by = $4,
    reviewed_at = now(),
    review_note = $5,
    updated_at = now()
WHERE id = $1 AND workspace_id = $2 AND status = 'pending'
RETURNING *;

-- name: CancelWorkspaceJoinRequest :one
UPDATE workspace_join_request
SET status = 'cancelled', updated_at = now()
WHERE id = $1 AND user_id = $2 AND status = 'pending'
RETURNING *;

-- name: CancelPendingJoinRequestsForWorkspaceAndUser :exec
-- An invitation accept or share-link join supersedes any pending request, so
-- the applicant is never left with a dangling "waiting for approval" row.
UPDATE workspace_join_request
SET status = 'cancelled', updated_at = now()
WHERE workspace_id = $1 AND user_id = $2 AND status = 'pending';
