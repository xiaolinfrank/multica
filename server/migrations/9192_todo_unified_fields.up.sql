CREATE TABLE IF NOT EXISTS todo_workspace_counter (
    workspace_id UUID PRIMARY KEY,
    next_number INTEGER NOT NULL DEFAULT 0
);

ALTER TABLE todo_item
    ADD COLUMN IF NOT EXISTS number INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS due_time TEXT,
    ADD COLUMN IF NOT EXISTS remind_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS recurrence TEXT NOT NULL DEFAULT 'none',
    ADD COLUMN IF NOT EXISTS subtasks JSONB NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS tags TEXT[] NOT NULL DEFAULT '{}'::text[];

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'todo_item'::regclass AND conname = 'todo_item_due_time_check'
    ) THEN
        ALTER TABLE todo_item ADD CONSTRAINT todo_item_due_time_check
            CHECK (due_time IS NULL OR due_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$');
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'todo_item'::regclass AND conname = 'todo_item_recurrence_check'
    ) THEN
        ALTER TABLE todo_item ADD CONSTRAINT todo_item_recurrence_check
            CHECK (recurrence IN ('none', 'daily', 'weekdays', 'weekly', 'monthly'));
    END IF;
END $$;

WITH workspace_max AS (
    SELECT workspace_id, MAX(number) AS max_number
    FROM todo_item
    GROUP BY workspace_id
), numbered AS (
    SELECT t.id,
           GREATEST(m.max_number, COALESCE(c.next_number, 0))
               + ROW_NUMBER() OVER (PARTITION BY t.workspace_id ORDER BY t.created_at, t.id) AS number
    FROM todo_item t
    JOIN workspace_max m ON m.workspace_id = t.workspace_id
    LEFT JOIN todo_workspace_counter c ON c.workspace_id = t.workspace_id
    WHERE t.number = 0
)
UPDATE todo_item t
SET number = numbered.number
FROM numbered
WHERE t.id = numbered.id;

INSERT INTO todo_workspace_counter (workspace_id, next_number)
SELECT workspace_id, MAX(number) FROM todo_item GROUP BY workspace_id
ON CONFLICT (workspace_id) DO UPDATE
    SET next_number = GREATEST(todo_workspace_counter.next_number, EXCLUDED.next_number);
