CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_todo_item_module
    ON todo_item (workspace_id, module_id)
    WHERE deleted_at IS NULL AND module_id IS NOT NULL;
