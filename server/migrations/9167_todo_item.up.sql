-- Workspace-shared team todos (BayClaw fork).
--
-- A lightweight human hand-off ledger next to issues: someone names a person
-- in a comment or an agent asks a human for a decision, and the item stays
-- open until that person marks it done. No foreign keys by repository rule;
-- relationships (workspace, assignee, creator, linked issue/project) are
-- validated in the handler and cleaned up in application code.
CREATE TABLE todo_item (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id        UUID NOT NULL,
    title               TEXT NOT NULL,
    notes               TEXT NOT NULL DEFAULT '',
    status              TEXT NOT NULL DEFAULT 'open'
                        CHECK (status IN ('open', 'done', 'cancelled')),
    priority            TEXT NOT NULL DEFAULT 'none'
                        CHECK (priority IN ('none', 'low', 'medium', 'high', 'urgent')),
    due_date            DATE,
    position            DOUBLE PRECISION NOT NULL DEFAULT 0,
    visibility          TEXT NOT NULL DEFAULT 'workspace'
                        CHECK (visibility IN ('workspace', 'private')),
    assignee_user_id    UUID NOT NULL,
    creator_type        TEXT NOT NULL CHECK (creator_type IN ('member', 'agent')),
    creator_id          UUID NOT NULL,
    source_task_id      UUID,
    completed_by_type   TEXT CHECK (completed_by_type IS NULL OR completed_by_type IN ('member', 'agent')),
    completed_by_id     UUID,
    completed_at        TIMESTAMPTZ,
    source_type         TEXT NOT NULL DEFAULT 'manual'
                        CHECK (source_type IN ('manual', 'comment_mention', 'issue_action', 'meeting', 'chat', 'agent_cli')),
    project_id          UUID,
    linked_issue_id     UUID,
    source_comment_id   UUID,
    linked_meeting_id   UUID,
    linked_work_item_id UUID,
    promoted_issue_id   UUID,
    idempotency_key     TEXT,
    revision            BIGINT NOT NULL DEFAULT 1,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at          TIMESTAMPTZ
);
