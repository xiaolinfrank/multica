-- Team todos (BayClaw fork). Every list/count/summary query shares the same
-- visibility and private-project predicates; change them together.

-- name: NextTodoNumber :one
-- Recover from a missing or stale counter using the highest reserved number.
INSERT INTO todo_workspace_counter (workspace_id, next_number)
VALUES (
    sqlc.arg('workspace_id'),
    COALESCE((SELECT MAX(t.number) FROM todo_item t
              WHERE t.workspace_id = sqlc.arg('workspace_id') AND t.number > 0), 0) + 1
)
ON CONFLICT (workspace_id) DO UPDATE
    SET next_number = GREATEST(todo_workspace_counter.next_number + 1, EXCLUDED.next_number)
RETURNING next_number;

-- name: CreateTodoItem :one
INSERT INTO todo_item (
    id, workspace_id, title, notes, status, priority, due_date, position,
    visibility, assignee_user_id, creator_type, creator_id, source_task_id,
    source_type, project_id, module_id, linked_issue_id, source_comment_id,
    linked_meeting_id, linked_work_item_id, linked_cockpit_node_id,
    promoted_issue_id, idempotency_key, number, due_time, remind_at, recurrence,
    subtasks, tags, completed_by_type, completed_by_id, completed_at
) VALUES (
    COALESCE(sqlc.narg('id')::uuid, gen_random_uuid()),
    sqlc.arg('workspace_id'),
    sqlc.arg('title'),
    sqlc.arg('notes'),
    COALESCE(sqlc.narg('status')::text, 'open'),
    COALESCE(sqlc.narg('priority')::text, 'none'),
    sqlc.narg('due_date'),
    sqlc.arg('position'),
    COALESCE(sqlc.narg('visibility')::text, 'workspace'),
    sqlc.arg('assignee_user_id'),
    sqlc.arg('creator_type'),
    sqlc.arg('creator_id'),
    sqlc.narg('source_task_id'),
    COALESCE(sqlc.narg('source_type')::text, 'manual'),
    sqlc.narg('project_id'),
    sqlc.narg('module_id'),
    sqlc.narg('linked_issue_id'),
    sqlc.narg('source_comment_id'),
    sqlc.narg('linked_meeting_id'),
    sqlc.narg('linked_work_item_id'),
    sqlc.narg('linked_cockpit_node_id'),
    sqlc.narg('promoted_issue_id'),
    sqlc.narg('idempotency_key'),
    sqlc.arg('number'),
    sqlc.narg('due_time'),
    sqlc.narg('remind_at'),
    COALESCE(sqlc.narg('recurrence')::text, 'none'),
    COALESCE(sqlc.narg('subtasks')::jsonb, '[]'::jsonb),
    COALESCE(sqlc.narg('tags')::text[], '{}'::text[]),
    sqlc.narg('completed_by_type'),
    sqlc.narg('completed_by_id'),
    sqlc.narg('completed_at')
)
RETURNING *;

-- name: ResolveCockpitNodeForTodoByID :one
-- Resolves any cockpit_node (L1, L2, L3, L4+) with its inherited project/module
-- binding, the L3 work-item ancestor (when any), and 1-based tree level for
-- validation and access checks.
WITH RECURSIVE cockpit_tree AS (
    SELECT n.id, n.parent_id, n.code, n.name, n.project_id, n.module_id,
           1 AS level, ARRAY[n.id] AS path, NULL::uuid AS work_item_id
    FROM cockpit_node n
    WHERE n.workspace_id = sqlc.arg('workspace_id') AND n.parent_id IS NULL
    UNION ALL
    SELECT n.id, n.parent_id, n.code, n.name,
           COALESCE(n.project_id, ct.project_id) AS project_id,
           COALESCE(n.module_id, ct.module_id) AS module_id,
           ct.level + 1 AS level,
           ct.path || n.id,
           CASE
               WHEN ct.level + 1 = 3 AND n.project_id IS NULL AND n.module_id IS NULL THEN n.id
               ELSE ct.work_item_id
           END AS work_item_id
    FROM cockpit_node n
    JOIN cockpit_tree ct ON n.parent_id = ct.id
    WHERE n.workspace_id = sqlc.arg('workspace_id') AND NOT (n.id = ANY(ct.path))
)
SELECT n.id, n.code, n.name,
       COALESCE(ct.project_id, n.project_id)::uuid AS resolved_project_id,
       COALESCE(ct.module_id, n.module_id)::uuid AS resolved_module_id,
       ct.work_item_id::uuid AS resolved_work_item_id,
       COALESCE(ct.level, 1)::int4 AS level
FROM cockpit_node n
LEFT JOIN cockpit_tree ct ON ct.id = n.id
WHERE n.workspace_id = sqlc.arg('workspace_id')
  AND n.id = sqlc.arg('id');

