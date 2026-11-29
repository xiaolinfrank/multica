-- One todo per comment per mentioned member: edits and retries never duplicate.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_todo_item_source_comment_assignee
    ON todo_item (workspace_id, source_comment_id, assignee_user_id)
    WHERE source_comment_id IS NOT NULL AND deleted_at IS NULL;
