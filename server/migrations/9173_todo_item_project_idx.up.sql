-- Private project filtering and project aggregation.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_todo_item_project
    ON todo_item (workspace_id, project_id)
    WHERE project_id IS NOT NULL AND deleted_at IS NULL;