-- name: ResolveCockpitNodeForTodoByCode :one
WITH RECURSIVE cockpit_tree AS (
    SELECT n.id, n.parent_id, n.code, n.name, n.project_id, n.module_id,
           1 AS level, ARRAY[n.id] AS path, NULL::uuid AS work_item_id
    FROM cockpit_node n
    WHERE n.workspace_id = sqlc.arg('workspace_id') AND n.parent_id IS NULL
    UNION ALL
    SELECT n.id, n.parent_id, n.code, n.name,
           COALESCE(n.project_id, ct.project_id) AS project_id,
           COALESCE(n.module_id, ct.module_id) AS module_id,
           ct.level + 1 AS level,
           ct.path || n.id,
           CASE
               WHEN ct.level + 1 = 3 AND n.project_id IS NULL AND n.module_id IS NULL THEN n.id
               ELSE ct.work_item_id
           END AS work_item_id
    FROM cockpit_node n
    JOIN cockpit_tree ct ON n.parent_id = ct.id
    WHERE n.workspace_id = sqlc.arg('workspace_id') AND NOT (n.id = ANY(ct.path))
)
SELECT n.id, n.code, n.name,
       COALESCE(ct.project_id, n.project_id)::uuid AS resolved_project_id,
       COALESCE(ct.module_id, n.module_id)::uuid AS resolved_module_id,
       ct.work_item_id::uuid AS resolved_work_item_id,
       COALESCE(ct.level, 1)::int4 AS level
FROM cockpit_node n
LEFT JOIN cockpit_tree ct ON ct.id = n.id
WHERE n.workspace_id = sqlc.arg('workspace_id')
  AND lower(n.code) = lower(sqlc.arg('code'))
LIMIT 1;

-- name: GetCockpitNodeByProjectIDForTodo :one
SELECT id
FROM cockpit_node
WHERE workspace_id = sqlc.arg('workspace_id')
  AND project_id = sqlc.arg('project_id')
  AND module_id IS NULL
ORDER BY position, id
LIMIT 1;

-- name: GetTodoItemByID :one
WITH RECURSIVE cockpit_tree AS (
    SELECT n.id, n.parent_id, n.project_id, 1 AS level, ARRAY[n.id] AS path
    FROM cockpit_node n
    WHERE n.workspace_id = sqlc.arg('workspace_id') AND n.parent_id IS NULL
    UNION ALL
    SELECT n.id, n.parent_id, COALESCE(n.project_id, ct.project_id) AS project_id, ct.level + 1 AS level, ct.path || n.id
    FROM cockpit_node n
    JOIN cockpit_tree ct ON n.parent_id = ct.id
    WHERE n.workspace_id = sqlc.arg('workspace_id') AND NOT (n.id = ANY(ct.path))
)
SELECT t.id, t.workspace_id, t.title, t.notes, t.status, t.priority,
       t.due_date, t.position, t.visibility, t.assignee_user_id,
       t.creator_type, t.creator_id, t.source_task_id,
       t.completed_by_type, t.completed_by_id, t.completed_at,
       t.source_type, t.project_id, t.module_id, t.linked_issue_id, t.source_comment_id,
       t.linked_meeting_id, t.linked_work_item_id, t.linked_cockpit_node_id, t.promoted_issue_id,
       t.idempotency_key, t.revision, t.created_at, t.updated_at, t.deleted_at,
       t.number, t.due_time, t.remind_at, t.recurrence, t.subtasks, t.tags,
       m.title AS module_title,
       li.number AS linked_issue_number,
       li.title AS linked_issue_title,
       COALESCE(li.project_id, m.project_id, ct_wi.project_id, ct_cn.project_id, t.project_id)::uuid AS effective_project_id,
       wi.code AS linked_work_item_code,
       wi.name AS linked_work_item_name,
       cn.code AS linked_cockpit_node_code,
       cn.name AS linked_cockpit_node_name,
       COALESCE(ct_cn.level, 0)::int4 AS linked_cockpit_node_level,
       pi.number AS promoted_issue_number,
       pi.title AS promoted_issue_title
FROM todo_item t
LEFT JOIN module m ON m.id = t.module_id AND m.workspace_id = t.workspace_id
LEFT JOIN issue li ON li.id = t.linked_issue_id
LEFT JOIN issue pi ON pi.id = t.promoted_issue_id
LEFT JOIN cockpit_node wi ON wi.id = t.linked_work_item_id AND wi.workspace_id = t.workspace_id
LEFT JOIN cockpit_tree ct_wi ON ct_wi.id = wi.id
LEFT JOIN cockpit_node cn ON cn.id = t.linked_cockpit_node_id AND cn.workspace_id = t.workspace_id
LEFT JOIN cockpit_tree ct_cn ON ct_cn.id = cn.id
WHERE t.id = sqlc.arg('id')
  AND t.workspace_id = sqlc.arg('workspace_id')
  AND t.deleted_at IS NULL;

