import { describe, expect, it } from 'vitest';
import type { MemoryConflictRecord, MemoryRecord } from './memory.js';
import {
  buildPortablePackage,
  decryptPortableJson,
  encryptPortableJson,
  restorePortablePackage,
  serializePortablePackage,
} from './portablePackage.js';
import { MemoryStore, type SourceEvent } from './store.js';

const workspaceId = '11111111-1111-4111-8111-111111111111';
const memoryOsProjectId = '44444444-4444-4444-8444-444444444402';
const aistroykaProjectId = '44444444-4444-4444-8444-444444444401';
const actorSubjectId = '33333333-3333-4333-8333-333333333303';

function seedStore(): {
  store: MemoryStore;
  current: MemoryRecord;
  prior: MemoryRecord;
  foreign: MemoryRecord;
  conflict: MemoryConflictRecord;
} {
  const store = new MemoryStore();
  const prior = store.createDecision({
    workspaceId,
    projectId: memoryOsProjectId,
    title: 'Synthetic prior version',
    content: 'Earlier conflicting claim.',
    actorSubjectId,
    idempotencyKey: 'portable-prior',
  });
  const current = store.createDecision({
    workspaceId,
    projectId: memoryOsProjectId,
    title: 'Synthetic current version',
    content: 'Later conflicting claim.',
    actorSubjectId,
    idempotencyKey: 'portable-current',
  });
  const foreign = store.createDecision({
    workspaceId,
    projectId: aistroykaProjectId,
    title: 'Foreign project memory',
    content: 'Must stay isolated.',
    actorSubjectId,
    idempotencyKey: 'portable-foreign',
  });
  const superseded: MemoryRecord = {
    ...prior,
    status: 'superseded',
    supersededBy: current.id,
  };
  store.memories.set(superseded.id, superseded);
  const conflict: MemoryConflictRecord = {
    id: '55555555-5555-4555-8555-555555555501',
    workspaceId,
    projectId: memoryOsProjectId,
    conflictKey: 'synthetic-conflict',
    status: 'candidate',
    title: 'Synthetic conflicting versions',
    reason: 'Two synthetic claims disagree.',
    memoryIds: [superseded.id, current.id],
    evidence: [
      { memoryId: superseded.id, title: superseded.title },
      { memoryId: current.id, title: current.title },
    ],
    detectorVersion: 'synthetic-v1',
    detectionCount: 1,
    firstDetectedAt: '2026-12-28T12:00:00.000Z',
    lastDetectedAt: '2026-12-28T12:00:00.000Z',
    createdBySubject: actorSubjectId,
  };
  store.memoryConflicts.set(conflict.id, conflict);
  return { store, current, prior: superseded, foreign, conflict };
}

