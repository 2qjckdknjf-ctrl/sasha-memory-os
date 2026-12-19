-- M20: learning review, promote, revoke, and rollback require the caller's
-- current project memory-write ACL.
-- Do not apply until the slice PR is merged and trusted main CI passes.
-- Apply 20261219090000_m20_workstream_receipt_acl.sql first.

CREATE OR REPLACE FUNCTION app.api_review_learning_revision(
  p_secret text,
  p_subject_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_revision_id uuid,
  p_decision text,
  p_expected_digest text,
  p_expected_artifact_digest text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, app, extensions
AS $$
DECLARE
  v_row public.learning_revisions%ROWTYPE;
BEGIN
  PERFORM app.assert_api_secret(p_secret);
  PERFORM app.with_subject(p_subject_id);
  IF p_project_id IS NULL THEN
    RAISE EXCEPTION 'project_id required';
  END IF;
  IF NOT app.is_workspace_member(p_workspace_id) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.subjects s
    WHERE s.id = p_subject_id
      AND s.workspace_id = p_workspace_id
      AND s.kind = 'user'
      AND s.external_key = 'owner'
  ) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  IF NOT app.has_acl(p_workspace_id, 'memory', 'write', p_project_id, 'internal') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_row FROM public.learning_revisions WHERE id = p_revision_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'learning revision not found';
  END IF;
  IF v_row.workspace_id <> p_workspace_id OR v_row.project_id <> p_project_id THEN
    RAISE EXCEPTION 'learning revision project mismatch';
  END IF;
  IF v_row.status <> 'candidate' THEN
    RAISE EXCEPTION 'only a candidate revision can be reviewed';
  END IF;
  IF v_row.author_subject_id = p_subject_id THEN
    RAISE EXCEPTION 'self-approval is forbidden';
  END IF;
  IF lower(btrim(coalesce(p_expected_digest, ''))) <> v_row.content_digest
    OR app.learning_content_digest(v_row.content) <> v_row.content_digest THEN
    RAISE EXCEPTION 'content digest mismatch';
  END IF;
  IF p_decision = 'reject' THEN
    UPDATE public.learning_revisions
    SET status = 'rejected', reviewer_subject_id = p_subject_id, grant_active = false
    WHERE id = v_row.id
    RETURNING * INTO v_row;
    RETURN app.learning_revision_json(v_row);
  END IF;
  IF p_decision <> 'approve' THEN
    RAISE EXCEPTION 'decision must be approve or reject';
  END IF;
  IF v_row.source_status <> 'verified' THEN
    RAISE EXCEPTION 'unverified source cannot be approved';
  END IF;
  IF v_row.kind = 'lesson' AND (
    v_row.tested_sha IS NULL
    OR v_row.source_sha IS NULL
    OR v_row.source_sha <> v_row.tested_sha
  ) THEN
    RAISE EXCEPTION 'source sha mismatch';
  END IF;
  IF v_row.kind = 'lesson' AND (
    v_row.artifact_digest IS NULL
    OR lower(btrim(coalesce(p_expected_artifact_digest, ''))) <> v_row.artifact_digest
  ) THEN
    RAISE EXCEPTION 'artifact digest mismatch';
  END IF;
  UPDATE public.learning_revisions
  SET status = 'approved', reviewer_subject_id = p_subject_id
  WHERE id = v_row.id
  RETURNING * INTO v_row;
  RETURN app.learning_revision_json(v_row);
END;
$$;

