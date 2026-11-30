-- Minutes issues are no longer gated on meeting end or materials-readiness
-- confirmation (matching the simplified meeting workflow). Human review issues
-- (minutes versions, reviewer handoffs, and formal artifact/acceptance reviews)
-- remain blocked from agent execution.
CREATE OR REPLACE FUNCTION enforce_cockpit_workflow_execution_gate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.issue_id IS NOT NULL AND NEW.status IN ('queued','deferred','dispatched','running','waiting_local_directory') THEN
  PERFORM 1 FROM issue WHERE id=NEW.issue_id FOR KEY SHARE;
  IF EXISTS(SELECT 1 FROM cockpit_minutes_version WHERE review_issue_id=NEW.issue_id)
    OR EXISTS(SELECT 1 FROM cockpit_reviewer_handoff WHERE from_review_issue_id=NEW.issue_id OR to_review_issue_id=NEW.issue_id)
    OR cockpit_artifact_is_review_issue(NEW.issue_id) THEN
   RAISE EXCEPTION 'cockpit workflow issue is not available for agent execution' USING ERRCODE='23514', CONSTRAINT='cockpit_workflow_execution_gate';
  END IF;
 END IF;
 RETURN NEW;
END;
$$;
