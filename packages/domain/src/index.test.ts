import { describe, expect, it } from 'vitest';
import {
  assertNonEmptyWorkspaceId,
  filterCurrentMemories,
  MemoryStore,
  nextProjectStateVersion,
  packageName,
  sensitivityRank,
  type MemoryRecord,
} from './index.js';

describe('domain', () => {
  it('exports package name', () => {
    expect(packageName).toBe('domain');
  });

  it('accepts non-empty workspace ids', () => {
    expect(assertNonEmptyWorkspaceId('ws_demo')).toBe('ws_demo');
  });

  it('rejects empty workspace ids', () => {
    expect(() => assertNonEmptyWorkspaceId('  ')).toThrow(/workspace_id/);
  });

  it('ranks sensitivity', () => {
    expect(sensitivityRank('public')).toBeLessThan(sensitivityRank('restricted'));
  });

  it('filters current truth', () => {
    const records = [
      { status: 'verified' },
      { status: 'superseded' },
      { status: 'active' },
    ] as MemoryRecord[];
    expect(filterCurrentMemories(records).map((r) => r.status)).toEqual([
      'verified',
      'active',
    ]);
  });

  it('records the same trusted source origin for ordinary and smoke-shaped decisions', () => {
    const store = new MemoryStore();
    const workspaceId = '11111111-1111-4111-8111-111111111111';
    const projectId = '44444444-4444-4444-8444-444444444402';
    const actorSubjectId = '33333333-3333-4333-8333-333333333303';
    const ordinary = store.createDecision({
      workspaceId,
      projectId,
      title: 'Ordinary operational decision',
      content: 'Synthetic ordinary write.',
      actorSubjectId,
      idempotencyKey: 'ordinary-decision-1',
    });
    const smokeShaped = store.createDecision({
      workspaceId,
      projectId,
      title: 'ChatGPT smoke decision synthetic-key',
      content: 'Pilot MCP write via streamable HTTP; marker=synthetic-key',
      actorSubjectId,
      idempotencyKey: 'smoke-chatgpt-synthetic-key',
    });
    const retry = store.createDecision({
      workspaceId,
      projectId,
      title: 'Ordinary operational decision',
      content: 'Synthetic ordinary write.',
      actorSubjectId,
      idempotencyKey: 'ordinary-decision-1',
    });

    expect(ordinary.metadata).toMatchObject({
      source: {
        provider: 'manual',
        eventType: 'memory.decision.created',
      },
      provenance: { origin: 'manual.decision' },
    });
    expect(smokeShaped.metadata).toMatchObject({
      source: {
        provider: 'manual',
        eventType: 'memory.decision.created',
      },
      provenance: { origin: 'manual.decision' },
    });
    expect(ordinary.metadata).not.toHaveProperty('sourceClassification');
    expect(smokeShaped.metadata).not.toHaveProperty('sourceClassification');
    expect(ordinary.status).toBe('verified');
    expect(smokeShaped.status).toBe('verified');
    expect(retry.id).toBe(ordinary.id);
    expect(retry.metadata).toEqual(ordinary.metadata);
  });

  it('records producer-owned receipt fields on state and handoff writes', () => {
    const store = new MemoryStore();
    const workspaceId = '11111111-1111-4111-8111-111111111111';
    const projectId = '44444444-4444-4444-8444-444444444402';
    const actorSubjectId = '33333333-3333-4333-8333-333333333303';
    const state = store.upsertProjectState({
      workspaceId,
      projectId,
      expectedVersion: 0,
      actorSubjectId,
      summary: 'Producer state',
      state: {
        stage: 'receipt',
        completed: [],
        in_progress: [],
        blocked: [],
        next: [],
        risks: [],
        active_decisions: [],
      },
    });
    const handoff = store.createHandoff({
      workspaceId,
      projectId,
      fromSubjectId: actorSubjectId,
      payload: {
        completed: [],
        artifacts: [],
        validation: [],
        open_items: [],
        blockers: [],
        recommended_next: [],
      },
    });

    expect(state.createdBySubject).toBe(actorSubjectId);
    expect(state.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(state).not.toHaveProperty('sourceClassification');
    expect(handoff.fromSubjectId).toBe(actorSubjectId);
    expect(handoff.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(handoff).not.toHaveProperty('sourceClassification');
    expect(store.getProjectState(projectId)).toEqual(state);
    expect(store.latestHandoff(projectId)).toEqual(handoff);
  });

  it('enforces optimistic project state versioning', () => {
    expect(nextProjectStateVersion(null, 0)).toBe(1);
    expect(() => nextProjectStateVersion(null, 1)).toThrow(/conflict/);
  });
});
