-- Agent/CLI retry deduplication.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_todo_item_idempotency
    ON todo_item (workspace_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL AND deleted_at IS NULL;