-- name: GetTodoItemByNumber :one
WITH RECURSIVE cockpit_tree AS (
    SELECT n.id, n.parent_id, n.project_id, 1 AS level, ARRAY[n.id] AS path
    FROM cockpit_node n
    WHERE n.workspace_id = sqlc.arg('workspace_id') AND n.parent_id IS NULL
    UNION ALL
    SELECT n.id, n.parent_id, COALESCE(n.project_id, ct.project_id) AS project_id, ct.level + 1 AS level, ct.path || n.id
    FROM cockpit_node n
    JOIN cockpit_tree ct ON n.parent_id = ct.id
    WHERE n.workspace_id = sqlc.arg('workspace_id') AND NOT (n.id = ANY(ct.path))
)
SELECT t.id, t.workspace_id, t.title, t.notes, t.status, t.priority,
       t.due_date, t.position, t.visibility, t.assignee_user_id,
       t.creator_type, t.creator_id, t.source_task_id,
       t.completed_by_type, t.completed_by_id, t.completed_at,
       t.source_type, t.project_id, t.module_id, t.linked_issue_id, t.source_comment_id,
       t.linked_meeting_id, t.linked_work_item_id, t.linked_cockpit_node_id, t.promoted_issue_id,
       t.idempotency_key, t.revision, t.created_at, t.updated_at, t.deleted_at,
       t.number, t.due_time, t.remind_at, t.recurrence, t.subtasks, t.tags,
       m.title AS module_title,
       li.number AS linked_issue_number,
       li.title AS linked_issue_title,
       COALESCE(li.project_id, m.project_id, ct_wi.project_id, ct_cn.project_id, t.project_id)::uuid AS effective_project_id,
       wi.code AS linked_work_item_code,
       wi.name AS linked_work_item_name,
       cn.code AS linked_cockpit_node_code,
       cn.name AS linked_cockpit_node_name,
       COALESCE(ct_cn.level, 0)::int4 AS linked_cockpit_node_level,
       pi.number AS promoted_issue_number,
       pi.title AS promoted_issue_title
FROM todo_item t
LEFT JOIN module m ON m.id = t.module_id AND m.workspace_id = t.workspace_id
LEFT JOIN issue li ON li.id = t.linked_issue_id
LEFT JOIN issue pi ON pi.id = t.promoted_issue_id
LEFT JOIN cockpit_node wi ON wi.id = t.linked_work_item_id AND wi.workspace_id = t.workspace_id
LEFT JOIN cockpit_tree ct_wi ON ct_wi.id = wi.id
LEFT JOIN cockpit_node cn ON cn.id = t.linked_cockpit_node_id AND cn.workspace_id = t.workspace_id
LEFT JOIN cockpit_tree ct_cn ON ct_cn.id = cn.id
WHERE t.workspace_id = sqlc.arg('workspace_id')
  AND t.number = sqlc.arg('number')
  AND t.number > 0
  AND t.deleted_at IS NULL;

-- name: GetTodoItemByIdempotencyKey :one
SELECT * FROM todo_item
WHERE workspace_id = sqlc.arg('workspace_id')
  AND idempotency_key = sqlc.arg('idempotency_key')
  AND deleted_at IS NULL;

-- name: HaveTodoRecurrenceSuccessor :one
-- A deleted successor still consumes its predecessor's recurrence key.
SELECT EXISTS (
    SELECT 1 FROM todo_item
    WHERE workspace_id = sqlc.arg('workspace_id')
      AND idempotency_key = sqlc.arg('idempotency_key')
);

-- name: ListCommentMentionTodoItems :many
SELECT * FROM todo_item
WHERE workspace_id = sqlc.arg('workspace_id')
  AND source_comment_id = sqlc.arg('source_comment_id')
  AND source_type = 'comment_mention'
  AND deleted_at IS NULL
ORDER BY created_at ASC, id ASC;

-- name: ListTodoItemAssigneesByTodoIDs :many
SELECT todo_id, workspace_id, user_id, position, completed_at, completed_by_type, completed_by_id, created_at
FROM todo_item_assignee
WHERE workspace_id = sqlc.arg('workspace_id')
  AND todo_id = ANY(sqlc.arg('todo_ids')::uuid[])
ORDER BY todo_id, position ASC, created_at ASC, user_id ASC;

-- name: ListTodoItemAssignees :many
SELECT todo_id, workspace_id, user_id, position, completed_at, completed_by_type, completed_by_id, created_at
FROM todo_item_assignee
WHERE workspace_id = sqlc.arg('workspace_id')
  AND todo_id = sqlc.arg('todo_id')
ORDER BY position ASC, created_at ASC, user_id ASC;

