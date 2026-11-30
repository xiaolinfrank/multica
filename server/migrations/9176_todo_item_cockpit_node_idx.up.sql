CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_todo_item_cockpit_node
    ON todo_item (workspace_id, linked_cockpit_node_id)
    WHERE deleted_at IS NULL AND linked_cockpit_node_id IS NOT NULL;