describe('portable Markdown+JSON export restore', () => {
  it('retains source ids, project isolation, provenance and conflicting versions', () => {
    const { store, current, prior, foreign, conflict } = seedStore();
    const pkg = buildPortablePackage({
      workspaceId,
      projectId: memoryOsProjectId,
      exportedAt: '2026-12-28T13:00:00.000Z',
      memories: [...store.memories.values()],
      sourceEvents: [...store.events.values()],
      conflicts: [...store.memoryConflicts.values()],
    });
    const files = serializePortablePackage(pkg);
    const restored = restorePortablePackage({
      projectId: memoryOsProjectId,
      markdown: files.markdown,
      json: files.json,
    });

    expect(pkg.memories.map((memory) => memory.id).sort()).toEqual(
      [current.id, prior.id].sort(),
    );
    expect(pkg.memories.some((memory) => memory.id === foreign.id)).toBe(false);
    expect(restored.memories.map((memory) => memory.id).sort()).toEqual(
      [current.id, prior.id].sort(),
    );
    expect(restored.memories.find((memory) => memory.id === prior.id)).toMatchObject({
      sourceEventId: prior.sourceEventId,
      projectId: memoryOsProjectId,
      status: 'superseded',
      supersededBy: current.id,
      metadata: {
        provenance: {
          origin: 'manual.decision',
          sourceEventId: prior.sourceEventId,
        },
      },
    });
    expect(restored.sourceEvents.map((event: SourceEvent) => event.id).sort()).toEqual(
      [current.sourceEventId, prior.sourceEventId].sort(),
    );
    expect(restored.conflicts).toEqual([conflict]);
    expect(files.markdown).toContain(`## memory ${current.id}`);
    expect(files.markdown).toContain(`sourceEventId: ${current.sourceEventId}`);
    expect(files.markdown).not.toContain(foreign.id);
  });

  it('restores the same synthetic package after local encryption', () => {
    const { store } = seedStore();
    const pkg = buildPortablePackage({
      workspaceId,
      projectId: memoryOsProjectId,
      exportedAt: '2026-12-28T13:00:00.000Z',
      memories: [...store.memories.values()],
      sourceEvents: [...store.events.values()],
      conflicts: [...store.memoryConflicts.values()],
    });
    const files = serializePortablePackage(pkg);
    const encrypted = encryptPortableJson(files.json, 'synthetic-local-passphrase');
    const restored = restorePortablePackage({
      projectId: memoryOsProjectId,
      markdown: files.markdown,
      json: decryptPortableJson(encrypted, 'synthetic-local-passphrase'),
    });

    expect(encrypted.ciphertext).not.toContain(pkg.memories[0]?.title ?? 'missing');
    expect(restored.memories.map((memory) => memory.id).sort()).toEqual(
      pkg.memories.map((memory) => memory.id).sort(),
    );
    expect(() => decryptPortableJson(encrypted, 'wrong-passphrase')).toThrow();
  });

  it('fails closed on project mismatch, markdown drift, and missing source events', () => {
    const { store, current, prior } = seedStore();
    const pkg = buildPortablePackage({
      workspaceId,
      projectId: memoryOsProjectId,
      exportedAt: '2026-12-28T13:00:00.000Z',
      memories: [...store.memories.values()],
      sourceEvents: [...store.events.values()],
      conflicts: [...store.memoryConflicts.values()],
    });
    const files = serializePortablePackage(pkg);

    expect(() =>
      restorePortablePackage({
        projectId: aistroykaProjectId,
        markdown: files.markdown,
        json: files.json,
      }),
    ).toThrow('portable package project mismatch');

    expect(() =>
      restorePortablePackage({
        projectId: memoryOsProjectId,
        markdown: files.markdown.replace(`## memory ${current.id}`, `## memory ${prior.id}`),
        json: files.json,
      }),
    ).toThrow('portable package markdown memory ids do not match json');

    const missingSource = {
      ...pkg,
      sourceEvents: pkg.sourceEvents.filter((event) => event.id !== current.sourceEventId),
    };
    expect(() =>
      restorePortablePackage({
        projectId: memoryOsProjectId,
        markdown: files.markdown,
        json: JSON.stringify(missingSource),
      }),
    ).toThrow('portable package missing source event');
  });

  it('restores CRLF markdown and keeps a referenced workspace-scoped source event', () => {
    const { store, current } = seedStore();
    const sourceEventId = current.sourceEventId;
    if (!sourceEventId) throw new Error('expected source event');
    const event = store.events.get(sourceEventId);
    if (!event) throw new Error('expected stored source event');
    store.events.set(sourceEventId, { ...event, projectId: null });
    const pkg = buildPortablePackage({
      workspaceId,
      projectId: memoryOsProjectId,
      exportedAt: '2026-12-28T13:00:00.000Z',
      memories: [...store.memories.values()],
      sourceEvents: [...store.events.values()],
      conflicts: [...store.memoryConflicts.values()],
    });
    const files = serializePortablePackage(pkg);
    const restored = restorePortablePackage({
      projectId: memoryOsProjectId,
      markdown: files.markdown.replace(/\n/g, '\r\n'),
      json: files.json,
    });

    expect(pkg.sourceEvents.some((item) => item.id === sourceEventId && item.projectId === null)).toBe(true);
    expect(restored.memories.map((memory) => memory.id)).toContain(current.id);
  });

  it('rejects conflict membership drift, dangling conflict ids, provenance drift and multiline titles', () => {
    const { store, current, prior, conflict } = seedStore();
    store.memories.set(current.id, {
      ...current,
      title: 'Synthetic current version\n## memory injected',
    });
    const pkg = buildPortablePackage({
      workspaceId,
      projectId: memoryOsProjectId,
      exportedAt: '2026-12-28T13:00:00.000Z',
      memories: [...store.memories.values()],
      sourceEvents: [...store.events.values()],
      conflicts: [...store.memoryConflicts.values()],
    });
    const files = serializePortablePackage(pkg);
    expect(
      restorePortablePackage({
        projectId: memoryOsProjectId,
        markdown: files.markdown,
        json: files.json,
      }).memories.map((memory) => memory.id),
    ).toContain(current.id);

    expect(() =>
      restorePortablePackage({
        projectId: memoryOsProjectId,
        markdown: files.markdown.replace(
          `- memoryIds: ${conflict.memoryIds.join(',')}`,
          `- memoryIds: ${current.id},${current.id}`,
        ),
        json: files.json,
      }),
    ).toThrow('portable package conflict memory ids mismatch');

    const dangling = {
      ...pkg,
      conflicts: [
        {
          ...conflict,
          memoryIds: [prior.id, '66666666-6666-4666-8666-666666666601'] as [string, string],
        },
      ],
    };
    expect(() =>
      restorePortablePackage({
        projectId: memoryOsProjectId,
        markdown: serializePortablePackage(dangling).markdown,
        json: JSON.stringify(dangling),
      }),
    ).toThrow('portable package conflict memory missing');

    const driftedProvenance = {
      ...pkg,
      memories: pkg.memories.map((memory) =>
        memory.id === current.id
          ? {
              ...memory,
              metadata: {
                ...memory.metadata,
                provenance: {
                  origin: 'manual.decision',
                  sourceEventId: '77777777-7777-4777-8777-777777777701',
                },
              },
            }
          : memory,
      ),
    };
    expect(() =>
      restorePortablePackage({
        projectId: memoryOsProjectId,
        markdown: files.markdown,
        json: JSON.stringify(driftedProvenance),
      }),
    ).toThrow('portable package provenance source mismatch');
  });
});
