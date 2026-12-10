CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_todo_item_workspace_number
    ON todo_item (workspace_id, number)
    WHERE number > 0;
