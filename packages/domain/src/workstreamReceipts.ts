export const WORKSPACE_OWNER_SUBJECT_ID = '33333333-3333-4333-8333-333333333301';

export type WorkstreamVerdict = 'pass' | 'fail' | 'unknown' | 'not_run';
export type WorkstreamReceiptStatus = 'experimental' | 'accepted' | 'revoked';

export interface WorkstreamReceipt {
  id: string;
  workspaceId: string;
  projectId: string;
  workstreamId: string;
  taskId: string;
  agentPrincipalId: string;
  branch: string;
  runId: string;
  sourceSnapshotDigest: string;
  artifactDigest: string;
  verdict: WorkstreamVerdict;
  metrics: Record<string, number>;
  sourceMemoryId: string | null;
  authorSubjectId: string;
  reviewerSubjectId: string | null;
  status: WorkstreamReceiptStatus;
  idempotencyKey: string;
  createdAt: string;
  acceptedAt: string | null;
  revokedAt: string | null;
}

export interface ProposeWorkstreamReceiptInput {
  workspaceId: string;
  projectId: string;
  workstreamId: string;
  taskId: string;
  agentPrincipalId: string;
  branch: string;
  runId: string;
  sourceSnapshotDigest: string;
  artifactDigest: string;
  verdict: WorkstreamVerdict;
  metrics?: Record<string, number>;
  sourceMemoryId?: string | null;
  authorSubjectId: string;
  idempotencyKey: string;
  snapshotText?: string | null;
}

const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const METRIC_KEY_PATTERN = /^[a-z][a-z0-9_]{0,40}$/;
const SECRET_PATTERN =
  /(?:sk-[A-Za-z0-9]{8,}|Bearer\s+[A-Za-z0-9._\-]+|MEMORY_OS_API_SECRET|service_role|BEGIN (?:RSA |OPENSSH )?PRIVATE KEY)/i;
const VERDICTS = new Set<WorkstreamVerdict>(['pass', 'fail', 'unknown', 'not_run']);

export function assertScopedWorkstreamReceipt(input: ProposeWorkstreamReceiptInput): void {
  if (!input.projectId.trim()) throw new Error('project_id required');
  if (!input.workstreamId.trim() || !input.taskId.trim() || !input.runId.trim()) {
    throw new Error('workstream receipt requires workstream, task, and run');
  }
  if (!input.agentPrincipalId.trim() || !input.branch.trim()) {
    throw new Error('workstream receipt requires principal and branch');
  }
  if (
    input.authorSubjectId !== WORKSPACE_OWNER_SUBJECT_ID &&
    input.authorSubjectId !== input.agentPrincipalId
  ) {
    throw new Error('forbidden');
  }
  if (!DIGEST_PATTERN.test(input.sourceSnapshotDigest) || !DIGEST_PATTERN.test(input.artifactDigest)) {
    throw new Error('workstream receipt requires sha256 digests');
  }
  if (!VERDICTS.has(input.verdict)) throw new Error('unsupported workstream verdict');
  if (!input.idempotencyKey.trim()) throw new Error('idempotency key required');
  const snapshot = input.snapshotText?.trim() ?? '';
  if (snapshot) throw new Error('workstream snapshot text is not accepted');
  const scanned = [input.branch, input.runId, input.workstreamId, input.taskId, snapshot].join('\n');
  if (SECRET_PATTERN.test(scanned)) throw new Error('workstream receipt must be sanitized');
  const metrics = input.metrics ?? {};
  const keys = Object.keys(metrics);
  if (keys.length > 16) throw new Error('workstream metrics exceed the bounded set');
  for (const key of keys) {
    if (!METRIC_KEY_PATTERN.test(key)) throw new Error('workstream metric key is not aggregated');
    const value = metrics[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error('workstream metrics must be finite numbers');
    }
  }
}

export class WorkstreamReceiptRegistry {
  private readonly receipts = new Map<string, WorkstreamReceipt>();
  private readonly idempotency = new Map<string, string>();

