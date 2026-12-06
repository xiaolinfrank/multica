-- name: InsertDesktopTunnelNode :one
INSERT INTO desktop_tunnel_node (
    user_id,
    pat_id,
    device_key,
    device_name,
    headscale_node_name,
    headscale_node_id
) VALUES (
    $1,
    $2,
    $3,
    $4,
    $5,
    $6
)
RETURNING *;

-- name: ListActiveDesktopTunnelNodesByUser :many
SELECT *
FROM desktop_tunnel_node
WHERE user_id = $1
  AND revoked_at IS NULL
ORDER BY created_at DESC;

-- name: ListActiveDesktopTunnelNodesByUserAndDevice :many
SELECT *
FROM desktop_tunnel_node
WHERE user_id = $1
  AND device_key = $2
  AND revoked_at IS NULL
ORDER BY created_at DESC;

-- name: ListActiveDesktopTunnelNodesByPAT :many
SELECT *
FROM desktop_tunnel_node
WHERE user_id = $1
  AND pat_id = $2
  AND revoked_at IS NULL
ORDER BY created_at DESC;

-- name: MarkDesktopTunnelNodesRevokedByUserAndDevice :execrows
UPDATE desktop_tunnel_node
SET revoked_at = now(),
    updated_at = now()
WHERE user_id = $1
  AND device_key = $2
  AND revoked_at IS NULL;

-- name: MarkDesktopTunnelNodesRevokedByPAT :execrows
UPDATE desktop_tunnel_node
SET revoked_at = now(),
    updated_at = now()
WHERE user_id = $1
  AND pat_id = $2
  AND revoked_at IS NULL;

-- name: MarkAllDesktopTunnelNodesRevokedByUser :execrows
UPDATE desktop_tunnel_node
SET revoked_at = now(),
    updated_at = now()
WHERE user_id = $1
  AND revoked_at IS NULL;
