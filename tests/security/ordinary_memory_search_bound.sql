-- Local synthetic ordinary-search fixture. Does not use hosted data.
-- Compares the review-head shape (serialize every match, then limit) with the
-- narrow shape (rank and limit, then serialize the bounded pool).

CREATE EXTENSION IF NOT EXISTS vector;

DROP TABLE IF EXISTS ordinary_search_fixture;
CREATE TABLE ordinary_search_fixture (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL,
  title text NOT NULL,
  content text NOT NULL,
  status text NOT NULL,
  importance numeric(4, 3) NOT NULL,
  confidence numeric(4, 3) NOT NULL,
  score double precision NOT NULL,
  embedding jsonb,
  embedding_vector vector(32),
  embedding_vector_hq vector(1536)
);

INSERT INTO ordinary_search_fixture
SELECT
  gen_random_uuid(),
  '44444444-4444-4444-8444-444444444402'::uuid,
  'synthetic ordinary read ' || g,
  repeat('ordinary memory body ', 120) || g,
  'verified',
  0.500,
  0.800,
  g::double precision,
  (SELECT jsonb_agg(round((random())::numeric, 6)) FROM generate_series(1, 32)),
  (SELECT array_agg(random()::float4)::vector(32) FROM generate_series(1, 32)),
  (SELECT array_agg(random()::float4)::vector(1536) FROM generate_series(1, 1536))
FROM generate_series(1, 1200) AS g;

ANALYZE ordinary_search_fixture;

CREATE TEMP TABLE ordinary_search_current AS
SELECT COALESCE((
  SELECT jsonb_agg(hit ORDER BY (hit->>'score')::float8 DESC)
  FROM (
    SELECT candidate.hit
    FROM (
      SELECT jsonb_build_object(
        'memory', to_jsonb(m),
        'score', m.score
      ) AS hit
      FROM ordinary_search_fixture m
      WHERE m.title ILIKE '%ordinary%' OR m.content ILIKE '%ordinary%'
    ) candidate
    ORDER BY (candidate.hit->>'score')::float8 DESC
    LIMIT 24
  ) ranked
), '[]'::jsonb) AS payload;

CREATE TEMP TABLE ordinary_search_bounded AS
SELECT COALESCE((
  SELECT jsonb_agg(hit ORDER BY (hit->>'score')::float8 DESC)
  FROM (
    SELECT jsonb_build_object(
      'memory', to_jsonb(m),
      'score', ranked.score
    ) AS hit,
    ranked.score
    FROM (
      SELECT m.id, m.score
      FROM ordinary_search_fixture m
      WHERE m.title ILIKE '%ordinary%' OR m.content ILIKE '%ordinary%'
      ORDER BY m.score DESC
      LIMIT 24
    ) ranked
    JOIN ordinary_search_fixture m ON m.id = ranked.id
  ) limited
), '[]'::jsonb) AS payload;

DO $$
DECLARE
  current_ids text;
  bounded_ids text;
  current_hits integer;
  bounded_hits integer;
BEGIN
  SELECT jsonb_array_length(payload) INTO current_hits FROM ordinary_search_current;
  SELECT jsonb_array_length(payload) INTO bounded_hits FROM ordinary_search_bounded;
  IF current_hits <> 24 OR bounded_hits <> 24 THEN
    RAISE EXCEPTION 'ordinary search fixture expected 24 hits, got current=% bounded=%',
      current_hits, bounded_hits;
  END IF;

  SELECT string_agg(hit->'memory'->>'id', ',' ORDER BY hit->'memory'->>'id')
    INTO current_ids
  FROM ordinary_search_current, jsonb_array_elements(payload) AS hit;
  SELECT string_agg(hit->'memory'->>'id', ',' ORDER BY hit->'memory'->>'id')
    INTO bounded_ids
  FROM ordinary_search_bounded, jsonb_array_elements(payload) AS hit;
  IF current_ids IS DISTINCT FROM bounded_ids THEN
    RAISE EXCEPTION 'ordinary search fixture ranking drift';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM ordinary_search_bounded, jsonb_array_elements(payload) AS hit
    WHERE hit->'memory'->'embedding_vector_hq' IS NULL
  ) THEN
    RAISE EXCEPTION 'ordinary search fixture dropped rerank vectors';
  END IF;
END;
$$;

SELECT
  (SELECT jsonb_array_length(payload) FROM ordinary_search_current) AS current_hits,
  (SELECT jsonb_array_length(payload) FROM ordinary_search_bounded) AS bounded_hits,
  (SELECT count(*) FROM ordinary_search_fixture) AS fixture_rows;