  propose(input: ProposeWorkstreamReceiptInput): WorkstreamReceipt {
    assertScopedWorkstreamReceipt(input);
    const idempotencyKey = `${input.workspaceId}:${input.idempotencyKey}`;
    const existingId = this.idempotency.get(idempotencyKey);
    if (existingId) {
      const existing = this.receipts.get(existingId);
      if (!existing) throw new Error('workstream receipt not found');
      if (
        existing.projectId !== input.projectId ||
        existing.artifactDigest !== input.artifactDigest ||
        existing.sourceSnapshotDigest !== input.sourceSnapshotDigest ||
        existing.taskId !== input.taskId
      ) {
        throw new Error('workstream receipt idempotency conflict');
      }
      if (
        input.authorSubjectId !== WORKSPACE_OWNER_SUBJECT_ID &&
        input.authorSubjectId !== existing.agentPrincipalId
      ) {
        throw new Error('forbidden');
      }
      if (existing.status === 'revoked') throw new Error('workstream receipt revoked');
      return existing;
    }
    const receipt: WorkstreamReceipt = {
      id: globalThis.crypto.randomUUID(),
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      workstreamId: input.workstreamId.trim(),
      taskId: input.taskId.trim(),
      agentPrincipalId: input.agentPrincipalId,
      branch: input.branch.trim(),
      runId: input.runId.trim(),
      sourceSnapshotDigest: input.sourceSnapshotDigest,
      artifactDigest: input.artifactDigest,
      verdict: input.verdict,
      metrics: { ...(input.metrics ?? {}) },
      sourceMemoryId: input.sourceMemoryId?.trim() ? input.sourceMemoryId.trim() : null,
      authorSubjectId: input.authorSubjectId,
      reviewerSubjectId: null,
      status: 'experimental',
      idempotencyKey: input.idempotencyKey,
      createdAt: new Date().toISOString(),
      acceptedAt: null,
      revokedAt: null,
    };
    this.receipts.set(receipt.id, receipt);
    this.idempotency.set(idempotencyKey, receipt.id);
    return receipt;
  }

  get(input: {
    receiptId: string;
    workspaceId: string;
    projectId: string;
    principalSubjectId: string;
  }): WorkstreamReceipt {
    const receipt = this.requireReceipt(input.receiptId, input.workspaceId, input.projectId);
    if (receipt.status === 'revoked') throw new Error('workstream receipt revoked');
    if (
      input.principalSubjectId !== WORKSPACE_OWNER_SUBJECT_ID &&
      input.principalSubjectId !== receipt.agentPrincipalId
    ) {
      throw new Error('forbidden');
    }
    return receipt;
  }

  accept(input: {
    receiptId: string;
    workspaceId: string;
    projectId: string;
    reviewerSubjectId: string;
    expectedArtifactDigest: string;
  }): WorkstreamReceipt {
    const receipt = this.requireReceipt(input.receiptId, input.workspaceId, input.projectId);
    if (input.reviewerSubjectId !== WORKSPACE_OWNER_SUBJECT_ID) throw new Error('forbidden');
    if (receipt.authorSubjectId === input.reviewerSubjectId) {
      throw new Error('self-approval is forbidden');
    }
    if (receipt.status !== 'experimental') throw new Error('only an experimental receipt can be accepted');
    if (receipt.verdict !== 'pass') throw new Error('only a passing receipt can be accepted');
    if (receipt.artifactDigest !== input.expectedArtifactDigest) {
      throw new Error('artifact digest mismatch');
    }
    receipt.status = 'accepted';
    receipt.reviewerSubjectId = input.reviewerSubjectId;
    receipt.acceptedAt = new Date().toISOString();
    return receipt;
  }

  revoke(input: {
    receiptId: string;
    workspaceId: string;
    projectId: string;
    actorSubjectId: string;
  }): WorkstreamReceipt {
    const receipt = this.requireReceipt(input.receiptId, input.workspaceId, input.projectId);
    if (
      input.actorSubjectId !== WORKSPACE_OWNER_SUBJECT_ID &&
      input.actorSubjectId !== receipt.authorSubjectId
    ) {
      throw new Error('forbidden');
    }
    receipt.status = 'revoked';
    receipt.revokedAt = receipt.revokedAt ?? new Date().toISOString();
    return receipt;
  }

  private requireReceipt(
    receiptId: string,
    workspaceId: string,
    projectId: string,
  ): WorkstreamReceipt {
    const receipt = this.receipts.get(receiptId);
    if (!receipt) throw new Error('workstream receipt not found');
    if (receipt.workspaceId !== workspaceId || receipt.projectId !== projectId) {
      throw new Error('workstream receipt project mismatch');
    }
    return receipt;
  }
}
