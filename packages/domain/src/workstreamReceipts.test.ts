import { describe, expect, it } from 'vitest';
import { createSeededStore } from './store.js';
import {
  WorkstreamReceiptRegistry,
  type ProposeWorkstreamReceiptInput,
} from './workstreamReceipts.js';

const workspaceId = '11111111-1111-4111-8111-111111111111';
const projectId = '44444444-4444-4444-8444-444444444402';
const otherProjectId = '44444444-4444-4444-8444-444444444401';
const owner = '33333333-3333-4333-8333-333333333301';
const cursor = '33333333-3333-4333-8333-333333333303';
const roma = '33333333-3333-4333-8333-333333333304';
const digest = 'a'.repeat(64);
const artifact = 'b'.repeat(64);

function input(
  overrides: Partial<ProposeWorkstreamReceiptInput> = {},
): ProposeWorkstreamReceiptInput {
  return {
    workspaceId,
    projectId,
    workstreamId: 'grow-pilot',
    taskId: 'task-a',
    agentPrincipalId: cursor,
    branch: 'cursor/example-349c',
    runId: 'run-1',
    sourceSnapshotDigest: digest,
    artifactDigest: artifact,
    verdict: 'pass',
    metrics: { latency_ms: 12, cost_unknown: 0 },
    sourceMemoryId: null,
    authorSubjectId: cursor,
    idempotencyKey: 'receipt-1',
    ...overrides,
  };
}

describe('isolated workstream receipts', () => {
  it('replays one receipt and keeps experimental state out of canonical memory', () => {
    const store = createSeededStore();
    const before = [...store.memories.values()][0];
    const registry = store.workstreams;
    const first = registry.propose(input());
    const replay = registry.propose(input());
    expect(replay.id).toBe(first.id);
    expect(first.status).toBe('experimental');
    const accepted = registry.accept({
      receiptId: first.id,
      workspaceId,
      projectId,
      reviewerSubjectId: owner,
      expectedArtifactDigest: artifact,
    });
    expect(accepted.status).toBe('accepted');
    expect(accepted.sourceMemoryId).toBeNull();
    if (before) expect(store.memories.get(before.id)?.status).toBe(before.status);
  });

  it('does not return a stored receipt to a sibling or after revoke on idempotent propose', () => {
    const registry = new WorkstreamReceiptRegistry();
    const receipt = registry.propose(input());
    expect(() =>
      registry.propose(
        input({
          agentPrincipalId: roma,
          authorSubjectId: roma,
        }),
      ),
    ).toThrow(/forbidden/);
    expect(registry.propose(input()).id).toBe(receipt.id);
    registry.revoke({
      receiptId: receipt.id,
      workspaceId,
      projectId,
      actorSubjectId: owner,
    });
    expect(() => registry.propose(input())).toThrow(/revoked/);
    expect(() =>
      registry.propose(
        input({
          agentPrincipalId: roma,
          authorSubjectId: roma,
        }),
      ),
    ).toThrow(/forbidden/);
  });

  it('hides a receipt from a sibling principal and stops reads after revoke', () => {
    const registry = new WorkstreamReceiptRegistry();
    const receipt = registry.propose(input());
    expect(() =>
      registry.get({
        receiptId: receipt.id,
        workspaceId,
        projectId,
        principalSubjectId: roma,
      }),
    ).toThrow(/forbidden/);
    registry.revoke({
      receiptId: receipt.id,
      workspaceId,
      projectId,
      actorSubjectId: owner,
    });
    expect(() =>
      registry.get({
        receiptId: receipt.id,
        workspaceId,
        projectId,
        principalSubjectId: cursor,
      }),
    ).toThrow(/revoked/);
  });

  it('rejects raw snapshots, secret-like text, self-approval, and the wrong project', () => {
    const registry = new WorkstreamReceiptRegistry();
    expect(() => registry.propose(input({ snapshotText: 'customer prompt' }))).toThrow(
      /snapshot text/,
    );
    expect(() => registry.propose(input({ branch: 'Bearer abcdefghijk' }))).toThrow(/sanitized/);
    expect(() =>
      registry.propose(input({ agentPrincipalId: roma, idempotencyKey: 'sibling-principal' })),
    ).toThrow(/forbidden/);
    const receipt = registry.propose(input({ authorSubjectId: owner, idempotencyKey: 'owner-run' }));
    expect(() =>
      registry.accept({
        receiptId: receipt.id,
        workspaceId,
        projectId,
        reviewerSubjectId: owner,
        expectedArtifactDigest: artifact,
      }),
    ).toThrow(/self-approval/);
    expect(() =>
      registry.get({
        receiptId: receipt.id,
        workspaceId,
        projectId: otherProjectId,
        principalSubjectId: owner,
      }),
    ).toThrow(/project mismatch/);
  });
});