-- name: SeedTodoItemAssignee :exec
INSERT INTO todo_item_assignee (
    todo_id, workspace_id, user_id, position,
    completed_at, completed_by_type, completed_by_id
) VALUES (
    sqlc.arg('todo_id'),
    sqlc.arg('workspace_id'),
    sqlc.arg('user_id'),
    sqlc.arg('position'),
    sqlc.narg('completed_at'),
    sqlc.narg('completed_by_type'),
    sqlc.narg('completed_by_id')
)
ON CONFLICT (todo_id, user_id) DO NOTHING;

-- name: UpsertTodoItemAssignee :one
INSERT INTO todo_item_assignee (
    todo_id, workspace_id, user_id, position
) VALUES (
    sqlc.arg('todo_id'),
    sqlc.arg('workspace_id'),
    sqlc.arg('user_id'),
    sqlc.arg('position')
)
ON CONFLICT (todo_id, user_id) DO UPDATE
    SET position = EXCLUDED.position
RETURNING *;

-- name: DeleteRemovedTodoItemAssignees :exec
DELETE FROM todo_item_assignee
WHERE workspace_id = sqlc.arg('workspace_id')
  AND todo_id = sqlc.arg('todo_id')
  AND NOT (user_id = ANY(sqlc.arg('keep_user_ids')::uuid[]));

-- name: CompleteTodoItemAssignee :execrows
UPDATE todo_item_assignee
SET completed_at = now(),
    completed_by_type = sqlc.arg('completed_by_type')::text,
    completed_by_id = sqlc.arg('completed_by_id')::uuid
WHERE workspace_id = sqlc.arg('workspace_id')
  AND todo_id = sqlc.arg('todo_id')
  AND user_id = sqlc.arg('user_id')
  AND completed_at IS NULL;

-- name: CompleteAllTodoItemAssignees :execrows
UPDATE todo_item_assignee
SET completed_at = now(),
    completed_by_type = sqlc.arg('completed_by_type')::text,
    completed_by_id = sqlc.arg('completed_by_id')::uuid
WHERE workspace_id = sqlc.arg('workspace_id')
  AND todo_id = sqlc.arg('todo_id')
  AND completed_at IS NULL;

-- name: ReopenTodoItemAssignee :execrows
UPDATE todo_item_assignee
SET completed_at = NULL,
    completed_by_type = NULL,
    completed_by_id = NULL
WHERE workspace_id = sqlc.arg('workspace_id')
  AND todo_id = sqlc.arg('todo_id')
  AND user_id = sqlc.arg('user_id')
  AND completed_at IS NOT NULL;

-- name: ReopenAllTodoItemAssignees :execrows
UPDATE todo_item_assignee
SET completed_at = NULL,
    completed_by_type = NULL,
    completed_by_id = NULL
WHERE workspace_id = sqlc.arg('workspace_id')
  AND todo_id = sqlc.arg('todo_id')
  AND completed_at IS NOT NULL;

-- name: LockTodoItemForUpdate :one
SELECT * FROM todo_item
WHERE id = sqlc.arg('id')
  AND workspace_id = sqlc.arg('workspace_id')
  AND deleted_at IS NULL
FOR UPDATE;

-- name: TouchTodoItemRevision :one
UPDATE todo_item
SET revision = revision + 1,
    updated_at = now()
WHERE id = sqlc.arg('id')
  AND workspace_id = sqlc.arg('workspace_id')
  AND deleted_at IS NULL
RETURNING *;

-- name: ListTodoItems :many
WITH RECURSIVE cockpit_tree AS (
    SELECT n.id, n.parent_id, n.project_id, 1 AS level, ARRAY[n.id] AS path
    FROM cockpit_node n
    WHERE n.workspace_id = sqlc.arg('workspace_id') AND n.parent_id IS NULL
    UNION ALL
    SELECT n.id, n.parent_id, COALESCE(n.project_id, ct.project_id) AS project_id, ct.level + 1 AS level, ct.path || n.id
    FROM cockpit_node n
    JOIN cockpit_tree ct ON n.parent_id = ct.id
    WHERE n.workspace_id = sqlc.arg('workspace_id') AND NOT (n.id = ANY(ct.path))
)
SELECT t.id, t.workspace_id, t.title, t.notes, t.status, t.priority,
       t.due_date, t.position, t.visibility, t.assignee_user_id,
       t.creator_type, t.creator_id, t.source_task_id,
       t.completed_by_type, t.completed_by_id, t.completed_at,
       t.source_type, t.project_id, t.module_id, t.linked_issue_id, t.source_comment_id,
       t.linked_meeting_id, t.linked_work_item_id, t.linked_cockpit_node_id, t.promoted_issue_id,
       t.idempotency_key, t.revision, t.created_at, t.updated_at, t.deleted_at,
       t.number, t.due_time, t.remind_at, t.recurrence, t.subtasks, t.tags,
       m.title AS module_title,
       li.number AS linked_issue_number,
       li.title AS linked_issue_title,
       COALESCE(li.project_id, m.project_id, ct_wi.project_id, ct_cn.project_id, t.project_id)::uuid AS effective_project_id,
       wi.code AS linked_work_item_code,
       wi.name AS linked_work_item_name,
       cn.code AS linked_cockpit_node_code,
       cn.name AS linked_cockpit_node_name,
       COALESCE(ct_cn.level, 0)::int4 AS linked_cockpit_node_level,
       pi.number AS promoted_issue_number,
       pi.title AS promoted_issue_title
