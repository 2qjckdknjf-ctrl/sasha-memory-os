-- MEM-1202-01 / MEM-1203-01: versioned skill, master-prompt, and verified-lesson registry.
-- service_role only. ChatGPT Mode A stays seven tools; this surface is owner/Cursor ops.

CREATE TABLE IF NOT EXISTS public.learning_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  project_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('skill', 'master_prompt', 'lesson')),
  revision_key text NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  content text NOT NULL,
  content_digest text NOT NULL CHECK (content_digest ~ '^[0-9a-f]{64}$'),
  tested_sha text,
  artifact_digest text,
  failure_evidence text,
  pass_after_evidence text,
  tests_passed boolean NOT NULL DEFAULT false,
  source_status text NOT NULL CHECK (source_status IN ('verified', 'candidate', 'disputed', 'retracted')),
  author_subject_id uuid NOT NULL,
  reviewer_subject_id uuid,
  scope text NOT NULL,
  allowed_principal_ids uuid[] NOT NULL DEFAULT '{}',
  expires_at timestamptz,
  status text NOT NULL CHECK (status IN ('candidate', 'approved', 'promoted', 'revoked', 'rejected')),
  rollback_parent_id uuid REFERENCES public.learning_revisions(id),
  labels text[] NOT NULL DEFAULT '{}',
  idempotency_key text NOT NULL,
  sanitized boolean NOT NULL DEFAULT false,
  grant_active boolean NOT NULL DEFAULT false,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, idempotency_key),
  UNIQUE (workspace_id, project_id, kind, revision_key, revision)
);

