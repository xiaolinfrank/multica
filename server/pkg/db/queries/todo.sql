-- Team todos (BayClaw fork). Every list/count/summary query shares the same
-- visibility and private-project predicates; change them together.

-- name: CreateTodoItem :one
INSERT INTO todo_item (
    id, workspace_id, title, notes, status, priority, due_date, position,
    visibility, assignee_user_id, creator_type, creator_id, source_task_id,
    source_type, project_id, linked_issue_id, source_comment_id,
    linked_meeting_id, linked_work_item_id, idempotency_key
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
    sqlc.narg('linked_issue_id'),
    sqlc.narg('source_comment_id'),
    sqlc.narg('linked_meeting_id'),
    sqlc.narg('linked_work_item_id'),
    sqlc.narg('idempotency_key')
)
RETURNING *;

-- name: GetTodoItemByID :one
SELECT t.id, t.workspace_id, t.title, t.notes, t.status, t.priority,
       t.due_date, t.position, t.visibility, t.assignee_user_id,
       t.creator_type, t.creator_id, t.source_task_id,
       t.completed_by_type, t.completed_by_id, t.completed_at,
       t.source_type, t.project_id, t.linked_issue_id, t.source_comment_id,
       t.linked_meeting_id, t.linked_work_item_id, t.promoted_issue_id,
       t.idempotency_key, t.revision, t.created_at, t.updated_at, t.deleted_at,
       li.number AS linked_issue_number,
       li.title AS linked_issue_title,
       COALESCE(li.project_id, t.project_id) AS effective_project_id,
       pi.number AS promoted_issue_number,
       pi.title AS promoted_issue_title
FROM todo_item t
LEFT JOIN issue li ON li.id = t.linked_issue_id
LEFT JOIN issue pi ON pi.id = t.promoted_issue_id
WHERE t.id = sqlc.arg('id')
  AND t.workspace_id = sqlc.arg('workspace_id')
  AND t.deleted_at IS NULL;

-- name: GetTodoItemByIdempotencyKey :one
SELECT * FROM todo_item
WHERE workspace_id = sqlc.arg('workspace_id')
  AND idempotency_key = sqlc.arg('idempotency_key')
  AND deleted_at IS NULL;

-- name: GetTodoItemByCommentAndAssignee :one
SELECT * FROM todo_item
WHERE workspace_id = sqlc.arg('workspace_id')
  AND source_comment_id = sqlc.arg('source_comment_id')
  AND assignee_user_id = sqlc.arg('assignee_user_id')
  AND deleted_at IS NULL;

-- name: ListTodoItems :many
SELECT t.id, t.workspace_id, t.title, t.notes, t.status, t.priority,
       t.due_date, t.position, t.visibility, t.assignee_user_id,
       t.creator_type, t.creator_id, t.source_task_id,
       t.completed_by_type, t.completed_by_id, t.completed_at,
       t.source_type, t.project_id, t.linked_issue_id, t.source_comment_id,
       t.linked_meeting_id, t.linked_work_item_id, t.promoted_issue_id,
       t.idempotency_key, t.revision, t.created_at, t.updated_at, t.deleted_at,
       li.number AS linked_issue_number,
       li.title AS linked_issue_title,
       COALESCE(li.project_id, t.project_id) AS effective_project_id,
       pi.number AS promoted_issue_number,
       pi.title AS promoted_issue_title
FROM todo_item t
LEFT JOIN issue li ON li.id = t.linked_issue_id
LEFT JOIN issue pi ON pi.id = t.promoted_issue_id
WHERE t.workspace_id = sqlc.arg('workspace_id')
  AND t.deleted_at IS NULL
  AND (sqlc.narg('status')::text IS NULL OR t.status = sqlc.narg('status'))
  AND (sqlc.narg('assignee_user_id')::uuid IS NULL OR t.assignee_user_id = sqlc.narg('assignee_user_id'))
  AND (sqlc.narg('exclude_assignee_user_id')::uuid IS NULL OR t.assignee_user_id <> sqlc.narg('exclude_assignee_user_id'))
  AND (sqlc.narg('creator_type')::text IS NULL OR t.creator_type = sqlc.narg('creator_type'))
  AND (sqlc.narg('creator_id')::uuid IS NULL OR t.creator_id = sqlc.narg('creator_id'))
  AND (sqlc.narg('project_id')::uuid IS NULL OR COALESCE(li.project_id, t.project_id) = sqlc.narg('project_id'))
  AND (sqlc.narg('linked_issue_id')::uuid IS NULL OR t.linked_issue_id = sqlc.narg('linked_issue_id'))
  AND (sqlc.narg('source_comment_id')::uuid IS NULL OR t.source_comment_id = sqlc.narg('source_comment_id'))
  AND (sqlc.narg('source_type')::text IS NULL OR t.source_type = sqlc.narg('source_type'))
  AND (sqlc.narg('priority')::text IS NULL OR t.priority = sqlc.narg('priority'))
  AND (sqlc.narg('visibility')::text IS NULL OR t.visibility = sqlc.narg('visibility'))
  AND (sqlc.narg('q')::text IS NULL OR t.title ILIKE '%' || sqlc.narg('q')::text || '%' OR t.notes ILIKE '%' || sqlc.narg('q')::text || '%')
  -- Private todos are visible only to their human creator.
  AND (t.visibility = 'workspace' OR (t.creator_type = 'member' AND t.creator_id = sqlc.arg('viewer_user_id')))
  -- Private projects the viewer cannot see (MUL-8472).
  AND (sqlc.narg('hidden_project_ids')::uuid[] IS NULL OR NOT (COALESCE(li.project_id, t.project_id, '00000000-0000-0000-0000-000000000000'::uuid) = ANY(sqlc.narg('hidden_project_ids')::uuid[])))
