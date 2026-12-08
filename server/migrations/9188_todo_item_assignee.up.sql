-- Per-assignee rows for multi-assignee team todos with independent sign-off
-- completion (BayClaw fork). No foreign keys by repository rule; relationships
-- are validated in the handler and cleaned up in application code.
CREATE TABLE IF NOT EXISTS todo_item_assignee (
    todo_id           UUID NOT NULL,
    workspace_id      UUID NOT NULL,
    user_id           UUID NOT NULL,
    position          INTEGER NOT NULL DEFAULT 0,
    completed_at      TIMESTAMPTZ,
    completed_by_type TEXT CHECK (completed_by_type IS NULL OR completed_by_type IN ('member', 'agent')),
    completed_by_id   UUID,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (todo_id, user_id)
);

-- Backfill existing single-assignee todos so every todo has a matching row.
INSERT INTO todo_item_assignee (
    todo_id, workspace_id, user_id, position,
    completed_at, completed_by_type, completed_by_id, created_at
)
SELECT
    id,
    workspace_id,
    assignee_user_id,
    0,
    CASE WHEN status = 'done' THEN COALESCE(completed_at, updated_at) ELSE NULL END,
    CASE WHEN status = 'done' THEN completed_by_type ELSE NULL END,
    CASE WHEN status = 'done' THEN completed_by_id ELSE NULL END,
    created_at
FROM todo_item
ON CONFLICT (todo_id, user_id) DO NOTHING;
