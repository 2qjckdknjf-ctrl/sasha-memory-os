import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSeededStore } from '@memory-os/domain';
import { createApp } from './app.js';

const workspaceId = '11111111-1111-4111-8111-111111111111';
const projectId = '44444444-4444-4444-8444-444444444402';
const owner = '33333333-3333-4333-8333-333333333301';
const cursor = '33333333-3333-4333-8333-333333333303';
const roma = '33333333-3333-4333-8333-333333333304';

afterEach(() => vi.unstubAllEnvs());

describe('isolated workstream receipt API', () => {
  it('rejects receipt reads without the API secret outside local mode', async () => {
    vi.stubEnv('MEMORY_OS_ENV', 'production');
    vi.stubEnv('MEMORY_OS_REQUIRE_API_AUTH', '');
    vi.stubEnv('MEMORY_OS_API_SECRET', 'workstream-secret');
    const app = createApp({});
    const response = await app.request('/v1/workstreams/receipts/missing/get', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-subject-id': owner },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: projectId,
        actor_subject_id: owner,
      }),
    });
    expect(response.status).toBe(401);
  });

  it('accepts an independent passing receipt and hides it from a sibling after revoke', async () => {
    const app = createApp({});
    const proposed = await app.request('/v1/workstreams/receipts', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-subject-id': cursor },
      body: JSON.stringify({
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
        idempotency_key: 'api-receipt-1',
      }),
    });
    expect(proposed.status).toBe(200);
    const body = (await proposed.json()) as { receipt: { id: string; status: string } };
    expect(body.receipt.status).toBe('experimental');

    const replayBySibling = await app.request('/v1/workstreams/receipts', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-subject-id': roma },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: projectId,
        actor_subject_id: roma,
        workstream_id: 'grow-pilot',
        task_id: 'task-a',
        agent_principal_id: roma,
        branch: 'cursor/example-349c',
        run_id: 'run-sibling',
        source_snapshot_digest: 'a'.repeat(64),
        artifact_digest: 'b'.repeat(64),
        verdict: 'pass',
        metrics: { latency_ms: 15 },
        idempotency_key: 'api-receipt-1',
      }),
    });
    expect(replayBySibling.status).toBe(403);
    expect(await replayBySibling.json()).toEqual({ error: 'forbidden' });

    const sibling = await app.request(`/v1/workstreams/receipts/${body.receipt.id}/get`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-subject-id': roma },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: projectId,
        actor_subject_id: roma,
      }),
    });
    expect(sibling.status).toBe(403);

    const accepted = await app.request(`/v1/workstreams/receipts/${body.receipt.id}/accept`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-subject-id': owner },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: projectId,
        actor_subject_id: owner,
        expected_artifact_digest: 'b'.repeat(64),
      }),
    });
    expect(accepted.status).toBe(200);

    const revoked = await app.request(`/v1/workstreams/receipts/${body.receipt.id}/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-subject-id': owner },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: projectId,
        actor_subject_id: owner,
      }),
    });
    expect(revoked.status).toBe(200);

    const hidden = await app.request(`/v1/workstreams/receipts/${body.receipt.id}/get`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-subject-id': cursor },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: projectId,
        actor_subject_id: cursor,
      }),
    });
    expect(hidden.status).toBe(400);

    const replayAfterRevoke = await app.request('/v1/workstreams/receipts', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-subject-id': cursor },
      body: JSON.stringify({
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
        idempotency_key: 'api-receipt-1',
      }),
    });
    expect(replayAfterRevoke.status).toBe(400);
    const revokedBody = (await replayAfterRevoke.json()) as { error?: string; receipt?: unknown };
    expect(revokedBody.error).toMatch(/revoked/);
    expect(revokedBody.receipt).toBeUndefined();
  });

  it('refuses a workstream proposal when the caller lacks current project write ACL', async () => {
    const app = createApp({});
    const missingProject = await app.request('/v1/workstreams/receipts', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-subject-id': cursor },
      body: JSON.stringify({
        workspace_id: workspaceId,
        actor_subject_id: cursor,
        workstream_id: 'grow-pilot',
        task_id: 'task-acl',
        agent_principal_id: cursor,
        branch: 'cursor/example-349c',
        run_id: 'run-missing-project',
        source_snapshot_digest: 'a'.repeat(64),
        artifact_digest: 'b'.repeat(64),
        verdict: 'pass',
        idempotency_key: 'api-receipt-missing-project',
      }),
    });
    expect(missingProject.status).toBe(400);
    await expect(missingProject.json()).resolves.toEqual({ error: 'project_id required' });

    const stale = await app.request('/v1/workstreams/receipts', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-subject-id': roma },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: projectId,
        actor_subject_id: roma,
        workstream_id: 'grow-pilot',
        task_id: 'task-acl',
        agent_principal_id: roma,
        branch: 'cursor/example-349c',
        run_id: 'run-stale-acl',
        source_snapshot_digest: 'a'.repeat(64),
        artifact_digest: 'b'.repeat(64),
        verdict: 'pass',
        idempotency_key: 'api-receipt-stale-acl',
      }),
    });
    expect(stale.status).toBe(403);
    await expect(stale.json()).resolves.toEqual({ error: 'forbidden' });
  });

  it('refuses receipt get, accept, and revoke when the caller lacks current project ACL', async () => {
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
      idempotencyKey: 'api-receipt-read-acl',
    });
    const app = createApp({ store });

    const missingProject = await app.request(`/v1/workstreams/receipts/${receipt.id}/get`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-subject-id': cursor },
      body: JSON.stringify({
        workspace_id: workspaceId,
        actor_subject_id: cursor,
      }),
    });
    expect(missingProject.status).toBe(400);
    await expect(missingProject.json()).resolves.toEqual({ error: 'project_id required' });

    const staleGet = await app.request(`/v1/workstreams/receipts/${receipt.id}/get`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-subject-id': roma },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: projectId,
        actor_subject_id: roma,
      }),
    });
    expect(staleGet.status).toBe(403);
    await expect(staleGet.json()).resolves.toEqual({ error: 'forbidden' });

    const staleAccept = await app.request(`/v1/workstreams/receipts/${receipt.id}/accept`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-subject-id': roma },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: projectId,
        actor_subject_id: roma,
        expected_artifact_digest: 'b'.repeat(64),
      }),
    });
    expect(staleAccept.status).toBe(403);

    const staleRevoke = await app.request(`/v1/workstreams/receipts/${receipt.id}/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-subject-id': roma },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: projectId,
        actor_subject_id: roma,
      }),
    });
    expect(staleRevoke.status).toBe(403);

    const ownerGet = await app.request(`/v1/workstreams/receipts/${receipt.id}/get`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-subject-id': owner },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: projectId,
        actor_subject_id: owner,
      }),
    });
    expect(ownerGet.status).toBe(200);
  });
});
