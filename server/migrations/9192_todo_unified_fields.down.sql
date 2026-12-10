ALTER TABLE IF EXISTS todo_item
    DROP COLUMN IF EXISTS number,
    DROP COLUMN IF EXISTS due_time,
    DROP COLUMN IF EXISTS remind_at,
    DROP COLUMN IF EXISTS recurrence,
    DROP COLUMN IF EXISTS subtasks,
    DROP COLUMN IF EXISTS tags;

DROP TABLE IF EXISTS todo_workspace_counter;