FROM todo_item t
LEFT JOIN module m ON m.id = t.module_id AND m.workspace_id = t.workspace_id
LEFT JOIN issue li ON li.id = t.linked_issue_id
LEFT JOIN issue pi ON pi.id = t.promoted_issue_id
LEFT JOIN cockpit_node wi ON wi.id = t.linked_work_item_id AND wi.workspace_id = t.workspace_id
LEFT JOIN cockpit_tree ct_wi ON ct_wi.id = wi.id
LEFT JOIN cockpit_node cn ON cn.id = t.linked_cockpit_node_id AND cn.workspace_id = t.workspace_id
LEFT JOIN cockpit_tree ct_cn ON ct_cn.id = cn.id
WHERE t.workspace_id = sqlc.arg('workspace_id')
  AND t.deleted_at IS NULL
  AND (
      sqlc.narg('assignee_user_id')::uuid IS NULL
      OR EXISTS (
          SELECT 1 FROM todo_item_assignee ta
          WHERE ta.todo_id = t.id
            AND ta.workspace_id = t.workspace_id
            AND ta.user_id = sqlc.narg('assignee_user_id')::uuid
            AND (
                sqlc.narg('status')::text IS NULL
                OR (sqlc.narg('status')::text = 'open' AND t.status = 'open' AND ta.completed_at IS NULL)
                OR (sqlc.narg('status')::text = 'done' AND (t.status = 'done' OR (t.status = 'open' AND ta.completed_at IS NOT NULL)))
                OR (sqlc.narg('status')::text = 'cancelled' AND t.status = 'cancelled')
            )
      )
  )
  AND (
      sqlc.narg('assignee_user_id')::uuid IS NOT NULL
      OR sqlc.narg('status')::text IS NULL
      OR t.status = sqlc.narg('status')::text
  )
  AND (
      sqlc.narg('exclude_assignee_user_id')::uuid IS NULL
      OR EXISTS (
          SELECT 1 FROM todo_item_assignee ta
          WHERE ta.todo_id = t.id
            AND ta.workspace_id = t.workspace_id
            AND ta.user_id <> sqlc.narg('exclude_assignee_user_id')::uuid
      )
  )
  AND (sqlc.narg('creator_type')::text IS NULL OR t.creator_type = sqlc.narg('creator_type'))
  AND (sqlc.narg('creator_id')::uuid IS NULL OR t.creator_id = sqlc.narg('creator_id'))
  AND (sqlc.narg('project_id')::uuid IS NULL OR COALESCE(li.project_id, m.project_id, ct_wi.project_id, ct_cn.project_id, t.project_id) = sqlc.narg('project_id'))
  AND (sqlc.narg('module_id')::uuid IS NULL OR t.module_id = sqlc.narg('module_id'))
  AND (sqlc.narg('linked_issue_id')::uuid IS NULL OR t.linked_issue_id = sqlc.narg('linked_issue_id'))
  AND (sqlc.narg('linked_work_item_id')::uuid IS NULL OR t.linked_work_item_id = sqlc.narg('linked_work_item_id'))
  AND (sqlc.narg('linked_cockpit_node_id')::uuid IS NULL OR t.linked_cockpit_node_id = sqlc.narg('linked_cockpit_node_id') OR sqlc.narg('linked_cockpit_node_id')::uuid = ANY(ct_cn.path))
  AND (sqlc.narg('source_comment_id')::uuid IS NULL OR t.source_comment_id = sqlc.narg('source_comment_id'))
  AND (sqlc.narg('source_type')::text IS NULL OR t.source_type = sqlc.narg('source_type'))
  AND (sqlc.narg('priority')::text IS NULL OR t.priority = sqlc.narg('priority'))
  AND (sqlc.narg('visibility')::text IS NULL OR t.visibility = sqlc.narg('visibility'))
  AND (sqlc.narg('tag')::text IS NULL OR sqlc.narg('tag')::text = ANY(t.tags))
  AND (
      (sqlc.narg('q')::text IS NULL AND sqlc.narg('q_number')::int4 IS NULL)
      OR t.number = sqlc.narg('q_number')::int4
      OR t.title ILIKE '%' || sqlc.narg('q')::text || '%'
      OR t.notes ILIKE '%' || sqlc.narg('q')::text || '%'
      OR EXISTS (SELECT 1 FROM unnest(t.tags) AS tag WHERE tag ILIKE '%' || sqlc.narg('q')::text || '%')
  )
  -- Private todos are visible only to their human creator.
  AND (t.visibility = 'workspace' OR (t.creator_type = 'member' AND t.creator_id = sqlc.arg('viewer_user_id')))
  -- Private projects the viewer cannot see (MUL-8472).
  AND (sqlc.narg('hidden_project_ids')::uuid[] IS NULL OR NOT (COALESCE(li.project_id, m.project_id, ct_wi.project_id, ct_cn.project_id, t.project_id, '00000000-0000-0000-0000-000000000000'::uuid) = ANY(sqlc.narg('hidden_project_ids')::uuid[])))
