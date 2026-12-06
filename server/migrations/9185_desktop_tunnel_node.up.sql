CREATE TABLE IF NOT EXISTS desktop_tunnel_node (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL,
    pat_id UUID,
    device_key TEXT NOT NULL,
    device_name TEXT NOT NULL DEFAULT '',
    headscale_node_name TEXT NOT NULL,
    headscale_node_id TEXT NOT NULL DEFAULT '',
    revoked_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
