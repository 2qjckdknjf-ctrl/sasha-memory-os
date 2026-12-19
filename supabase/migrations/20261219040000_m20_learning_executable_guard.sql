-- MEM-1202-01: reject executable shell/network instructions in learning content.
-- Do not apply until the slice PR is merged and trusted main CI passes.

CREATE OR REPLACE FUNCTION app.learning_content_has_executable(p_content text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public, app
AS $$
  SELECT coalesce(p_content, '') ~* '(^|\n)[[:space:]]*#!/|(^|\n)[[:space:]]*(ba)?sh[[:space:]]+-c|```(ba)?sh|/bin/(ba)?sh|\mrm[[:space:]]+-rf|\m(curl|wget)[[:space:]]+(-[[:alpha:]]|https?://)|\meval[[:space:]]*\(|\mnc[[:space:]]+-[[:alpha:]]|/dev/tcp/';
$$;

REVOKE ALL ON FUNCTION app.learning_content_has_executable(text)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION app.reject_executable_learning_content()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, app
AS $$
BEGIN
  IF app.learning_content_has_executable(NEW.content) THEN
    RAISE EXCEPTION 'learning content must not contain executable instructions';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app.reject_executable_learning_content()
  FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_reject_executable_learning_content
  ON public.learning_revisions;
CREATE TRIGGER trg_reject_executable_learning_content
BEFORE INSERT OR UPDATE OF content ON public.learning_revisions
FOR EACH ROW EXECUTE FUNCTION app.reject_executable_learning_content();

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
  IF app.learning_content_has_executable(v_row.content) THEN
    RETURN NULL;
  END IF;
  -- Labels such as latest/trusted never widen the principal grant.
  PERFORM p_requested_label;
  RETURN app.learning_revision_json(v_row);
END;
$$;

REVOKE ALL ON FUNCTION app.api_promote_learning_revision(text, uuid, uuid, uuid, uuid, text, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION app.api_resolve_learning_revision(text, uuid, uuid, uuid, text, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION app.api_promote_learning_revision(text, uuid, uuid, uuid, uuid, text, text)
  TO service_role;
GRANT EXECUTE ON FUNCTION app.api_resolve_learning_revision(text, uuid, uuid, uuid, text, text, text)
  TO service_role;
