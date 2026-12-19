-- P1 isolated workstream receipts. Experimental run state is not canonical memory.
-- service_role only. ChatGPT Mode A stays seven tools.

CREATE TABLE IF NOT EXISTS public.workstream_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  project_id uuid NOT NULL,
  workstream_id text NOT NULL,
  task_id text NOT NULL,
  agent_principal_id uuid NOT NULL,
  branch text NOT NULL,
  run_id text NOT NULL,
  source_snapshot_digest text NOT NULL CHECK (source_snapshot_digest ~ '^[0-9a-f]{64}$'),
  artifact_digest text NOT NULL CHECK (artifact_digest ~ '^[0-9a-f]{64}$'),
  verdict text NOT NULL CHECK (verdict IN ('pass', 'fail', 'unknown', 'not_run')),
  metrics jsonb NOT NULL DEFAULT '{}'::jsonb,
  source_memory_id uuid,
  author_subject_id uuid NOT NULL,
  reviewer_subject_id uuid,
  status text NOT NULL CHECK (status IN ('experimental', 'accepted', 'revoked')),
  idempotency_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  accepted_at timestamptz,
  revoked_at timestamptz,
  UNIQUE (workspace_id, idempotency_key)
);

ALTER TABLE public.workstream_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workstream_receipts FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.workstream_receipts FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION app.workstream_receipt_json(p_row public.workstream_receipts)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = public, app
AS $$
  SELECT jsonb_build_object(
    'id', p_row.id,
    'workspaceId', p_row.workspace_id,
    'projectId', p_row.project_id,
    'workstreamId', p_row.workstream_id,
    'taskId', p_row.task_id,
    'agentPrincipalId', p_row.agent_principal_id,
    'branch', p_row.branch,
    'runId', p_row.run_id,
    'sourceSnapshotDigest', p_row.source_snapshot_digest,
    'artifactDigest', p_row.artifact_digest,
    'verdict', p_row.verdict,
    'metrics', p_row.metrics,
    'sourceMemoryId', p_row.source_memory_id,
    'authorSubjectId', p_row.author_subject_id,
    'reviewerSubjectId', p_row.reviewer_subject_id,
    'status', p_row.status,
    'idempotencyKey', p_row.idempotency_key,
    'createdAt', p_row.created_at,
    'acceptedAt', p_row.accepted_at,
    'revokedAt', p_row.revoked_at
  );
$$;

CREATE OR REPLACE FUNCTION app.workstream_metrics_ok(p_metrics jsonb)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, app
AS $$
DECLARE
  v_key text;
  v_value jsonb;
