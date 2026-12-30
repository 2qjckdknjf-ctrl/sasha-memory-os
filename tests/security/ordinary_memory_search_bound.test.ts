import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '../..');
const repoFile = (path: string): string =>
  readFileSync(resolve(root, path), 'utf8');

describe('ordinary memory search bound', () => {
  it('ranks and limits before serializing memory bodies and vectors', () => {
    const migration = repoFile(
      'supabase/migrations/20261230120000_ordinary_search_limit_before_payload.sql',
    );
    const reviewHead = repoFile(
      'supabase/migrations/20261015220000_m20_capture_idempotency_scope_guard.sql',
    );
    const liveRetrieval = repoFile('apps/api/src/m20LiveRetrieval.ts');
    const ci = repoFile('.github/workflows/ci.yml');

    const rankAt = migration.indexOf('ORDER BY scored.score DESC');
    const limitAt = migration.indexOf(
      'LIMIT LEAST(GREATEST(COALESCE(p_limit, 24), 1), 50)',
    );
    const joinAt = migration.indexOf('JOIN memory_records m ON m.id = ranked.id');
    expect(rankAt).toBeGreaterThan(-1);
    expect(limitAt).toBeGreaterThan(rankAt);
    expect(joinAt).toBeGreaterThan(limitAt);
    expect(migration).not.toContain("ORDER BY (candidate.hit->>'score')");
    expect(migration).toContain("WHEN pref.pinned THEN 1.75");
    expect(migration).toContain(
      'm.importance + coalesce(pref.importance_delta, 0.0)',
    );
    expect(migration).toContain('app.has_acl(');
    expect(migration).toContain('app.effective_memory_project_id(m.id)');
    expect(migration).toContain('TO service_role');
    expect(reviewHead).toContain(
      "ORDER BY (candidate.hit->>'score')::float8 DESC",
    );
    expect(liveRetrieval).toContain('const HYBRID_P95_THRESHOLD_MS = 2_000');
    expect(ci).toContain('m20-live-retrieval.sh');
  });
});