ORDER BY CASE WHEN t.due_date IS NULL THEN 1 ELSE 0 END, t.due_date ASC, t.position ASC, t.created_at DESC
LIMIT sqlc.arg('limit') OFFSET sqlc.arg('offset');

-- name: CountTodoItems :one
WITH RECURSIVE cockpit_tree AS (
    SELECT n.id, n.parent_id, n.project_id, ARRAY[n.id] AS path
    FROM cockpit_node n
    WHERE n.workspace_id = sqlc.arg('workspace_id') AND n.parent_id IS NULL
    UNION ALL
    SELECT n.id, n.parent_id, COALESCE(n.project_id, ct.project_id) AS project_id, ct.path || n.id
    FROM cockpit_node n
    JOIN cockpit_tree ct ON n.parent_id = ct.id
    WHERE n.workspace_id = sqlc.arg('workspace_id') AND NOT (n.id = ANY(ct.path))
)
SELECT count(*)
FROM todo_item t
LEFT JOIN module m ON m.id = t.module_id AND m.workspace_id = t.workspace_id
LEFT JOIN issue li ON li.id = t.linked_issue_id
LEFT JOIN cockpit_tree ct_wi ON ct_wi.id = t.linked_work_item_id
LEFT JOIN cockpit_tree ct_cn ON ct_cn.id = t.linked_cockpit_node_id
WHERE t.workspace_id = sqlc.arg('workspace_id')
  AND t.deleted_at IS NULL
  AND (
      sqlc.narg('assignee_user_id')::uuid IS NULL
      OR EXISTS (
          SELECT 1 FROM todo_item_assignee ta
          WHERE ta.todo_id = t.id
            AND ta.workspace_id = t.workspace_id
            AND ta.user_id = sqlc.narg('assignee_user_id')::uuid
            AND (
                sqlc.narg('status')::text IS NULL
                OR (sqlc.narg('status')::text = 'open' AND t.status = 'open' AND ta.completed_at IS NULL)
                OR (sqlc.narg('status')::text = 'done' AND (t.status = 'done' OR (t.status = 'open' AND ta.completed_at IS NOT NULL)))
                OR (sqlc.narg('status')::text = 'cancelled' AND t.status = 'cancelled')
            )
      )
  )
  AND (
      sqlc.narg('assignee_user_id')::uuid IS NOT NULL
      OR sqlc.narg('status')::text IS NULL
      OR t.status = sqlc.narg('status')::text
  )
  AND (
      sqlc.narg('exclude_assignee_user_id')::uuid IS NULL
      OR EXISTS (
          SELECT 1 FROM todo_item_assignee ta
          WHERE ta.todo_id = t.id
            AND ta.workspace_id = t.workspace_id
            AND ta.user_id <> sqlc.narg('exclude_assignee_user_id')::uuid
      )
  )
  AND (sqlc.narg('creator_type')::text IS NULL OR t.creator_type = sqlc.narg('creator_type'))
  AND (sqlc.narg('creator_id')::uuid IS NULL OR t.creator_id = sqlc.narg('creator_id'))
  AND (sqlc.narg('project_id')::uuid IS NULL OR COALESCE(li.project_id, m.project_id, ct_wi.project_id, ct_cn.project_id, t.project_id) = sqlc.narg('project_id'))
  AND (sqlc.narg('module_id')::uuid IS NULL OR t.module_id = sqlc.narg('module_id'))
  AND (sqlc.narg('linked_issue_id')::uuid IS NULL OR t.linked_issue_id = sqlc.narg('linked_issue_id'))
  AND (sqlc.narg('linked_work_item_id')::uuid IS NULL OR t.linked_work_item_id = sqlc.narg('linked_work_item_id'))
  AND (sqlc.narg('linked_cockpit_node_id')::uuid IS NULL OR t.linked_cockpit_node_id = sqlc.narg('linked_cockpit_node_id') OR sqlc.narg('linked_cockpit_node_id')::uuid = ANY(ct_cn.path))
  AND (sqlc.narg('source_comment_id')::uuid IS NULL OR t.source_comment_id = sqlc.narg('source_comment_id'))
  AND (sqlc.narg('source_type')::text IS NULL OR t.source_type = sqlc.narg('source_type'))
  AND (sqlc.narg('priority')::text IS NULL OR t.priority = sqlc.narg('priority'))
  AND (sqlc.narg('visibility')::text IS NULL OR t.visibility = sqlc.narg('visibility'))
  AND (sqlc.narg('tag')::text IS NULL OR sqlc.narg('tag')::text = ANY(t.tags))
  AND (
      (sqlc.narg('q')::text IS NULL AND sqlc.narg('q_number')::int4 IS NULL)
      OR t.number = sqlc.narg('q_number')::int4
      OR t.title ILIKE '%' || sqlc.narg('q')::text || '%'
      OR t.notes ILIKE '%' || sqlc.narg('q')::text || '%'
      OR EXISTS (SELECT 1 FROM unnest(t.tags) AS tag WHERE tag ILIKE '%' || sqlc.narg('q')::text || '%')
  )
  AND (t.visibility = 'workspace' OR (t.creator_type = 'member' AND t.creator_id = sqlc.arg('viewer_user_id')))
  AND (sqlc.narg('hidden_project_ids')::uuid[] IS NULL OR NOT (COALESCE(li.project_id, m.project_id, ct_wi.project_id, ct_cn.project_id, t.project_id, '00000000-0000-0000-0000-000000000000'::uuid) = ANY(sqlc.narg('hidden_project_ids')::uuid[])));