ALTER TABLE public.learning_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.learning_revisions FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.learning_revisions FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION app.learning_content_digest(p_content text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = public, app, extensions
AS $$
  SELECT encode(digest(convert_to(p_content, 'UTF8'), 'sha256'), 'hex');
$$;

CREATE OR REPLACE FUNCTION app.learning_revision_json(p_row public.learning_revisions)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = public, app
AS $$
  SELECT jsonb_build_object(
    'id', p_row.id,
    'workspaceId', p_row.workspace_id,
    'projectId', p_row.project_id,
    'kind', p_row.kind,
    'key', p_row.revision_key,
    'revision', p_row.revision,
    'content', p_row.content,
    'contentDigest', p_row.content_digest,
    'testedSha', p_row.tested_sha,
    'artifactDigest', p_row.artifact_digest,
    'failureEvidence', p_row.failure_evidence,
    'passAfterEvidence', p_row.pass_after_evidence,
    'testsPassed', p_row.tests_passed,
    'sourceStatus', p_row.source_status,
    'authorSubjectId', p_row.author_subject_id,
    'reviewerSubjectId', p_row.reviewer_subject_id,
    'scope', p_row.scope,
    'allowedPrincipalIds', to_jsonb(p_row.allowed_principal_ids),
    'expiresAt', p_row.expires_at,
    'status', p_row.status,
    'rollbackParentId', p_row.rollback_parent_id,
    'labels', to_jsonb(p_row.labels),
    'idempotencyKey', p_row.idempotency_key,
    'createdAt', p_row.created_at,
    'revokedAt', p_row.revoked_at,
    'grantActive', p_row.grant_active,
    'sanitized', p_row.sanitized
  );
$$;

CREATE OR REPLACE FUNCTION app.api_propose_learning_revision(
  p_secret text,
  p_subject_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_kind text,
  p_key text,
  p_content text,
  p_content_digest text,
  p_tested_sha text,
  p_artifact_digest text,
  p_failure_evidence text,
  p_pass_after_evidence text,
  p_tests_passed boolean,
  p_source_status text,
  p_scope text,
  p_allowed_principal_ids uuid[],
  p_expires_at timestamptz,
  p_rollback_parent_id uuid,
  p_labels text[],
  p_idempotency_key text,
  p_sanitized boolean
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, app, extensions
AS $$
DECLARE
  v_existing public.learning_revisions%ROWTYPE;
  v_row public.learning_revisions%ROWTYPE;
  v_key text;
  v_digest text;
  v_content text := btrim(coalesce(p_content, ''));
  v_revision integer;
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
  IF p_kind NOT IN ('skill', 'master_prompt', 'lesson') THEN
    RAISE EXCEPTION 'kind must be skill, master_prompt, or lesson';
  END IF;
  IF coalesce(p_sanitized, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'learning content must be sanitized';
  END IF;
  IF v_content = '' OR char_length(v_content) > 4000 THEN
    RAISE EXCEPTION 'learning content required';
  END IF;
  IF v_content ~* '(sk-[A-Za-z0-9]{8,}|Bearer[[:space:]]+[A-Za-z0-9._-]+|MEMORY_OS_API_SECRET|service_role|BEGIN (RSA |OPENSSH )?PRIVATE KEY)' THEN
    RAISE EXCEPTION 'learning content must be sanitized';
  END IF;
  IF coalesce(p_failure_evidence, '') ~* '(sk-[A-Za-z0-9]{8,}|Bearer[[:space:]]+[A-Za-z0-9._-]+|MEMORY_OS_API_SECRET|service_role|BEGIN (RSA |OPENSSH )?PRIVATE KEY)'
    OR coalesce(p_pass_after_evidence, '') ~* '(sk-[A-Za-z0-9]{8,}|Bearer[[:space:]]+[A-Za-z0-9._-]+|MEMORY_OS_API_SECRET|service_role|BEGIN (RSA |OPENSSH )?PRIVATE KEY)' THEN
    RAISE EXCEPTION 'learning evidence must be sanitized';
  END IF;
  v_key := CASE WHEN p_kind = 'master_prompt' THEN 'canonical' ELSE nullif(btrim(coalesce(p_key, '')), '') END;
  IF v_key IS NULL THEN
    RAISE EXCEPTION 'key required';
  END IF;
  IF p_kind = 'master_prompt' AND nullif(btrim(coalesce(p_key, '')), '') IS NOT NULL AND btrim(p_key) <> 'canonical' THEN
    RAISE EXCEPTION 'master prompt key must be canonical';
  END IF;
  v_digest := app.learning_content_digest(v_content);
  IF nullif(btrim(coalesce(p_content_digest, '')), '') IS NOT NULL AND lower(btrim(p_content_digest)) <> v_digest THEN
    RAISE EXCEPTION 'content digest mismatch';
  END IF;
  IF nullif(btrim(coalesce(p_idempotency_key, '')), '') IS NULL THEN
    RAISE EXCEPTION 'idempotency_key required';
  END IF;
  IF nullif(btrim(coalesce(p_scope, '')), '') IS NULL THEN
    RAISE EXCEPTION 'scope required';
  END IF;

  SELECT * INTO v_existing
  FROM public.learning_revisions
  WHERE workspace_id = p_workspace_id AND idempotency_key = btrim(p_idempotency_key);
  IF FOUND THEN
    IF v_existing.content_digest <> v_digest
      OR v_existing.kind <> p_kind
      OR v_existing.revision_key <> v_key
      OR v_existing.project_id <> p_project_id THEN
      RAISE EXCEPTION 'idempotency key reused with different learning content';
    END IF;
    RETURN app.learning_revision_json(v_existing);
  END IF;

  IF p_kind = 'master_prompt' AND EXISTS (
    SELECT 1 FROM public.learning_revisions
    WHERE workspace_id = p_workspace_id
      AND kind = 'master_prompt'
      AND project_id <> p_project_id
      AND status <> 'rejected'
  ) THEN
    RAISE EXCEPTION 'canonical master prompt already exists in another project';
  END IF;

  SELECT coalesce(max(revision), 0) + 1 INTO v_revision
  FROM public.learning_revisions
  WHERE workspace_id = p_workspace_id
    AND project_id = p_project_id
    AND kind = p_kind
    AND revision_key = v_key;

  INSERT INTO public.learning_revisions (
    workspace_id, project_id, kind, revision_key, revision, content, content_digest,
    tested_sha, artifact_digest, failure_evidence, pass_after_evidence, tests_passed,
    source_status, author_subject_id, scope, allowed_principal_ids, expires_at,
    status, rollback_parent_id, labels, idempotency_key, sanitized, grant_active
  ) VALUES (
    p_workspace_id, p_project_id, p_kind, v_key, v_revision, v_content, v_digest,
    nullif(lower(btrim(coalesce(p_tested_sha, ''))), ''),
    nullif(lower(btrim(coalesce(p_artifact_digest, ''))), ''),
    nullif(btrim(coalesce(p_failure_evidence, '')), ''),
    nullif(btrim(coalesce(p_pass_after_evidence, '')), ''),
    coalesce(p_tests_passed, false),
    coalesce(nullif(btrim(coalesce(p_source_status, '')), ''), 'candidate'),
    p_subject_id,
    btrim(p_scope),
    coalesce(p_allowed_principal_ids, '{}'),
    p_expires_at,
    'candidate',
    p_rollback_parent_id,
    coalesce(p_labels, '{}'),
    btrim(p_idempotency_key),
    true,
    false
  )
  RETURNING * INTO v_row;

  RETURN app.learning_revision_json(v_row);
END;
$$;

CREATE OR REPLACE FUNCTION app.api_review_learning_revision(
  p_secret text,
  p_subject_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_revision_id uuid,
  p_decision text,
  p_expected_digest text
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
  p_expected_sha text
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
  SELECT * INTO v_row FROM public.learning_revisions WHERE id = p_revision_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'learning revision not found';
  END IF;
  IF v_row.workspace_id <> p_workspace_id OR v_row.project_id <> p_project_id THEN
    RAISE EXCEPTION 'learning revision project mismatch';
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
  END IF;
  UPDATE public.learning_revisions
  SET status = 'promoted', grant_active = true
  WHERE id = v_row.id
  RETURNING * INTO v_row;
  RETURN app.learning_revision_json(v_row);
END;
$$;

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
  -- Labels such as latest/trusted never widen the principal grant.
  PERFORM p_requested_label;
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

REVOKE ALL ON FUNCTION app.learning_content_digest(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION app.learning_revision_json(public.learning_revisions) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION app.api_propose_learning_revision(text, uuid, uuid, uuid, text, text, text, text, text, text, text, text, boolean, text, text, uuid[], timestamptz, uuid, text[], text, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION app.api_review_learning_revision(text, uuid, uuid, uuid, uuid, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION app.api_promote_learning_revision(text, uuid, uuid, uuid, uuid, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION app.api_resolve_learning_revision(text, uuid, uuid, uuid, text, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION app.api_revoke_learning_revision(text, uuid, uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION app.api_rollback_learning_revision(text, uuid, uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION app.api_propose_learning_revision(text, uuid, uuid, uuid, text, text, text, text, text, text, text, text, boolean, text, text, uuid[], timestamptz, uuid, text[], text, boolean) TO service_role;
GRANT EXECUTE ON FUNCTION app.api_review_learning_revision(text, uuid, uuid, uuid, uuid, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION app.api_promote_learning_revision(text, uuid, uuid, uuid, uuid, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION app.api_resolve_learning_revision(text, uuid, uuid, uuid, text, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION app.api_revoke_learning_revision(text, uuid, uuid, uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION app.api_rollback_learning_revision(text, uuid, uuid, uuid, uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.api_propose_learning_revision(
  p_secret text, p_subject_id uuid, p_workspace_id uuid, p_project_id uuid, p_kind text, p_key text,
  p_content text, p_content_digest text, p_tested_sha text, p_artifact_digest text,
  p_failure_evidence text, p_pass_after_evidence text, p_tests_passed boolean, p_source_status text,
  p_scope text, p_allowed_principal_ids uuid[], p_expires_at timestamptz, p_rollback_parent_id uuid,
  p_labels text[], p_idempotency_key text, p_sanitized boolean
) RETURNS jsonb LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public, app AS $$
  SELECT app.api_propose_learning_revision(
    p_secret, p_subject_id, p_workspace_id, p_project_id, p_kind, p_key, p_content, p_content_digest,
    p_tested_sha, p_artifact_digest, p_failure_evidence, p_pass_after_evidence, p_tests_passed,
    p_source_status, p_scope, p_allowed_principal_ids, p_expires_at, p_rollback_parent_id,
    p_labels, p_idempotency_key, p_sanitized
  );
$$;

CREATE OR REPLACE FUNCTION public.api_review_learning_revision(
  p_secret text, p_subject_id uuid, p_workspace_id uuid, p_project_id uuid, p_revision_id uuid,
  p_decision text, p_expected_digest text
) RETURNS jsonb LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public, app AS $$
  SELECT app.api_review_learning_revision(
    p_secret, p_subject_id, p_workspace_id, p_project_id, p_revision_id, p_decision, p_expected_digest
  );
$$;

CREATE OR REPLACE FUNCTION public.api_promote_learning_revision(
  p_secret text, p_subject_id uuid, p_workspace_id uuid, p_project_id uuid, p_revision_id uuid,
  p_expected_digest text, p_expected_sha text
) RETURNS jsonb LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public, app AS $$
  SELECT app.api_promote_learning_revision(
    p_secret, p_subject_id, p_workspace_id, p_project_id, p_revision_id, p_expected_digest, p_expected_sha
  );
$$;

CREATE OR REPLACE FUNCTION public.api_resolve_learning_revision(
  p_secret text, p_subject_id uuid, p_workspace_id uuid, p_project_id uuid, p_kind text, p_key text,
  p_requested_label text DEFAULT NULL
) RETURNS jsonb LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public, app AS $$
  SELECT app.api_resolve_learning_revision(
    p_secret, p_subject_id, p_workspace_id, p_project_id, p_kind, p_key, p_requested_label
  );
$$;

CREATE OR REPLACE FUNCTION public.api_revoke_learning_revision(
  p_secret text, p_subject_id uuid, p_workspace_id uuid, p_project_id uuid, p_revision_id uuid
) RETURNS jsonb LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public, app AS $$
  SELECT app.api_revoke_learning_revision(
    p_secret, p_subject_id, p_workspace_id, p_project_id, p_revision_id
  );
$$;

CREATE OR REPLACE FUNCTION public.api_rollback_learning_revision(
  p_secret text, p_subject_id uuid, p_workspace_id uuid, p_project_id uuid, p_revision_id uuid
) RETURNS jsonb LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public, app AS $$
  SELECT app.api_rollback_learning_revision(
    p_secret, p_subject_id, p_workspace_id, p_project_id, p_revision_id
  );
$$;

REVOKE ALL ON FUNCTION public.api_propose_learning_revision(text, uuid, uuid, uuid, text, text, text, text, text, text, text, text, boolean, text, text, uuid[], timestamptz, uuid, text[], text, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.api_review_learning_revision(text, uuid, uuid, uuid, uuid, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.api_promote_learning_revision(text, uuid, uuid, uuid, uuid, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.api_resolve_learning_revision(text, uuid, uuid, uuid, text, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.api_revoke_learning_revision(text, uuid, uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.api_rollback_learning_revision(text, uuid, uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.api_propose_learning_revision(text, uuid, uuid, uuid, text, text, text, text, text, text, text, text, boolean, text, text, uuid[], timestamptz, uuid, text[], text, boolean) TO service_role;
GRANT EXECUTE ON FUNCTION public.api_review_learning_revision(text, uuid, uuid, uuid, uuid, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.api_promote_learning_revision(text, uuid, uuid, uuid, uuid, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.api_resolve_learning_revision(text, uuid, uuid, uuid, text, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.api_revoke_learning_revision(text, uuid, uuid, uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.api_rollback_learning_revision(text, uuid, uuid, uuid, uuid) TO service_role;