BEGIN
  IF p_metrics IS NULL OR jsonb_typeof(p_metrics) <> 'object' THEN
    RETURN false;
  END IF;
  IF (SELECT count(*) FROM jsonb_object_keys(p_metrics)) > 16 THEN
    RETURN false;
  END IF;
  FOR v_key, v_value IN SELECT key, value FROM jsonb_each(p_metrics)
  LOOP
    IF v_key !~ '^[a-z][a-z0-9_]{0,40}$' OR jsonb_typeof(v_value) <> 'number' THEN
      RETURN false;
    END IF;
  END LOOP;
  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION app.workstream_text_sanitized(p_text text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = public, app
AS $$
  SELECT coalesce(p_text, '') !~* '(sk-[A-Za-z0-9]{8,}|Bearer[[:space:]]+[A-Za-z0-9._-]+|MEMORY_OS_API_SECRET|service_role|BEGIN (RSA |OPENSSH )?PRIVATE KEY)';
$$;

CREATE OR REPLACE FUNCTION app.is_workspace_owner(p_workspace_id uuid, p_subject_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = public, app
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.subjects s
    WHERE s.id = p_subject_id
      AND s.workspace_id = p_workspace_id
      AND s.kind = 'user'
      AND s.external_key = 'owner'
  );
$$;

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
  IF NOT app.is_workspace_member(p_workspace_id) THEN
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
  IF NOT app.is_workspace_owner(p_workspace_id, p_subject_id) THEN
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

REVOKE ALL ON FUNCTION app.workstream_receipt_json(public.workstream_receipts) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION app.workstream_metrics_ok(jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION app.workstream_text_sanitized(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION app.is_workspace_owner(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION app.api_propose_workstream_receipt(text, uuid, uuid, uuid, text, text, uuid, text, text, text, text, text, jsonb, uuid, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION app.api_get_workstream_receipt(text, uuid, uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION app.api_accept_workstream_receipt(text, uuid, uuid, uuid, uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION app.api_revoke_workstream_receipt(text, uuid, uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION app.api_propose_workstream_receipt(text, uuid, uuid, uuid, text, text, uuid, text, text, text, text, text, jsonb, uuid, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION app.api_get_workstream_receipt(text, uuid, uuid, uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION app.api_accept_workstream_receipt(text, uuid, uuid, uuid, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION app.api_revoke_workstream_receipt(text, uuid, uuid, uuid, uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.api_propose_workstream_receipt(
  p_secret text, p_subject_id uuid, p_workspace_id uuid, p_project_id uuid, p_workstream_id text,
  p_task_id text, p_agent_principal_id uuid, p_branch text, p_run_id text,
  p_source_snapshot_digest text, p_artifact_digest text, p_verdict text, p_metrics jsonb,
  p_source_memory_id uuid, p_idempotency_key text, p_snapshot_text text DEFAULT NULL
) RETURNS jsonb LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public, app AS $$
  SELECT app.api_propose_workstream_receipt(
    p_secret, p_subject_id, p_workspace_id, p_project_id, p_workstream_id, p_task_id,
    p_agent_principal_id, p_branch, p_run_id, p_source_snapshot_digest, p_artifact_digest,
    p_verdict, p_metrics, p_source_memory_id, p_idempotency_key, p_snapshot_text
  );
$$;

CREATE OR REPLACE FUNCTION public.api_get_workstream_receipt(
  p_secret text, p_subject_id uuid, p_workspace_id uuid, p_project_id uuid, p_receipt_id uuid
) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, app AS $$
  SELECT app.api_get_workstream_receipt(p_secret, p_subject_id, p_workspace_id, p_project_id, p_receipt_id);
$$;

CREATE OR REPLACE FUNCTION public.api_accept_workstream_receipt(
  p_secret text, p_subject_id uuid, p_workspace_id uuid, p_project_id uuid, p_receipt_id uuid,
  p_expected_artifact_digest text
) RETURNS jsonb LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public, app AS $$
  SELECT app.api_accept_workstream_receipt(
    p_secret, p_subject_id, p_workspace_id, p_project_id, p_receipt_id, p_expected_artifact_digest
  );
$$;

CREATE OR REPLACE FUNCTION public.api_revoke_workstream_receipt(
  p_secret text, p_subject_id uuid, p_workspace_id uuid, p_project_id uuid, p_receipt_id uuid
) RETURNS jsonb LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public, app AS $$
  SELECT app.api_revoke_workstream_receipt(p_secret, p_subject_id, p_workspace_id, p_project_id, p_receipt_id);
$$;

REVOKE ALL ON FUNCTION public.api_propose_workstream_receipt(text, uuid, uuid, uuid, text, text, uuid, text, text, text, text, text, jsonb, uuid, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.api_get_workstream_receipt(text, uuid, uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.api_accept_workstream_receipt(text, uuid, uuid, uuid, uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.api_revoke_workstream_receipt(text, uuid, uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.api_propose_workstream_receipt(text, uuid, uuid, uuid, text, text, uuid, text, text, text, text, text, jsonb, uuid, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.api_get_workstream_receipt(text, uuid, uuid, uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.api_accept_workstream_receipt(text, uuid, uuid, uuid, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.api_revoke_workstream_receipt(text, uuid, uuid, uuid, uuid) TO service_role;