-- name: GetTodoSummary :one
WITH RECURSIVE cockpit_tree AS (
    SELECT n.id, n.parent_id, n.project_id, ARRAY[n.id] AS path
    FROM cockpit_node n
    WHERE n.workspace_id = sqlc.arg('workspace_id') AND n.parent_id IS NULL
    UNION ALL
    SELECT n.id, n.parent_id, COALESCE(n.project_id, ct.project_id) AS project_id, ct.path || n.id
    FROM cockpit_node n
    JOIN cockpit_tree ct ON n.parent_id = ct.id
    WHERE n.workspace_id = sqlc.arg('workspace_id') AND NOT (n.id = ANY(ct.path))
)
SELECT
    count(*) FILTER (
        WHERE t.status = 'open'
          AND EXISTS (
              SELECT 1 FROM todo_item_assignee ta
              WHERE ta.todo_id = t.id
                AND ta.workspace_id = t.workspace_id
                AND ta.user_id = sqlc.arg('viewer_user_id')::uuid
                AND ta.completed_at IS NULL
          )
    ) AS my_open,
    count(*) FILTER (
        WHERE t.status = 'open'
          AND t.due_date < CURRENT_DATE
          AND EXISTS (
              SELECT 1 FROM todo_item_assignee ta
              WHERE ta.todo_id = t.id
                AND ta.workspace_id = t.workspace_id
                AND ta.user_id = sqlc.arg('viewer_user_id')::uuid
                AND ta.completed_at IS NULL
          )
    ) AS my_overdue,
    count(*) FILTER (
        WHERE t.status = 'open'
          AND t.creator_type = 'agent'
          AND EXISTS (
              SELECT 1 FROM todo_item_assignee ta
              WHERE ta.todo_id = t.id
                AND ta.workspace_id = t.workspace_id
                AND ta.user_id = sqlc.arg('viewer_user_id')::uuid
                AND ta.completed_at IS NULL
          )
    ) AS from_agents_open,
    count(*) FILTER (
        WHERE t.status = 'open'
          AND t.creator_type = 'member'
          AND t.creator_id = sqlc.arg('viewer_user_id')::uuid
          AND EXISTS (
              SELECT 1 FROM todo_item_assignee ta
              WHERE ta.todo_id = t.id
                AND ta.workspace_id = t.workspace_id
                AND ta.user_id <> sqlc.arg('viewer_user_id')::uuid
          )
    ) AS assigned_by_me_open,
    count(*) FILTER (WHERE t.status = 'open') AS workspace_open
FROM todo_item t
LEFT JOIN module m ON m.id = t.module_id AND m.workspace_id = t.workspace_id
LEFT JOIN issue li ON li.id = t.linked_issue_id
LEFT JOIN cockpit_tree ct_wi ON ct_wi.id = t.linked_work_item_id
LEFT JOIN cockpit_tree ct_cn ON ct_cn.id = t.linked_cockpit_node_id
WHERE t.workspace_id = sqlc.arg('workspace_id')
  AND t.deleted_at IS NULL
  AND (t.visibility = 'workspace' OR (t.creator_type = 'member' AND t.creator_id = sqlc.arg('viewer_user_id')))
  AND (sqlc.narg('hidden_project_ids')::uuid[] IS NULL OR NOT (COALESCE(li.project_id, m.project_id, ct_wi.project_id, ct_cn.project_id, t.project_id, '00000000-0000-0000-0000-000000000000'::uuid) = ANY(sqlc.narg('hidden_project_ids')::uuid[])));

