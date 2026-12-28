import { describe, expect, it } from 'vitest';
import {
  buildProjectContextPack,
  OFFICIAL_M18_PROJECT_CONTEXT_PACK,
} from './projectContextPack';

const projectId = '44444444-4444-4444-8444-444444444402';

function verifiedSourceClassification(
  classification: 'operational' | 'transport_only',
  verified = true,
) {
  return {
    sourceClassification: {
      classification,
      verified,
    },
  };
}

function decision(input: {
  id: string;
  title: string;
  content: string;
  recordedAt: string;
  project?: string;
  classification?: 'operational' | 'transport_only' | 'legacy';
  verified?: boolean;
}) {
  return {
    id: input.id,
    title: input.title,
    content: input.content,
    status: 'verified',
    project_id: input.project ?? projectId,
    recorded_at: input.recordedAt,
    source_event_id: `event-${input.id}`,
    ...(input.classification === 'legacy'
      ? {}
      : {
          metadata: verifiedSourceClassification(
            input.classification ?? 'operational',
            input.verified ?? true,
          ),
        }),
  };
}

describe('M18.2 project context pack', () => {
  it('packs current goal, milestone, blockers, merges, next work and citations', () => {
    const pack = buildProjectContextPack(
      {
        projectId,
        decisions: [
          decision({
            id: 'm18-1',
            title: 'M18.1 CURSOR BOOTSTRAP LIVE PASS — PR #99',
            content:
              'PR: https://github.com/example/repo/pull/99\n- Merge SHA: 1111111111111111111111111111111111111111\n\nKnown external blockers remain: provider consent; Apple device E2E.\n\nNext canonical slice: M18.2_PROJECT_CONTEXT_PACK.',
            recordedAt: '2026-10-13T15:55:32.000Z',
          }),
          decision({
            id: 'canonical-plan',
            title: 'SASHA MEMORY OS — CANONICAL COMPLETION PLAN TO 100%',
            content: 'Canonical plan content.',
            recordedAt: '2026-10-13T12:59:10.000Z',
          }),
        ],
        tasks: [],
        facts: [],
        state: null,
        latestHandoff: {
          id: 'handoff-1',
          projectId,
          fromSubjectId: 'cursor',
          toSubjectId: 'roma',
          createdAt: '2026-10-13T15:59:00.000Z',
          payload: {
            completed: ['implementation complete'],
            validation: ['full gate passed'],
            open_items: ['review deployment receipt'],
            blockers: ['provider consent absent'],
            recommended_next: ['continue from handoff'],
          },
        },
      },
      {
        projectId,
        maxTokens: 1800,
        now: new Date('2026-10-13T16:00:00.000Z'),
      },
    );

    expect(pack.packVersion).toBe('m18-s02-v1');
    expect(pack.currentGoal?.text).toBe('continue from handoff');
    expect(pack.currentMilestone?.id).toBe('m18-1');
    expect(pack.activeBlockers.map((item) => item.text)).toEqual([
      'provider consent absent',
      'provider consent',
      'Apple device E2E.',
    ]);
    expect(pack.latestHandoff?.validation[0]?.text).toBe('full gate passed');
    expect(pack.nextWork[0]?.text).toBe('continue from handoff');
    expect(pack.nextWork[1]?.text).toBe('review deployment receipt');
    expect(pack.recentMerges[0]).toMatchObject({
      pullRequestUrl: 'https://github.com/example/repo/pull/99',
      mergeSha: '1111111111111111111111111111111111111111',
    });
    expect(pack.sourceFreshness.status).toBe('fresh');
    expect(pack.sourceFreshness.citations).toEqual(['handoff:handoff-1']);
    expect(pack.citations.map((citation) => citation.id)).toContain('memory:m18-1');
    expect(pack.citations.map((citation) => citation.id)).toContain(
      'handoff:handoff-1',
    );
    expect(pack.provenance).toMatchObject({
      source: 'context.project',
      subjectScoped: true,
      explicitProject: true,
    });
    expect(pack.budget.estimatedTokens).toBeLessThanOrEqual(1800);
  });

  it('leaves current milestone empty for ordinary decisions', () => {
    const pack = buildProjectContextPack(
      {
        projectId,
        decisions: [
          decision({
            id: 'ordinary-decision',
            title: 'Canonical project architecture',
            content:
              'Blockers:\n- not an operational blocker\nNext allowed slice: NOT_A_MILESTONE',
            recordedAt: '2026-10-13T15:59:00.000Z',
          }),
        ],
      },
      { projectId },
    );

    expect(pack.canonicalDecisions[0]?.id).toBe('ordinary-decision');
    expect(pack.currentMilestone).toBeNull();
    expect(pack.activeBlockers).toEqual([]);
    expect(pack.nextWork).toEqual([]);
  });

  it('routes handoff open items to next work instead of blockers', () => {
    const pack = buildProjectContextPack(
      {
        projectId,
        decisions: [],
        tasks: [],
        facts: [],
        latestHandoff: {
          id: 'healthy-handoff',
          project_id: projectId,
          created_at: '2026-10-13T15:59:00.000Z',
          payload: {
            open_items: ['finish documentation'],
            blockers: [],
          },
        },
      },
      { projectId },
    );

    expect(pack.activeBlockers).toEqual([]);
    expect(pack.currentGoal?.text).toBe('finish documentation');
    expect(pack.nextWork.map((item) => item.text)).toEqual([
      'finish documentation',
    ]);
  });

  it('uses bounded project state as a freshness source when no memories exist', () => {
    const pack = buildProjectContextPack(
      {
        projectId,
        decisions: [],
        tasks: [],
        facts: [],
        state: {
          id: 'state-1',
          project_id: projectId,
          summary: 'state '.repeat(2_000),
          createdBySubject: '33333333-3333-4333-8333-333333333303',
          createdAt: '2026-10-13T15:59:30.000Z',
          state: {
            risks: ['contested source remains unresolved'],
          },
        },
      },
      {
        projectId,
        maxTokens: 768,
        now: new Date('2026-10-13T16:00:00.000Z'),
      },
    );

    expect(pack.sourceFreshness).toMatchObject({
      status: 'fresh',
      newestRecordedAt: '2026-10-13T15:59:30.000Z',
      citations: ['project-state:state-1'],
    });
    expect(pack.citations[0]?.title?.length).toBeLessThanOrEqual(220);
    expect(pack.unresolvedConflicts).toEqual([
      {
        text: 'contested source remains unresolved',
        citations: ['project-state:state-1'],
      },
    ]);
    expect(pack.budget.estimatedTokens).toBeLessThanOrEqual(768);
  });

  it('prioritizes project-state active decision pins over newer decisions', () => {
    const pinnedId = '66666666-6666-4666-8666-666666666601';
    const newer = Array.from({ length: 7 }, (_, index) =>
      decision({
        id: `newer-${index}`,
        title: `Newer decision ${index}`,
        content: `Newer decision content ${index}`,
        recordedAt: `2026-10-13T15:5${index}:00.000Z`,
      }),
    );
    const pack = buildProjectContextPack(
      {
        projectId,
        decisions: [
          ...newer,
          decision({
            id: pinnedId,
            title: 'Pinned architecture decision',
            content: 'This older decision remains canonical by project state.',
            recordedAt: '2026-10-01T00:00:00.000Z',
          }),
        ],
        state: {
          id: 'state-pins',
          project_id: projectId,
          state: { active_decisions: [pinnedId] },
        },
      },
      { projectId, maxTokens: 1800 },
    );

    expect(pack.canonicalDecisions[0]?.id).toBe(pinnedId);
    expect(pack.canonicalDecisions).toHaveLength(6);
  });

  it('lets newer project state supersede stale milestone next work', () => {
    const pack = buildProjectContextPack(
      {
        projectId,
        decisions: [
          decision({
            id: 'older-milestone',
            title: 'M18.1 live pass',
            content: 'Next canonical slice: M18.2_OLD_NEXT',
            recordedAt: '2026-10-13T15:00:00.000Z',
          }),
        ],
        tasks: [
          {
            id: 'older-task',
            title: 'Superseded task',
            content: 'Do not keep this older task actionable.',
            status: 'active',
            project_id: projectId,
            recorded_at: '2026-10-13T15:30:00.000Z',
          },
        ],
        facts: [],
        state: {
          id: 'newer-state',
          project_id: projectId,
          createdAt: '2026-10-13T15:59:00.000Z',
          state: { next: ['M18.2_REVISED_NEXT'] },
        },
        latestHandoff: {
          id: 'older-handoff',
          project_id: projectId,
          created_at: '2026-10-13T15:45:00.000Z',
          payload: { recommended_next: ['STALE_HANDOFF_NEXT'] },
        },
      },
      {
        projectId,
        now: new Date('2026-10-13T16:00:00.000Z'),
      },
    );

    expect(pack.currentGoal).toEqual({
      text: 'M18.2_REVISED_NEXT',
      citations: ['project-state:newer-state'],
    });
    expect(pack.nextWork).toEqual([pack.currentGoal]);
  });

  it('prioritizes officially tracked in-progress work from project state', () => {
    const pack = buildProjectContextPack(
      {
        projectId,
        decisions: [],
        tasks: [],
        facts: [],
        state: {
          id: 'active-state',
          project_id: projectId,
          summary: 'General project summary',
          createdAt: '2026-10-13T15:59:00.000Z',
          state: {
            in_progress: ['Finish the live context-pack acceptance'],
          },
        },
      },
      { projectId },
    );

    expect(pack.currentGoal).toEqual({
      text: 'Finish the live context-pack acceptance',
      citations: ['project-state:active-state'],
    });
    expect(pack.nextWork[0]).toEqual(pack.currentGoal);
  });

  it('projects active task memories into current goal and next work', () => {
    const pack = buildProjectContextPack(
      {
        projectId,
        decisions: [],
        tasks: [
          {
            id: 'task-1',
            title: 'Ship connector recovery',
            content: 'Restore the provider callback and verify the receipt.',
            status: 'active',
            project_id: projectId,
            recorded_at: '2026-10-13T15:59:00.000Z',
          },
        ],
        facts: [],
      },
      {
        projectId,
        now: new Date('2026-10-13T16:00:00.000Z'),
      },
    );

    expect(pack.currentGoal?.text).toContain('Ship connector recovery');
    expect(pack.currentGoal?.citations).toEqual(['memory:task-1']);
    expect(pack.nextWork[0]).toEqual(pack.currentGoal);
  });

  it('lets newer project state replace stale milestone blockers', () => {
    const raw = {
      projectId,
      decisions: [
        decision({
          id: 'older-blockers',
          title: 'M18.1 live pass',
          content: 'Blockers:\n- stale blocker one\n- stale blocker two',
          recordedAt: '2026-10-13T15:00:00.000Z',
        }),
      ],
      state: {
        id: 'newer-blocker-state',
        project_id: projectId,
        createdAt: '2026-10-13T15:59:00.000Z',
        state: { blocked: ['current blocker'] },
      },
    };
    const options = {
      projectId,
      now: new Date('2026-10-13T16:00:00.000Z'),
    };
    const pack = buildProjectContextPack(raw, options);
    expect(pack.activeBlockers).toEqual([
      {
        text: 'current blocker',
        citations: ['project-state:newer-blocker-state'],
      },
    ]);

    const cleared = buildProjectContextPack(
      {
        ...raw,
        state: { ...raw.state, state: { blocked: [] } },
      },
      options,
    );
    expect(cleared.activeBlockers).toEqual([]);
  });

  it('drops explicit no-blocker sentinels from milestone evidence', () => {
    const pack = buildProjectContextPack(
      {
        projectId,
        decisions: [
          decision({
            id: 'clear-milestone',
            title: 'M18.2 live pass',
            content: 'Blockers:\n- none',
            recordedAt: '2026-10-13T15:59:00.000Z',
          }),
        ],
      },
      { projectId },
    );

    expect(pack.activeBlockers).toEqual([]);
  });

  it('stops blocker parsing at every supported next-work label', () => {
    for (const [index, label] of [
      'Next allowed slice',
      'Next slice',
    ].entries()) {
      const pack = buildProjectContextPack(
        {
          projectId,
          decisions: [
            decision({
              id: `bounded-blockers-${index}`,
              title: 'M18.2 live pass',
              content: `Blockers:\n- provider consent\n${label}: M18.3_ROMA_INTEGRATION`,
              recordedAt: '2026-10-13T15:59:00.000Z',
            }),
          ],
        },
        { projectId },
      );

      expect(pack.activeBlockers.map((item) => item.text)).toEqual([
        'provider consent',
      ]);
      expect(pack.nextWork[0]?.text).toBe('M18.3_ROMA_INTEGRATION');
    }
  });

  it('keeps planning and negated records from becoming the current milestone', () => {
    const pack = buildProjectContextPack(
      {
        projectId,
        decisions: [
          decision({
            id: 'planning-0512',
            title:
              'SASHA MEMORY OS — PLANNING RECONCILIATION 2026-12-05 — M20 / MEM-1203-01',
            content:
              'Тип: подтверждённое решение о планировании. Это не milestone, не свидетельство реализации и не разрешение на выпуск.\nNext canonical slice: WRONG_PLANNING_NEXT',
            recordedAt: '2026-12-10T10:00:00.000Z',
          }),
          decision({
            id: 'negated-milestone',
            title: 'M20.4 is not a milestone',
            content: 'This note is not runtime milestone evidence.',
            recordedAt: '2026-12-09T10:00:00.000Z',
          }),
          decision({
            id: 'future-live-pass',
            title: 'M20.5 LIVE PASS',
            content: 'Next canonical slice: FUTURE_NEXT',
            recordedAt: '2026-12-20T10:00:00.000Z',
          }),
          decision({
            id: 'accepted-runtime',
            title: 'M20.4 privacy compliance LIVE PASS',
            content: 'Next canonical slice: RIGHT_RUNTIME_NEXT',
            recordedAt: '2026-11-26T10:00:00.000Z',
          }),
        ],
      },
      {
        projectId,
        now: new Date('2026-12-10T12:00:00.000Z'),
      },
    );

    expect(pack.currentMilestone?.id).toBe('accepted-runtime');
    expect(pack.nextWork[0]?.text).toBe('RIGHT_RUNTIME_NEXT');
    expect(pack.sourceFreshness.newestRecordedAt).toBe(
      '2026-11-26T10:00:00.000Z',
    );
    expect(pack.sourceFreshness.citations).toEqual(['memory:accepted-runtime']);
    expect(pack.sourceFreshness.status).toBe('stale');
  });

  it('keeps stale operational evidence stale when a fresh transport-only record arrives', () => {
    const now = new Date('2026-12-10T12:00:00.000Z');
    const pack = buildProjectContextPack(
      {
        projectId,
        decisions: [
          decision({
            id: 'stale-operational',
            title: 'ChatGPT smoke decision should not decide class',
            content: 'Operational runtime evidence from the previous day.',
            recordedAt: '2026-11-26T10:00:00.000Z',
            classification: 'operational',
          }),
          decision({
            id: 'fresh-transport',
            title: 'Operational evidence LIVE PASS',
            content: 'Transport probe completed.',
            recordedAt: '2026-12-10T11:00:00.000Z',
            classification: 'transport_only',
          }),
        ],
      },
      { projectId, now },
    );

    expect(pack.sourceFreshness).toMatchObject({
      status: 'stale',
      newestRecordedAt: '2026-11-26T10:00:00.000Z',
      citations: ['memory:stale-operational'],
    });
  });

  it('treats transport-only, unverified, and legacy unclassified memories as unknown freshness', () => {
    const now = new Date('2026-12-10T12:00:00.000Z');
    const transportOnly = buildProjectContextPack(
      {
        projectId,
        decisions: [
          decision({
            id: 'fresh-transport-only',
            title: 'Operational evidence LIVE PASS',
            content: 'Transport probe completed.',
            recordedAt: '2026-12-10T11:00:00.000Z',
            classification: 'transport_only',
          }),
        ],
      },
      { projectId, now },
    );
    expect(transportOnly.sourceFreshness).toMatchObject({
      status: 'unknown',
      newestRecordedAt: null,
    });

    const unverified = buildProjectContextPack(
      {
        projectId,
        decisions: [
          decision({
            id: 'unverified-operational',
            title: 'Operational evidence LIVE PASS',
            content: 'Looks operational but classification is unverified.',
            recordedAt: '2026-12-10T11:00:00.000Z',
            classification: 'operational',
            verified: false,
          }),
        ],
      },
      { projectId, now },
    );
    expect(unverified.sourceFreshness.status).toBe('unknown');

    const legacy = buildProjectContextPack(
      {
        projectId,
        decisions: [
          decision({
            id: 'legacy-unclassified',
            title: 'Operational evidence LIVE PASS',
            content: 'Legacy row without server-owned classification.',
            recordedAt: '2026-12-10T11:00:00.000Z',
            classification: 'legacy',
          }),
        ],
      },
      { projectId, now },
    );
    expect(legacy.sourceFreshness.status).toBe('unknown');
  });

  it('treats a verified producer receipt as operational freshness and ignores caller metadata', () => {
    const now = new Date('2026-12-10T12:00:00.000Z');
    const producerSubject = '33333333-3333-4333-8333-333333333303';
    const verifiedState = buildProjectContextPack(
      {
        projectId,
        decisions: [],
        tasks: [],
        facts: [],
        state: {
          id: 'state-receipt',
          project_id: projectId,
          created_by_subject: producerSubject,
          created_at: '2026-12-10T11:00:00.000Z',
          state: {
            sourceClassification: {
              classification: 'transport_only',
              verified: true,
            },
          },
        },
      },
      { projectId, now },
    );
    expect(verifiedState.sourceFreshness).toMatchObject({
      status: 'fresh',
      citations: ['project-state:state-receipt'],
    });

    const verifiedHandoff = buildProjectContextPack(
      {
        projectId,
        decisions: [],
        tasks: [],
        facts: [],
        latestHandoff: {
          id: 'handoff-receipt',
          project_id: projectId,
          from_subject_id: producerSubject,
          created_at: '2026-12-10T11:00:00.000Z',
          payload: {
            sourceClassification: {
              classification: 'operational',
              verified: true,
            },
          },
        },
      },
      { projectId, now },
    );
    expect(verifiedHandoff.sourceFreshness).toMatchObject({
      status: 'fresh',
      citations: ['handoff:handoff-receipt'],
    });

    const callerClaim = buildProjectContextPack(
      {
        projectId,
        decisions: [],
        tasks: [],
        facts: [],
        state: {
          id: 'state-unverified',
          project_id: projectId,
          created_at: '2026-12-10T11:00:00.000Z',
          createdBySubject: '',
          verified: true,
          sourceClassification: {
            classification: 'operational',
            verified: true,
          },
          state: {
            sourceClassification: {
              classification: 'operational',
              verified: true,
            },
          },
        },
        latestHandoff: {
          id: 'handoff-unverified',
          project_id: projectId,
          created_at: '2026-12-10T11:30:00.000Z',
          verified: true,
          payload: {
            sourceClassification: {
              classification: 'operational',
              verified: true,
            },
            fromSubjectId: producerSubject,
          },
        },
      },
      { projectId, now },
    );
    expect(callerClaim.sourceFreshness.status).toBe('unknown');
    expect(callerClaim.sourceFreshness.citations).toEqual([]);
  });

  it('matches milestone markers only at M-digit token boundaries', () => {
    const pack = buildProjectContextPack(
      {
        projectId,
        decisions: [
          decision({
            id: 'unapplied-newest',
            title: 'Unapplied migrations policy',
            content: 'Next canonical slice: ALSO_WRONG',
            recordedAt: '2026-10-13T16:00:00.000Z',
          }),
          decision({
            id: 'ordinary-newer',
            title: 'Team2 architecture decision',
            content: 'Next canonical slice: WRONG_NEXT',
            recordedAt: '2026-10-13T15:59:00.000Z',
          }),
          decision({
            id: 'real-milestone',
            title: 'M18.1 live receipt',
            content: 'Next canonical slice: RIGHT_NEXT',
            recordedAt: '2026-10-13T15:58:00.000Z',
          }),
        ],
      },
      { projectId },
    );

    expect(pack.currentMilestone?.id).toBe('real-milestone');
    expect(pack.nextWork[0]?.text).toBe('RIGHT_NEXT');
  });

  it('lets an explicit empty newer state clear stale next work', () => {
    const pack = buildProjectContextPack(
      {
        projectId,
        decisions: [
          decision({
            id: 'older-next',
            title: 'M18.1 live receipt',
            content: 'Next canonical slice: STALE_NEXT',
            recordedAt: '2026-10-13T15:00:00.000Z',
          }),
        ],
        tasks: [
          {
            id: 'older-task',
            title: 'Stale active task',
            content: 'Do not resurrect this task.',
            status: 'active',
            project_id: projectId,
            recorded_at: '2026-10-13T15:30:00.000Z',
          },
        ],
        facts: [],
        state: {
          id: 'clear-next-state',
          project_id: projectId,
          created_at: '2026-10-13T15:59:00.000Z',
          summary: 'Historical summary must not become a current goal',
          state: { in_progress: [], next: [] },
        },
      },
      { projectId },
    );

    expect(pack.currentGoal).toBeNull();
    expect(pack.nextWork).toEqual([]);
    expect(pack.currentMilestone?.id).toBe('older-next');
  });

  it('lets newer project state clear older handoff blockers', () => {
    const pack = buildProjectContextPack(
      {
        projectId,
        decisions: [],
        tasks: [],
        facts: [],
        state: {
          id: 'clear-blockers-state',
          project_id: projectId,
          created_at: '2026-10-13T15:59:00.000Z',
          state: { blocked: [] },
        },
        latestHandoff: {
          id: 'older-handoff',
          project_id: projectId,
          created_at: '2026-10-13T15:00:00.000Z',
          payload: {
            blockers: ['resolved handoff blocker'],
            open_items: ['resolved open item'],
          },
        },
      },
      { projectId },
    );

    expect(pack.activeBlockers).toEqual([]);
    expect(pack.latestHandoff?.blockers[0]?.text).toBe(
      'resolved handoff blocker',
    );
  });

  it('marks fixed section caps and text clipping in the budget receipt', () => {
    const completed = [
      'completed evidence '.repeat(30),
      'second receipt',
      'third receipt',
      'fourth receipt',
      'fifth receipt',
    ];
    const pack = buildProjectContextPack(
      {
        projectId,
        decisions: [],
        tasks: [],
        facts: [],
        latestHandoff: {
          id: 'bounded-handoff',
          project_id: projectId,
          created_at: '2026-10-13T15:59:00.000Z',
          payload: { completed },
        },
      },
      { projectId, maxTokens: 8000 },
    );

    expect(pack.latestHandoff?.completed).toHaveLength(4);
    expect(pack.budget.originalCounts.handoffItems).toBe(5);
    expect(pack.budget.includedCounts.handoffItems).toBe(4);
    expect(pack.budget.truncated).toBe(true);
  });

  it('preserves a canonical decision and latest merge at minimum budget', () => {
    const decisions = Array.from({ length: 3 }, (_, index) =>
      decision({
        id: `merge-decision-${index}`,
        title: `M18 decision ${index}`,
        content:
          `PR: https://github.com/example/repo/pull/${index + 1}\n` +
          `Merge SHA: ${String(index + 1).repeat(40)}\n` +
          'Architecture evidence '.repeat(40),
        recordedAt: `2026-10-13T15:0${index}:00.000Z`,
      }),
    );
    const pack = buildProjectContextPack(
      { projectId, decisions },
      { projectId, maxTokens: 768 },
    );

    expect(pack.budget.truncated).toBe(true);
    expect(pack.budget.estimatedTokens).toBeLessThanOrEqual(768);
    expect(pack.canonicalDecisions.length).toBeGreaterThanOrEqual(1);
    expect(pack.recentMerges).toHaveLength(1);
  });

  it('compresses required goal, milestone and citation fields at minimum budget', () => {
    const pack = buildProjectContextPack(
      {
        projectId,
        decisions: [
          decision({
            id: 'long-milestone',
            title: `M18.2 ${'milestone title '.repeat(30)}`,
            content: 'canonical evidence '.repeat(80),
            recordedAt: '2026-10-13T15:58:00.000Z',
          }),
        ],
        tasks: [
          {
            id: 'long-task',
            title: 'active task '.repeat(30),
            content: 'finish the bounded acceptance '.repeat(30),
            status: 'active',
            project_id: projectId,
            recorded_at: '2026-10-13T15:59:00.000Z',
          },
        ],
        facts: [],
      },
      {
        projectId,
        maxTokens: 768,
        now: new Date('2026-10-13T16:00:00.000Z'),
      },
    );

    expect(pack.budget.truncated).toBe(true);
    expect(pack.budget.estimatedTokens).toBeLessThanOrEqual(768);
    expect(pack.canonicalDecisions).toHaveLength(1);
    expect(pack.currentGoal?.citations).toEqual(['memory:long-task']);
  });

  it('preserves the last blocker before redundant next work at minimum budget', () => {
    const pack = buildProjectContextPack(
      {
        projectId,
        decisions: [],
        tasks: [],
        facts: [],
        state: {
          id: 'tight-state',
          project_id: projectId,
          summary: 'bounded state',
          created_at: '2026-10-13T15:59:00.000Z',
          state: {
            in_progress: ['finish active work '.repeat(35)],
            blocked: ['preserve this blocker '.repeat(25)],
          },
        },
      },
      {
        projectId,
        maxTokens: 768,
        now: new Date('2026-10-13T16:00:00.000Z'),
      },
    );

    expect(pack.budget.estimatedTokens).toBeLessThanOrEqual(768);
    expect(pack.activeBlockers).toHaveLength(1);
    expect(pack.activeBlockers[0]?.text).toContain('preserve this blocker');
    expect(pack.nextWork).toEqual([]);
  });

  it('preserves one unresolved conflict before redundant context', () => {
    const pack = buildProjectContextPack(
      {
        projectId,
        decisions: [],
        tasks: [],
        facts: [],
        state: {
          id: 'tight-conflict-state',
          project_id: projectId,
          created_at: '2026-10-13T15:59:00.000Z',
          state: {
            in_progress: ['finish contested work '.repeat(25)],
            blocked: ['preserve this blocker '.repeat(15)],
            risks: ['preserve this unresolved conflict '.repeat(15)],
          },
        },
      },
      {
        projectId,
        maxTokens: 768,
        now: new Date('2026-10-13T16:00:00.000Z'),
      },
    );

    expect(pack.budget.estimatedTokens).toBeLessThanOrEqual(768);
    expect(pack.activeBlockers).toHaveLength(1);
    expect(pack.unresolvedConflicts).toHaveLength(1);
    expect(pack.unresolvedConflicts[0]?.text).toContain(
      'preserve this unresolved conflict',
    );
    expect(pack.nextWork).toEqual([]);
  });

  it('does not classify a linked pull request as merged without merge evidence', () => {
    const pack = buildProjectContextPack(
      {
        projectId,
        decisions: [
          decision({
            id: 'open-pr',
            title: 'Review PR #101',
            content: 'PR: https://github.com/example/repo/pull/101',
            recordedAt: '2026-10-13T15:59:00.000Z',
          }),
          decision({
            id: 'merged-pr',
            title: 'Completed PR #100',
            content: 'Merged: https://github.com/example/repo/pull/100',
            recordedAt: '2026-10-13T15:58:00.000Z',
          }),
          ...['false', 'no', 'pending'].map((status, index) =>
            decision({
              id: `not-merged-${status}`,
              title: `PR #${102 + index} is not merged`,
              content: `Merged: ${status}\nPR: https://github.com/example/repo/pull/${102 + index}`,
              recordedAt: `2026-10-13T15:5${7 - index}:00.000Z`,
            }),
          ),
          decision({
            id: 'pre-merge-sha',
            title: 'PR #105 is awaiting merge',
            content:
              'Pre-merge SHA 2222222222222222222222222222222222222222\n' +
              'PR: https://github.com/example/repo/pull/105',
            recordedAt: '2026-10-13T15:53:00.000Z',
          }),
          decision({
            id: 'plus-list-merge',
            title: 'Completed PR #106',
            content:
              '+ Merge SHA: 3333333333333333333333333333333333333333\n' +
              'PR: https://github.com/example/repo/pull/106',
            recordedAt: '2026-10-13T15:52:00.000Z',
          }),
          decision({
            id: 'ordered-list-merge',
            title: 'Completed PR #107',
            content:
              '1. Merge SHA: 4444444444444444444444444444444444444444\n' +
              'PR: https://github.com/example/repo/pull/107',
            recordedAt: '2026-10-13T15:51:00.000Z',
          }),
        ],
      },
      { projectId, maxTokens: 8000 },
    );

    expect(pack.recentMerges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          pullRequestUrl: 'https://github.com/example/repo/pull/100',
          mergeSha: null,
        }),
        expect.objectContaining({
          pullRequestUrl: 'https://github.com/example/repo/pull/106',
          mergeSha: '3333333333333333333333333333333333333333',
        }),
        expect.objectContaining({
          pullRequestUrl: 'https://github.com/example/repo/pull/107',
          mergeSha: '4444444444444444444444444444444444444444',
        }),
      ]),
    );
    expect(pack.recentMerges).toHaveLength(3);
  });

  it('enforces a bounded response and fails closed on cross-project sources', () => {
    const decisions = Array.from({ length: 30 }, (_, index) =>
      decision({
        id: `decision-${index}`,
        title: `M18 decision ${index} ${'title'.repeat(80)}`,
        content: `Long evidence ${'x'.repeat(800)} Next slice: M18.${index}`,
        recordedAt: `2026-10-13T${String(index % 24).padStart(2, '0')}:00:00.000Z`,
      }),
    );
    const pack = buildProjectContextPack(
      { projectId, decisions, tasks: [], facts: [] },
      { projectId, maxTokens: 768, now: new Date('2026-10-13T23:30:00.000Z') },
    );
    expect(pack.budget.maxTokens).toBe(768);
    expect(pack.budget.truncated).toBe(true);
    expect(pack.budget.estimatedTokens).toBeLessThanOrEqual(768);

    expect(() =>
      buildProjectContextPack(
        {
          projectId,
          decisions: [
            decision({
              id: 'leak',
              title: 'Cross project',
              content: 'must fail',
              recordedAt: '2026-10-13T00:00:00.000Z',
              project: '44444444-4444-4444-8444-444444444401',
            }),
          ],
        },
        { projectId },
      ),
    ).toThrow('project context source project mismatch');

    expect(() =>
      buildProjectContextPack(
        {
          projectId,
          decisions: [],
          state: {
            id: 'state-leak',
            project_id: '44444444-4444-4444-8444-444444444401',
          },
        },
        { projectId },
      ),
    ).toThrow('project context state project mismatch');

    expect(() =>
      buildProjectContextPack(
        {
          projectId,
          decisions: [],
          latestHandoff: {
            id: 'handoff-leak',
            projectId: '44444444-4444-4444-8444-444444444401',
            payload: {},
          },
        },
        { projectId },
      ),
    ).toThrow('project context handoff project mismatch');
  });

  it('publishes the seven-tool, explicit-project contract', () => {
    expect(OFFICIAL_M18_PROJECT_CONTEXT_PACK.invariants).toMatchObject({
      explicitProjectRequired: true,
      projectEchoMustMatch: true,
      crossProjectRecordFailsClosed: true,
      citationsRequiredForClaims: true,
      tokenBudgetRequired: true,
      noDefaultProjectFallback: true,
      modeAToolCount: 7,
    });
  });
});
