CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_todo_item_assignee_workspace_user
    ON todo_item_assignee (workspace_id, user_id, todo_id);