-- name: UpdateTodoItem :one
UPDATE todo_item
SET title = COALESCE(sqlc.narg('title')::text, title),
    notes = COALESCE(sqlc.narg('notes')::text, notes),
    priority = COALESCE(sqlc.narg('priority')::text, priority),
    due_date = CASE WHEN sqlc.arg('clear_due_date')::bool THEN NULL ELSE COALESCE(sqlc.narg('due_date')::date, due_date) END,
    due_time = CASE WHEN sqlc.arg('clear_due_time')::bool THEN NULL ELSE COALESCE(sqlc.narg('due_time')::text, due_time) END,
    remind_at = CASE WHEN sqlc.arg('clear_remind_at')::bool THEN NULL ELSE COALESCE(sqlc.narg('remind_at')::timestamptz, remind_at) END,
    recurrence = COALESCE(sqlc.narg('recurrence')::text, recurrence),
    subtasks = COALESCE(sqlc.narg('subtasks')::jsonb, subtasks),
    tags = COALESCE(sqlc.narg('tags')::text[], tags),
    assignee_user_id = COALESCE(sqlc.narg('assignee_user_id')::uuid, assignee_user_id),
    visibility = COALESCE(sqlc.narg('visibility')::text, visibility),
    project_id = CASE WHEN sqlc.arg('clear_project_id')::bool THEN NULL ELSE COALESCE(sqlc.narg('project_id')::uuid, project_id) END,
    module_id = CASE WHEN sqlc.arg('clear_module_id')::bool THEN NULL ELSE COALESCE(sqlc.narg('module_id')::uuid, module_id) END,
    linked_issue_id = CASE WHEN sqlc.arg('clear_linked_issue_id')::bool THEN NULL ELSE COALESCE(sqlc.narg('linked_issue_id')::uuid, linked_issue_id) END,
    linked_work_item_id = CASE WHEN sqlc.arg('clear_linked_work_item_id')::bool THEN NULL ELSE COALESCE(sqlc.narg('linked_work_item_id')::uuid, linked_work_item_id) END,
    linked_cockpit_node_id = CASE WHEN sqlc.arg('clear_linked_cockpit_node_id')::bool THEN NULL ELSE COALESCE(sqlc.narg('linked_cockpit_node_id')::uuid, linked_cockpit_node_id) END,
    position = COALESCE(sqlc.narg('position')::double precision, position),
    revision = revision + 1,
    updated_at = now()
WHERE id = sqlc.arg('id')
  AND workspace_id = sqlc.arg('workspace_id')
  AND deleted_at IS NULL
  AND (sqlc.narg('expected_revision')::bigint IS NULL OR revision = sqlc.narg('expected_revision'))
RETURNING *;

-- name: CompleteTodoItem :one
UPDATE todo_item
SET status = 'done',
    completed_by_type = COALESCE(completed_by_type, sqlc.arg('completed_by_type')::text),
    completed_by_id = COALESCE(completed_by_id, sqlc.arg('completed_by_id')::uuid),
    completed_at = COALESCE(completed_at, now()),
    revision = CASE WHEN status = 'done' THEN revision ELSE revision + 1 END,
    updated_at = CASE WHEN status = 'done' THEN updated_at ELSE now() END
WHERE id = sqlc.arg('id')
  AND workspace_id = sqlc.arg('workspace_id')
  AND deleted_at IS NULL
RETURNING *;

-- name: ReopenTodoItem :one
UPDATE todo_item
SET status = 'open',
    completed_by_type = NULL,
    completed_by_id = NULL,
    completed_at = NULL,
    revision = CASE WHEN status = 'open' THEN revision ELSE revision + 1 END,
    updated_at = CASE WHEN status = 'open' THEN updated_at ELSE now() END
WHERE id = sqlc.arg('id')
  AND workspace_id = sqlc.arg('workspace_id')
  AND deleted_at IS NULL
RETURNING *;

-- name: SetTodoItemPosition :one
UPDATE todo_item
SET position = sqlc.arg('position'),
    revision = revision + 1,
    updated_at = now()
WHERE id = sqlc.arg('id')
  AND workspace_id = sqlc.arg('workspace_id')
  AND deleted_at IS NULL
RETURNING *;

-- name: SetTodoItemPromotedIssue :one
UPDATE todo_item
SET promoted_issue_id = sqlc.arg('promoted_issue_id'),
    revision = revision + 1,
    updated_at = now()
WHERE id = sqlc.arg('id')
  AND workspace_id = sqlc.arg('workspace_id')
  AND deleted_at IS NULL
RETURNING *;

-- name: SoftDeleteTodoItem :one
UPDATE todo_item
SET deleted_at = now(),
    revision = revision + 1,
    updated_at = now()
WHERE id = sqlc.arg('id')
  AND workspace_id = sqlc.arg('workspace_id')
  AND deleted_at IS NULL
RETURNING *;

-- name: GetMaxTodoItemPosition :one
SELECT COALESCE(MAX(position), 0)::double precision AS max_position
FROM todo_item
WHERE workspace_id = sqlc.arg('workspace_id')
  AND deleted_at IS NULL;
