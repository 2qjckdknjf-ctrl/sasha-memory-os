-- M20: workstream get, accept, and revoke require the caller's current project ACL.
-- Do not apply until the slice PR is merged and trusted main CI passes.
-- Apply 20261219080000_m20_workstream_propose_acl.sql first.

CREATE OR REPLACE FUNCTION app.api_get_workstream_receipt(
  p_secret text,
  p_subject_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_receipt_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, app, extensions
AS $$
DECLARE
  v_row public.workstream_receipts%ROWTYPE;
BEGIN
  PERFORM app.assert_api_secret(p_secret);
  PERFORM app.with_subject(p_subject_id);
  IF p_project_id IS NULL THEN
    RAISE EXCEPTION 'project_id required';
  END IF;
  IF NOT app.is_workspace_member(p_workspace_id) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  IF NOT app.has_acl(p_workspace_id, 'memory', 'read', p_project_id, 'internal') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_row FROM public.workstream_receipts WHERE id = p_receipt_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workstream receipt not found';
  END IF;
  IF v_row.workspace_id <> p_workspace_id OR v_row.project_id <> p_project_id THEN
    RAISE EXCEPTION 'workstream receipt project mismatch';
  END IF;
  IF v_row.status = 'revoked' THEN
    RAISE EXCEPTION 'workstream receipt revoked';
  END IF;
  IF p_subject_id <> v_row.agent_principal_id AND NOT app.is_workspace_owner(p_workspace_id, p_subject_id) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  RETURN app.workstream_receipt_json(v_row);
END;
$$;

CREATE OR REPLACE FUNCTION app.api_accept_workstream_receipt(
  p_secret text,
  p_subject_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_receipt_id uuid,
  p_expected_artifact_digest text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, app, extensions
AS $$
DECLARE
  v_row public.workstream_receipts%ROWTYPE;
BEGIN
  PERFORM app.assert_api_secret(p_secret);
  PERFORM app.with_subject(p_subject_id);
  IF p_project_id IS NULL THEN
    RAISE EXCEPTION 'project_id required';
  END IF;
  IF NOT app.is_workspace_owner(p_workspace_id, p_subject_id) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  IF NOT app.has_acl(p_workspace_id, 'memory', 'write', p_project_id, 'internal') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_row FROM public.workstream_receipts WHERE id = p_receipt_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workstream receipt not found';
  END IF;
  IF v_row.workspace_id <> p_workspace_id OR v_row.project_id <> p_project_id THEN
    RAISE EXCEPTION 'workstream receipt project mismatch';
  END IF;
  IF v_row.author_subject_id = p_subject_id THEN
    RAISE EXCEPTION 'self-approval is forbidden';
  END IF;
  IF v_row.status <> 'experimental' THEN
    RAISE EXCEPTION 'only an experimental receipt can be accepted';
  END IF;
  IF v_row.verdict <> 'pass' THEN
    RAISE EXCEPTION 'only a passing receipt can be accepted';
  END IF;
  IF lower(btrim(coalesce(p_expected_artifact_digest, ''))) <> v_row.artifact_digest THEN
    RAISE EXCEPTION 'artifact digest mismatch';
  END IF;
  UPDATE public.workstream_receipts
  SET status = 'accepted', reviewer_subject_id = p_subject_id, accepted_at = now()
  WHERE id = v_row.id
  RETURNING * INTO v_row;
  RETURN app.workstream_receipt_json(v_row);
END;
$$;

CREATE OR REPLACE FUNCTION app.api_revoke_workstream_receipt(
  p_secret text,
  p_subject_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_receipt_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, app, extensions
AS $$
DECLARE
  v_row public.workstream_receipts%ROWTYPE;
BEGIN
  PERFORM app.assert_api_secret(p_secret);
  PERFORM app.with_subject(p_subject_id);
  IF p_project_id IS NULL THEN
    RAISE EXCEPTION 'project_id required';
  END IF;
  IF NOT app.has_acl(p_workspace_id, 'memory', 'write', p_project_id, 'internal') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_row FROM public.workstream_receipts WHERE id = p_receipt_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workstream receipt not found';
  END IF;
  IF v_row.workspace_id <> p_workspace_id OR v_row.project_id <> p_project_id THEN
    RAISE EXCEPTION 'workstream receipt project mismatch';
  END IF;
  IF p_subject_id <> v_row.author_subject_id AND NOT app.is_workspace_owner(p_workspace_id, p_subject_id) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  UPDATE public.workstream_receipts
  SET status = 'revoked', revoked_at = coalesce(revoked_at, now())
  WHERE id = v_row.id
  RETURNING * INTO v_row;
  RETURN app.workstream_receipt_json(v_row);
END;
$$;

REVOKE ALL ON FUNCTION app.api_get_workstream_receipt(text, uuid, uuid, uuid, uuid)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION app.api_accept_workstream_receipt(text, uuid, uuid, uuid, uuid, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION app.api_revoke_workstream_receipt(text, uuid, uuid, uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION app.api_get_workstream_receipt(text, uuid, uuid, uuid, uuid)
  TO service_role;
GRANT EXECUTE ON FUNCTION app.api_accept_workstream_receipt(text, uuid, uuid, uuid, uuid, text)
  TO service_role;
GRANT EXECUTE ON FUNCTION app.api_revoke_workstream_receipt(text, uuid, uuid, uuid, uuid)
  TO service_role;

REVOKE ALL ON FUNCTION public.api_get_workstream_receipt(text, uuid, uuid, uuid, uuid)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.api_accept_workstream_receipt(text, uuid, uuid, uuid, uuid, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.api_revoke_workstream_receipt(text, uuid, uuid, uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.api_get_workstream_receipt(text, uuid, uuid, uuid, uuid)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.api_accept_workstream_receipt(text, uuid, uuid, uuid, uuid, text)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.api_revoke_workstream_receipt(text, uuid, uuid, uuid, uuid)
  TO service_role;