CREATE OR REPLACE FUNCTION app.api_promote_learning_revision(
  p_secret text,
  p_subject_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_revision_id uuid,
  p_expected_digest text,
  p_expected_sha text,
  p_expected_artifact_digest text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, app, extensions
AS $$
DECLARE
  v_row public.learning_revisions%ROWTYPE;
BEGIN
  PERFORM app.assert_api_secret(p_secret);
  PERFORM app.with_subject(p_subject_id);
  IF p_project_id IS NULL THEN
    RAISE EXCEPTION 'project_id required';
  END IF;
  IF NOT app.is_workspace_member(p_workspace_id) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.subjects s
    WHERE s.id = p_subject_id
      AND s.workspace_id = p_workspace_id
      AND s.kind = 'user'
      AND s.external_key = 'owner'
  ) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  IF NOT app.has_acl(p_workspace_id, 'memory', 'write', p_project_id, 'internal') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_row FROM public.learning_revisions WHERE id = p_revision_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'learning revision not found';
  END IF;
  IF v_row.workspace_id <> p_workspace_id OR v_row.project_id <> p_project_id THEN
    RAISE EXCEPTION 'learning revision project mismatch';
  END IF;
  IF app.learning_content_has_executable(v_row.content) THEN
    RAISE EXCEPTION 'learning content must not contain executable instructions';
  END IF;
  IF v_row.status = 'promoted' AND v_row.grant_active THEN
    RETURN app.learning_revision_json(v_row);
  END IF;
  IF v_row.status <> 'approved' THEN
    RAISE EXCEPTION 'promotion requires independent approval';
  END IF;
  IF v_row.reviewer_subject_id IS NULL OR v_row.reviewer_subject_id = v_row.author_subject_id THEN
    RAISE EXCEPTION 'self-approval is forbidden';
  END IF;
  IF lower(btrim(coalesce(p_expected_digest, ''))) <> v_row.content_digest
    OR app.learning_content_digest(v_row.content) <> v_row.content_digest THEN
    RAISE EXCEPTION 'content digest mismatch';
  END IF;
  IF v_row.source_status <> 'verified' THEN
    RAISE EXCEPTION 'unverified source cannot be promoted';
  END IF;
  IF v_row.expires_at IS NOT NULL AND v_row.expires_at <= now() THEN
    RAISE EXCEPTION 'learning grant is stale';
  END IF;
  IF v_row.kind = 'lesson' THEN
    IF v_row.tested_sha IS NULL OR v_row.tested_sha !~ '^[0-9a-f]{40}$|^[0-9a-f]{64}$' THEN
      RAISE EXCEPTION 'lesson requires an exact tested sha';
    END IF;
    IF v_row.source_sha IS NULL OR v_row.source_sha <> v_row.tested_sha THEN
      RAISE EXCEPTION 'source sha mismatch';
    END IF;
    IF v_row.artifact_digest IS NULL OR v_row.artifact_digest !~ '^[0-9a-f]{64}$' THEN
      RAISE EXCEPTION 'lesson requires an artifact digest';
    END IF;
    IF v_row.failure_evidence IS NULL OR v_row.pass_after_evidence IS NULL THEN
      RAISE EXCEPTION 'lesson requires failure and pass-after evidence';
    END IF;
    IF v_row.tests_passed IS NOT TRUE THEN
      RAISE EXCEPTION 'lesson tests did not pass';
    END IF;
    IF lower(btrim(coalesce(p_expected_sha, ''))) <> v_row.tested_sha THEN
      RAISE EXCEPTION 'tested sha mismatch';
    END IF;
    IF lower(btrim(coalesce(p_expected_artifact_digest, ''))) <> v_row.artifact_digest THEN
      RAISE EXCEPTION 'artifact digest mismatch';
    END IF;
  END IF;
  UPDATE public.learning_revisions
  SET status = 'promoted', grant_active = true
  WHERE id = v_row.id
  RETURNING * INTO v_row;
  RETURN app.learning_revision_json(v_row);
END;
$$;

CREATE OR REPLACE FUNCTION app.api_revoke_learning_revision(
  p_secret text,
  p_subject_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_revision_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, app, extensions
AS $$
DECLARE
  v_row public.learning_revisions%ROWTYPE;
BEGIN
  PERFORM app.assert_api_secret(p_secret);
  PERFORM app.with_subject(p_subject_id);
  IF p_project_id IS NULL THEN
    RAISE EXCEPTION 'project_id required';
  END IF;
  IF NOT app.is_workspace_member(p_workspace_id) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.subjects s
    WHERE s.id = p_subject_id
      AND s.workspace_id = p_workspace_id
      AND s.kind = 'user'
      AND s.external_key = 'owner'
  ) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  IF NOT app.has_acl(p_workspace_id, 'memory', 'write', p_project_id, 'internal') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_row FROM public.learning_revisions WHERE id = p_revision_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'learning revision not found';
  END IF;
  IF v_row.workspace_id <> p_workspace_id OR v_row.project_id <> p_project_id THEN
    RAISE EXCEPTION 'learning revision project mismatch';
  END IF;
  UPDATE public.learning_revisions
  SET status = 'revoked', grant_active = false, revoked_at = coalesce(revoked_at, now())
  WHERE id = v_row.id
  RETURNING * INTO v_row;
  RETURN app.learning_revision_json(v_row);
