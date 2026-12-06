CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_desktop_tunnel_node_user
    ON desktop_tunnel_node (user_id, created_at DESC);
