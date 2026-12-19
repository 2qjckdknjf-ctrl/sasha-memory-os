import { describe, expect, it } from 'vitest';
import { createSeededStore } from '@memory-os/domain';
import { createMcpHandlers } from './tools.js';
import { CHATGPT_PILOT_TOOLS } from './profile.js';

const workspaceId = '11111111-1111-4111-8111-111111111111';
const projectId = '44444444-4444-4444-8444-444444444402';
const owner = '33333333-3333-4333-8333-333333333301';
const cursor = '33333333-3333-4333-8333-333333333303';
const roma = '33333333-3333-4333-8333-333333333304';
const chatgpt = '33333333-3333-4333-8333-333333333302';

const receiptArgs = {
  workspace_id: workspaceId,
  project_id: projectId,
  actor_subject_id: cursor,
  workstream_id: 'grow-pilot',
  task_id: 'task-a',
  agent_principal_id: cursor,
  branch: 'cursor/example-349c',
  run_id: 'run-1',
  source_snapshot_digest: 'a'.repeat(64),
  artifact_digest: 'b'.repeat(64),
  verdict: 'pass',
  metrics: { latency_ms: 15 },
  idempotency_key: 'mcp-receipt-1',
};

describe('workstream MCP tools', () => {
  it('keeps workstream tools off the ChatGPT seven-tool profile', async () => {
    const chatgptMcp = createMcpHandlers({ profile: 'chatgpt', store: createSeededStore() });
    expect(chatgptMcp.tools.map((tool) => tool.name).sort()).toEqual(
      [...CHATGPT_PILOT_TOOLS].sort(),
    );
    expect(chatgptMcp.tools.some((tool) => tool.name.startsWith('workstream.'))).toBe(false);
    await expect(chatgptMcp.call('workstream.get', {
      workspace_id: workspaceId,
      project_id: projectId,
      actor_subject_id: chatgpt,
      receipt_id: 'missing',
    })).rejects.toThrow(/not available/);
  });

  it('accepts an independent passing receipt and hides it after revoke', async () => {
    const store = createSeededStore();
    const mcp = createMcpHandlers({ profile: 'full', store });
    const proposed = (await mcp.call('workstream.propose', receiptArgs)) as {
      id: string;
      status: string;
    };
    expect(proposed.status).toBe('experimental');

    await expect(
      mcp.call('workstream.propose', {
        ...receiptArgs,
        actor_subject_id: roma,
        agent_principal_id: roma,
        run_id: 'run-sibling',
      }),
    ).rejects.toThrow(/forbidden/);

    await expect(
      mcp.call('workstream.get', {
        workspace_id: workspaceId,
        project_id: projectId,
        actor_subject_id: roma,
        receipt_id: proposed.id,
      }),
    ).rejects.toThrow(/forbidden/);

    const accepted = (await mcp.call('workstream.accept', {
      workspace_id: workspaceId,
      project_id: projectId,
      actor_subject_id: owner,
      receipt_id: proposed.id,
      expected_artifact_digest: 'b'.repeat(64),
    })) as { status: string };
    expect(accepted.status).toBe('accepted');

    const visible = (await mcp.call('workstream.get', {
      workspace_id: workspaceId,
      project_id: projectId,
      actor_subject_id: cursor,
      receipt_id: proposed.id,
    })) as { id: string; status: string };
    expect(visible.id).toBe(proposed.id);
    expect(visible.status).toBe('accepted');

    await mcp.call('workstream.revoke', {
      workspace_id: workspaceId,
      project_id: projectId,
      actor_subject_id: owner,
      receipt_id: proposed.id,
    });
    await expect(
      mcp.call('workstream.get', {
        workspace_id: workspaceId,
        project_id: projectId,
        actor_subject_id: cursor,
        receipt_id: proposed.id,
      }),
    ).rejects.toThrow(/revoked/);
  });

  it('rejects snapshot text and a non-owner accept', async () => {
    const mcp = createMcpHandlers({ profile: 'full', store: createSeededStore() });
    await expect(
      mcp.call('workstream.propose', {
        ...receiptArgs,
        idempotency_key: 'mcp-receipt-snapshot',
        snapshot_text: 'raw customer snapshot',
      }),
    ).rejects.toThrow(/snapshot text/);

    const proposed = (await mcp.call('workstream.propose', {
      ...receiptArgs,
      idempotency_key: 'mcp-receipt-owner-gate',
    })) as { id: string };
    await expect(
      mcp.call('workstream.accept', {
        workspace_id: workspaceId,
        project_id: projectId,
        actor_subject_id: cursor,
        receipt_id: proposed.id,
        expected_artifact_digest: 'b'.repeat(64),
      }),
    ).rejects.toThrow(/forbidden/);
  });

  it('refuses propose when the caller lacks current project write ACL', async () => {
    const mcp = createMcpHandlers({ profile: 'full', store: createSeededStore() });
    await expect(
      mcp.call('workstream.propose', {
        ...receiptArgs,
        actor_subject_id: roma,
        agent_principal_id: roma,
        run_id: 'run-stale-acl',
        idempotency_key: 'mcp-receipt-stale-acl',
      }),
    ).rejects.toThrow(/forbidden/);
  });

  it('refuses get, accept, and revoke when the caller lacks current project ACL', async () => {
    const store = createSeededStore();
    const receipt = store.workstreams.propose({
      workspaceId,
      projectId,
      workstreamId: 'grow-pilot',
      taskId: 'task-read-acl',
      agentPrincipalId: roma,
      branch: 'cursor/example-349c',
      runId: 'run-read-acl',
      sourceSnapshotDigest: 'a'.repeat(64),
      artifactDigest: 'b'.repeat(64),
      verdict: 'pass',
      metrics: { latency_ms: 15 },
      sourceMemoryId: null,
      authorSubjectId: roma,
      idempotencyKey: 'mcp-receipt-read-acl',
    });
    const mcp = createMcpHandlers({ profile: 'full', store });

    await expect(
      mcp.call('workstream.get', {
        workspace_id: workspaceId,
        project_id: projectId,
        actor_subject_id: roma,
        receipt_id: receipt.id,
      }),
    ).rejects.toThrow(/forbidden/);
    await expect(
      mcp.call('workstream.accept', {
        workspace_id: workspaceId,
        project_id: projectId,
        actor_subject_id: roma,
        receipt_id: receipt.id,
        expected_artifact_digest: 'b'.repeat(64),
      }),
    ).rejects.toThrow(/forbidden/);
    await expect(
      mcp.call('workstream.revoke', {
        workspace_id: workspaceId,
        project_id: projectId,
        actor_subject_id: roma,
        receipt_id: receipt.id,
      }),
    ).rejects.toThrow(/forbidden/);

    const visible = (await mcp.call('workstream.get', {
      workspace_id: workspaceId,
      project_id: projectId,
      actor_subject_id: owner,
      receipt_id: receipt.id,
    })) as { id: string };
    expect(visible.id).toBe(receipt.id);
  });
});