END;
$$;

CREATE OR REPLACE FUNCTION app.api_rollback_learning_revision(
  p_secret text,
  p_subject_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_revision_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, app, extensions
AS $$
DECLARE
  v_row public.learning_revisions%ROWTYPE;
  v_parent public.learning_revisions%ROWTYPE;
BEGIN
  PERFORM app.assert_api_secret(p_secret);
  PERFORM app.with_subject(p_subject_id);
  IF p_project_id IS NULL THEN
    RAISE EXCEPTION 'project_id required';
  END IF;
  IF NOT app.is_workspace_member(p_workspace_id) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.subjects s
    WHERE s.id = p_subject_id
      AND s.workspace_id = p_workspace_id
      AND s.kind = 'user'
      AND s.external_key = 'owner'
  ) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  IF NOT app.has_acl(p_workspace_id, 'memory', 'write', p_project_id, 'internal') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_row FROM public.learning_revisions WHERE id = p_revision_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'learning revision not found';
  END IF;
  IF v_row.workspace_id <> p_workspace_id OR v_row.project_id <> p_project_id THEN
    RAISE EXCEPTION 'learning revision project mismatch';
  END IF;
  IF v_row.rollback_parent_id IS NULL THEN
    RAISE EXCEPTION 'rollback parent required';
  END IF;
  SELECT * INTO v_parent FROM public.learning_revisions WHERE id = v_row.rollback_parent_id FOR UPDATE;
  IF NOT FOUND OR v_parent.workspace_id <> p_workspace_id OR v_parent.project_id <> p_project_id THEN
    RAISE EXCEPTION 'learning revision project mismatch';
  END IF;
  UPDATE public.learning_revisions
  SET status = 'revoked', grant_active = false, revoked_at = coalesce(revoked_at, now())
  WHERE id = v_row.id;
  IF v_parent.status = 'revoked' OR v_parent.revoked_at IS NOT NULL OR v_parent.grant_active IS NOT TRUE THEN
    RAISE EXCEPTION 'rollback cannot restore a revoked grant';
  END IF;
  IF v_parent.status <> 'promoted' THEN
    RAISE EXCEPTION 'rollback parent is not an active promoted revision';
  END IF;
  RETURN app.learning_revision_json(v_parent);
END;
$$;

REVOKE ALL ON FUNCTION app.api_review_learning_revision(text, uuid, uuid, uuid, uuid, text, text, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION app.api_promote_learning_revision(text, uuid, uuid, uuid, uuid, text, text, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION app.api_revoke_learning_revision(text, uuid, uuid, uuid, uuid)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION app.api_rollback_learning_revision(text, uuid, uuid, uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION app.api_review_learning_revision(text, uuid, uuid, uuid, uuid, text, text, text)
  TO service_role;
GRANT EXECUTE ON FUNCTION app.api_promote_learning_revision(text, uuid, uuid, uuid, uuid, text, text, text)
  TO service_role;
GRANT EXECUTE ON FUNCTION app.api_revoke_learning_revision(text, uuid, uuid, uuid, uuid)
  TO service_role;
GRANT EXECUTE ON FUNCTION app.api_rollback_learning_revision(text, uuid, uuid, uuid, uuid)
  TO service_role;

REVOKE ALL ON FUNCTION public.api_review_learning_revision(text, uuid, uuid, uuid, uuid, text, text, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.api_promote_learning_revision(text, uuid, uuid, uuid, uuid, text, text, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.api_revoke_learning_revision(text, uuid, uuid, uuid, uuid)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.api_rollback_learning_revision(text, uuid, uuid, uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.api_review_learning_revision(text, uuid, uuid, uuid, uuid, text, text, text)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.api_promote_learning_revision(text, uuid, uuid, uuid, uuid, text, text, text)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.api_revoke_learning_revision(text, uuid, uuid, uuid, uuid)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.api_rollback_learning_revision(text, uuid, uuid, uuid, uuid)
  TO service_role;
