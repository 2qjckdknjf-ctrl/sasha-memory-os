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
    const current = JSON.parse(repoFile('docs/engineering/CURRENT_STATE.json'));

    expect(api).toContain("'/v1/projects/:id/context-pack'");
    expect(mcp).toContain('buildProjectContextPack');
    expect(edge).toContain('buildEdgeProjectContextPack');
    expect(cursor).toContain("result.packVersion === 'm18-s02-v1'");
    expect(cursor).toContain('generatedAt: result.generatedAt ?? null');
    expect(cursor).toContain('canonicalDecisions: result.canonicalDecisions ?? []');
    expect(cursor).toContain('provenance: result.provenance ?? null');
    expect(aclMigration).toContain("'project_state',");
    expect(aclMigration).toContain("'handoff',");
    expect(aclMigration.match(/app\.has_acl\(/g)?.length).toBeGreaterThanOrEqual(6);
    expect(aclMigration).toContain('to_jsonb(m)');
    const sharedPack = repoFile('packages/schemas/src/projectContextPack.ts');
    const edgePack = repoFile('supabase/functions/memory-mcp/projectContextPack.ts');
    expect(sharedPack).toContain('sourceClassification');
    expect(sharedPack).toContain('record.verified !== true');
    expect(sharedPack).toContain("verifiedMemorySourceClass(memory) === 'operational'");
    expect(edgePack).toContain('sourceClassification');
    expect(edgePack).toContain('record.verified !== true');
    expect(edgePack).toContain('verifiedMemorySourceClass(memory) === "operational"');
    const decisionWrite = repoFile('supabase/migrations/20260811130000_api_rpcs.sql');
    const smoke = repoFile('scripts/smoke-mcp-chatgpt.sh');
    const decisionSchema = repoFile('packages/schemas/src/memory.ts');
    expect(decisionWrite).toContain("'manual', 'memory.decision.created'");
    expect(decisionWrite).not.toContain('sourceClassification');
    expect(decisionWrite).not.toContain('p_source_classification');
    expect(smoke).toContain('"memory.store_decision"');
    expect(decisionSchema).not.toContain('sourceClassification');
    const stateWrite = repoFile(
      'supabase/migrations/20260811131000_api_upsert_project_state.sql',
    );
    const handoffWrite = repoFile(
      'supabase/migrations/20260819143000_control_center_backend_gaps.sql',
    );
    expect(stateWrite).toContain('created_by_subject');
    expect(stateWrite).toContain('p_subject_id');
    expect(stateWrite).not.toContain('sourceClassification');
    expect(handoffWrite).toContain('from_subject_id, to_subject_id, payload');
    expect(handoffWrite).toContain('p_subject_id, p_to_subject_id, p_payload');
    expect(sharedPack).toContain('createdBySubject ?? row.created_by_subject');
    expect(sharedPack).toContain('fromSubjectId ?? row.from_subject_id');
    expect(edgePack).toContain('createdBySubject ?? row.created_by_subject');
    expect(edgePack).toContain('fromSubjectId ?? row.from_subject_id');
    expect(decisionSchema).toContain('export const upsertProjectStateSchema');
    expect(decisionSchema).not.toContain('sourceClassification');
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
