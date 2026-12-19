-- MEM-1202-01: learning.resolve rechecks current eligibility before export.
-- Current project read ACL stays required. An ineligible promoted row is hidden.
-- Do not apply until the slice PR is merged and trusted main CI passes.
-- Apply 20261219060000_m20_learning_source_sha_pin.sql first.

CREATE OR REPLACE FUNCTION app.api_resolve_learning_revision(
  p_secret text,
  p_subject_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_kind text,
  p_key text,
  p_requested_label text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, app, extensions
AS $$
DECLARE
  v_row public.learning_revisions%ROWTYPE;
  v_key text;
BEGIN
  PERFORM app.assert_api_secret(p_secret);
  PERFORM app.with_subject(p_subject_id);
  IF p_project_id IS NULL THEN
    RAISE EXCEPTION 'project_id required';
  END IF;
  IF NOT app.has_acl(p_workspace_id, 'memory', 'read', p_project_id, 'internal') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  v_key := CASE WHEN p_kind = 'master_prompt' THEN 'canonical' ELSE nullif(btrim(coalesce(p_key, '')), '') END;
  SELECT * INTO v_row
  FROM public.learning_revisions
  WHERE workspace_id = p_workspace_id
    AND project_id = p_project_id
    AND kind = p_kind
    AND revision_key = v_key
    AND status = 'promoted'
    AND grant_active
    AND revoked_at IS NULL
    AND (expires_at IS NULL OR expires_at > now())
    AND p_subject_id = ANY (allowed_principal_ids)
  ORDER BY revision DESC
  LIMIT 1;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF app.learning_content_digest(v_row.content) <> v_row.content_digest THEN
    RAISE EXCEPTION 'content digest mismatch';
  END IF;
  IF app.learning_content_has_executable(v_row.content) THEN
    RETURN NULL;
  END IF;
  IF v_row.source_status <> 'verified'
    OR v_row.sanitized IS NOT TRUE
    OR v_row.reviewer_subject_id IS NULL
    OR v_row.reviewer_subject_id = v_row.author_subject_id THEN
    RETURN NULL;
  END IF;
  IF v_row.kind = 'lesson' AND (
    v_row.tests_passed IS NOT TRUE
    OR v_row.tested_sha IS NULL
    OR v_row.source_sha IS NULL
    OR v_row.source_sha <> v_row.tested_sha
    OR v_row.artifact_digest IS NULL
    OR v_row.artifact_digest !~ '^[0-9a-f]{64}$'
    OR v_row.failure_evidence IS NULL
    OR v_row.pass_after_evidence IS NULL
  ) THEN
    RETURN NULL;
  END IF;
  -- Labels such as latest/trusted never widen the principal grant.
  PERFORM p_requested_label;
  RETURN app.learning_revision_json(v_row);
END;
$$;

REVOKE ALL ON FUNCTION app.api_resolve_learning_revision(text, uuid, uuid, uuid, text, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION app.api_resolve_learning_revision(text, uuid, uuid, uuid, text, text, text)
  TO service_role;
