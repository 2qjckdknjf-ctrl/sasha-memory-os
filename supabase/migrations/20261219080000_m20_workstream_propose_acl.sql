-- M20: workstream.propose requires the caller's current project memory-write ACL.
-- Do not apply until the slice PR is merged and trusted main CI passes.
-- Apply 20261219070000_m20_learning_resolve_eligibility.sql first.

CREATE OR REPLACE FUNCTION app.api_propose_workstream_receipt(
  p_secret text,
  p_subject_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_workstream_id text,
  p_task_id text,
  p_agent_principal_id uuid,
  p_branch text,
  p_run_id text,
  p_source_snapshot_digest text,
  p_artifact_digest text,
  p_verdict text,
  p_metrics jsonb,
  p_source_memory_id uuid,
  p_idempotency_key text,
  p_snapshot_text text DEFAULT NULL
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
  IF NOT app.is_workspace_member(p_workspace_id) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  IF NOT app.has_acl(p_workspace_id, 'memory', 'write', p_project_id, 'internal') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  IF p_subject_id <> p_agent_principal_id AND NOT app.is_workspace_owner(p_workspace_id, p_subject_id) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  IF nullif(btrim(coalesce(p_snapshot_text, '')), '') IS NOT NULL THEN
    RAISE EXCEPTION 'workstream snapshot text is not accepted';
  END IF;
  IF NOT app.workstream_text_sanitized(concat_ws(' ', p_workstream_id, p_task_id, p_branch, p_run_id)) THEN
    RAISE EXCEPTION 'workstream receipt must be sanitized';
  END IF;
  IF lower(btrim(coalesce(p_source_snapshot_digest, ''))) !~ '^[0-9a-f]{64}$'
     OR lower(btrim(coalesce(p_artifact_digest, ''))) !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'workstream receipt requires sha256 digests';
  END IF;
  IF p_verdict NOT IN ('pass', 'fail', 'unknown', 'not_run') THEN
    RAISE EXCEPTION 'unsupported workstream verdict';
  END IF;
  IF NOT app.workstream_metrics_ok(coalesce(p_metrics, '{}'::jsonb)) THEN
    RAISE EXCEPTION 'workstream metrics must be finite numbers';
  END IF;
  IF nullif(btrim(coalesce(p_idempotency_key, '')), '') IS NULL THEN
    RAISE EXCEPTION 'idempotency key required';
  END IF;

  SELECT * INTO v_row
  FROM public.workstream_receipts
  WHERE workspace_id = p_workspace_id AND idempotency_key = btrim(p_idempotency_key);
  IF FOUND THEN
    IF v_row.project_id <> p_project_id
       OR v_row.artifact_digest <> lower(btrim(p_artifact_digest))
       OR v_row.source_snapshot_digest <> lower(btrim(p_source_snapshot_digest))
       OR v_row.task_id <> btrim(p_task_id) THEN
      RAISE EXCEPTION 'workstream receipt idempotency conflict';
    END IF;
    IF p_subject_id <> v_row.agent_principal_id
       AND NOT app.is_workspace_owner(p_workspace_id, p_subject_id) THEN
      RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
    END IF;
    IF v_row.status = 'revoked' THEN
      RAISE EXCEPTION 'workstream receipt revoked';
    END IF;
    RETURN app.workstream_receipt_json(v_row);
  END IF;

  INSERT INTO public.workstream_receipts (
    workspace_id, project_id, workstream_id, task_id, agent_principal_id, branch, run_id,
    source_snapshot_digest, artifact_digest, verdict, metrics, source_memory_id,
    author_subject_id, status, idempotency_key
  ) VALUES (
    p_workspace_id, p_project_id, btrim(p_workstream_id), btrim(p_task_id), p_agent_principal_id,
    btrim(p_branch), btrim(p_run_id), lower(btrim(p_source_snapshot_digest)),
    lower(btrim(p_artifact_digest)), p_verdict, coalesce(p_metrics, '{}'::jsonb), p_source_memory_id,
    p_subject_id, 'experimental', btrim(p_idempotency_key)
  )
  RETURNING * INTO v_row;
  RETURN app.workstream_receipt_json(v_row);
END;
$$;

REVOKE ALL ON FUNCTION app.api_propose_workstream_receipt(text, uuid, uuid, uuid, text, text, uuid, text, text, text, text, text, jsonb, uuid, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION app.api_propose_workstream_receipt(text, uuid, uuid, uuid, text, text, uuid, text, text, text, text, text, jsonb, uuid, text, text)
  TO service_role;

REVOKE ALL ON FUNCTION public.api_propose_workstream_receipt(text, uuid, uuid, uuid, text, text, uuid, text, text, text, text, text, jsonb, uuid, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.api_propose_workstream_receipt(text, uuid, uuid, uuid, text, text, uuid, text, text, text, text, text, jsonb, uuid, text, text)
  TO service_role;
