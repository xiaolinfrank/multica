-- Main list: filter by workspace/status/assignee, sort by due date and position.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_todo_item_workspace_list
    ON todo_item (workspace_id, status, assignee_user_id, due_date, position)
    WHERE deleted_at IS NULL;
