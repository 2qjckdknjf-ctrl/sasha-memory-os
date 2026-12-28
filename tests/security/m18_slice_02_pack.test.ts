import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { OFFICIAL_M18_PROJECT_CONTEXT_PACK } from '@memory-os/schemas';

function repoFile(relativePath: string): string {
  return readFileSync(
    fileURLToPath(new URL(`../../${relativePath}`, import.meta.url)),
    'utf8',
  );
}

describe('M18.2 project context pack', () => {
  it('freezes the bounded explicit-project contract', () => {
    expect(OFFICIAL_M18_PROJECT_CONTEXT_PACK).toMatchObject({
      version: 'm18-s02-v1',
      tokenBudget: { default: 1800, min: 768, max: 8000 },
      invariants: {
        explicitProjectRequired: true,
        crossProjectRecordFailsClosed: true,
        noDefaultProjectFallback: true,
        citationsRequiredForClaims: true,
        sourceFreshnessRequired: true,
        operationalFreshnessIndependentOfTransportSmoke: true,
        modeAToolCount: 7,
      },
    });
  });

  it('ships API, MCP, Edge and Cursor integration without an eighth tool', () => {
    const api = repoFile('apps/api/src/app.ts');
    const mcp = repoFile('apps/mcp-gateway/src/tools.ts');
    const edge = repoFile('supabase/functions/memory-mcp/index.ts');
    const cursor = repoFile('scripts/cursor-mcp-session.mjs');
    const aclMigration = repoFile(
      'supabase/migrations/20261013164246_m18_project_context_source_acl.sql',
    );
    const ephemeral = repoFile('scripts/ci-ephemeral-shared-memory-smoke.sh');
    const smoke = repoFile('scripts/smoke-mcp-chatgpt.sh');
    const workflow = repoFile('.github/workflows/ci.yml');
    const sharedPack = repoFile('packages/schemas/src/projectContextPack.ts');
    const edgePack = repoFile('supabase/functions/memory-mcp/projectContextPack.ts');
    const roma = repoFile('workers/roma-project-health/src/index.ts');
    const current = JSON.parse(repoFile('docs/engineering/CURRENT_STATE.json'));

    expect(api).toContain("'/v1/projects/:id/context-pack'");
    expect(mcp).toContain('buildProjectContextPack');
    expect(edge).toContain('buildEdgeProjectContextPack');
    expect(cursor).toContain("result.packVersion === 'm18-s02-v1'");
    expect(cursor).toContain('generatedAt: result.generatedAt ?? null');
    expect(cursor).toContain('canonicalDecisions: result.canonicalDecisions ?? []');
    expect(cursor).toContain('provenance: result.provenance ?? null');
    expect(cursor).toContain('sourceFreshness: result.sourceFreshness ?? null');
    expect(sharedPack).toContain('basis=operational_evidence; transport_smoke=not_evidence');
    expect(edgePack).toContain('basis=operational_evidence; transport_smoke=not_evidence');
    expect(roma).toContain(
      'operational evidence; transport smoke is not evidence',
    );
    expect(smoke).toContain(
      'transport_smoke=pass operational_freshness=not_established',
    );
    expect(workflow).toContain(
      'm6_edge_smoke_kind=transport_only operational_freshness=not_established',
    );
    expect(aclMigration).toContain("'project_state',");
    expect(aclMigration).toContain("'handoff',");
    expect(aclMigration.match(/app\.has_acl\(/g)?.length).toBeGreaterThanOrEqual(6);
    expect(ephemeral).toContain('m18_slice_02_context_acl_cases.sql');
    expect(current).toMatchObject({
      completedThrough: 'M20.4',
      nextSlice: 'M20_PRODUCTION_GA_COMPLETE',
      officialPacks: { m18ProjectContext: 'm18-s02-v1' },
      chatgptModeA: { toolCount: 7 },
      m18ProjectContextLiveReceipt: {
        memoryId: '9ac3fb2e-95de-42aa-aa34-e9954dc0228c',
        edgeFunctionVersion: 11,
        maxTokens: 1800,
        estimatedTokens: 1788,
        aistroykaNoFallback: true,
        sourceSpecificHandoffAcl: true,
      },
    });
  });
});
