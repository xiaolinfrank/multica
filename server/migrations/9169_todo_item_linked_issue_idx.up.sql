-- Issue detail todo section and comment echo.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_todo_item_linked_issue
    ON todo_item (workspace_id, linked_issue_id, created_at)
    WHERE linked_issue_id IS NOT NULL AND deleted_at IS NULL;
