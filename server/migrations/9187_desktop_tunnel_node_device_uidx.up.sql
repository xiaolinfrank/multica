CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_desktop_tunnel_node_user_device_active
    ON desktop_tunnel_node (user_id, device_key)
    WHERE revoked_at IS NULL;