ORDER BY CASE WHEN t.due_date IS NULL THEN 1 ELSE 0 END, t.due_date ASC, t.position ASC, t.created_at DESC
LIMIT sqlc.arg('limit') OFFSET sqlc.arg('offset');

-- name: CountTodoItems :one
SELECT count(*)
FROM todo_item t
LEFT JOIN issue li ON li.id = t.linked_issue_id
WHERE t.workspace_id = sqlc.arg('workspace_id')
  AND t.deleted_at IS NULL
  AND (sqlc.narg('status')::text IS NULL OR t.status = sqlc.narg('status'))
  AND (sqlc.narg('assignee_user_id')::uuid IS NULL OR t.assignee_user_id = sqlc.narg('assignee_user_id'))
  AND (sqlc.narg('exclude_assignee_user_id')::uuid IS NULL OR t.assignee_user_id <> sqlc.narg('exclude_assignee_user_id'))
  AND (sqlc.narg('creator_type')::text IS NULL OR t.creator_type = sqlc.narg('creator_type'))
  AND (sqlc.narg('creator_id')::uuid IS NULL OR t.creator_id = sqlc.narg('creator_id'))
  AND (sqlc.narg('project_id')::uuid IS NULL OR COALESCE(li.project_id, t.project_id) = sqlc.narg('project_id'))
  AND (sqlc.narg('linked_issue_id')::uuid IS NULL OR t.linked_issue_id = sqlc.narg('linked_issue_id'))
  AND (sqlc.narg('source_comment_id')::uuid IS NULL OR t.source_comment_id = sqlc.narg('source_comment_id'))
  AND (sqlc.narg('source_type')::text IS NULL OR t.source_type = sqlc.narg('source_type'))
  AND (sqlc.narg('priority')::text IS NULL OR t.priority = sqlc.narg('priority'))
  AND (sqlc.narg('visibility')::text IS NULL OR t.visibility = sqlc.narg('visibility'))
  AND (sqlc.narg('q')::text IS NULL OR t.title ILIKE '%' || sqlc.narg('q')::text || '%' OR t.notes ILIKE '%' || sqlc.narg('q')::text || '%')
  AND (t.visibility = 'workspace' OR (t.creator_type = 'member' AND t.creator_id = sqlc.arg('viewer_user_id')))
  AND (sqlc.narg('hidden_project_ids')::uuid[] IS NULL OR NOT (COALESCE(li.project_id, t.project_id, '00000000-0000-0000-0000-000000000000'::uuid) = ANY(sqlc.narg('hidden_project_ids')::uuid[])));

-- name: GetTodoSummary :one
SELECT
    count(*) FILTER (WHERE t.status = 'open' AND t.assignee_user_id = sqlc.arg('viewer_user_id')::uuid) AS my_open,
    count(*) FILTER (WHERE t.status = 'open' AND t.assignee_user_id = sqlc.arg('viewer_user_id')::uuid AND t.due_date < CURRENT_DATE) AS my_overdue,
    count(*) FILTER (WHERE t.status = 'open' AND t.creator_type = 'agent' AND t.assignee_user_id = sqlc.arg('viewer_user_id')::uuid) AS from_agents_open,
    count(*) FILTER (WHERE t.status = 'open' AND t.creator_type = 'member' AND t.creator_id = sqlc.arg('viewer_user_id')::uuid AND t.assignee_user_id <> sqlc.arg('viewer_user_id')::uuid) AS assigned_by_me_open,
    count(*) FILTER (WHERE t.status = 'open') AS workspace_open
FROM todo_item t
LEFT JOIN issue li ON li.id = t.linked_issue_id
WHERE t.workspace_id = sqlc.arg('workspace_id')
  AND t.deleted_at IS NULL
  AND (t.visibility = 'workspace' OR (t.creator_type = 'member' AND t.creator_id = sqlc.arg('viewer_user_id')))
  AND (sqlc.narg('hidden_project_ids')::uuid[] IS NULL OR NOT (COALESCE(li.project_id, t.project_id, '00000000-0000-0000-0000-000000000000'::uuid) = ANY(sqlc.narg('hidden_project_ids')::uuid[])));

-- name: UpdateTodoItem :one
UPDATE todo_item
SET title = COALESCE(sqlc.narg('title')::text, title),
    notes = COALESCE(sqlc.narg('notes')::text, notes),
    priority = COALESCE(sqlc.narg('priority')::text, priority),
    due_date = CASE WHEN sqlc.arg('clear_due_date')::bool THEN NULL ELSE COALESCE(sqlc.narg('due_date')::date, due_date) END,
    assignee_user_id = COALESCE(sqlc.narg('assignee_user_id')::uuid, assignee_user_id),
    visibility = COALESCE(sqlc.narg('visibility')::text, visibility),
    project_id = CASE WHEN sqlc.arg('clear_project_id')::bool THEN NULL ELSE COALESCE(sqlc.narg('project_id')::uuid, project_id) END,
    linked_issue_id = CASE WHEN sqlc.arg('clear_linked_issue_id')::bool THEN NULL ELSE COALESCE(sqlc.narg('linked_issue_id')::uuid, linked_issue_id) END,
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
