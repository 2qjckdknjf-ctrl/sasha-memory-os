export type LearningKind = 'skill' | 'master_prompt' | 'lesson';
export type LearningStatus =
  | 'candidate'
  | 'approved'
  | 'promoted'
  | 'revoked'
  | 'rejected';
export type LearningSourceStatus =
  | 'verified'
  | 'candidate'
  | 'disputed'
  | 'retracted';

export const CANONICAL_MASTER_PROMPT_KEY = 'canonical';

export interface LearningRevision {
  id: string;
  workspaceId: string;
  projectId: string;
  kind: LearningKind;
  key: string;
  revision: number;
  content: string;
  contentDigest: string;
  testedSha: string | null;
  sourceSha: string | null;
  artifactDigest: string | null;
  failureEvidence: string | null;
  passAfterEvidence: string | null;
  testsPassed: boolean;
  sourceStatus: LearningSourceStatus;
  authorSubjectId: string;
  reviewerSubjectId: string | null;
  scope: string;
  allowedPrincipalIds: string[];
  expiresAt: string | null;
  status: LearningStatus;
  rollbackParentId: string | null;
  labels: string[];
  idempotencyKey: string;
  createdAt: string;
  revokedAt: string | null;
  grantActive: boolean;
  sanitized: boolean;
}

export interface ProposeLearningInput {
  workspaceId: string;
  projectId: string;
  kind: LearningKind;
  key: string;
  content: string;
  contentDigest?: string;
  testedSha?: string | null;
  sourceSha?: string | null;
  artifactDigest?: string | null;
  failureEvidence?: string | null;
  passAfterEvidence?: string | null;
  testsPassed?: boolean;
  sourceStatus?: LearningSourceStatus;
  authorSubjectId: string;
  scope: string;
  allowedPrincipalIds: string[];
  expiresAt?: string | null;
  rollbackParentId?: string | null;
  labels?: string[];
  idempotencyKey: string;
  sanitized: boolean;
}

const SHA_PATTERN = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const SECRET_PATTERN =
  /(?:sk-[A-Za-z0-9]{8,}|Bearer\s+[A-Za-z0-9._\-]+|MEMORY_OS_API_SECRET|service_role|BEGIN (?:RSA |OPENSSH )?PRIVATE KEY)/i;
/** Command-shaped shell or network instructions. Mentions such as "curl" stay allowed. */
export const LEARNING_EXECUTABLE_PATTERN =
  /(?:^|\n)[ \t]*#!\/|(?:^|\n)[ \t]*(?:ba)?sh[ \t]+-c\b|```(?:ba)?sh\b|\/bin\/(?:ba)?sh\b|\brm[ \t]+-rf\b|\b(?:curl|wget)[ \t]+(?:-[A-Za-z]|https?:\/\/)|\beval[ \t]*\(|\bnc[ \t]+-[A-Za-z]|\/dev\/tcp\//i;

export function learningContentDigest(content: string): string {
  return sha256Hex(content);
}

function sha256Hex(content: string): string {
  const bytes = new TextEncoder().encode(content);
  const bitLen = bytes.length * 8;
  const withPad = new Uint8Array(((bytes.length + 9 + 63) >> 6) << 6);
  withPad.set(bytes);
  withPad[bytes.length] = 0x80;
  const view = new DataView(withPad.buffer);
  view.setUint32(withPad.length - 4, bitLen >>> 0);
  view.setUint32(withPad.length - 8, Math.floor(bitLen / 0x100000000));

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const k = SHA256_K;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < withPad.length; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + k[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, '0'))
    .join('');
}

function rotr(value: number, bits: number): number {
  return ((value >>> bits) | (value << (32 - bits))) >>> 0;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
  0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
  0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
  0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
  0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
  0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
  0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2,
]);

function requiredText(value: string | null | undefined, field: string): string {
  const trimmed = value?.trim() ?? '';
  if (!trimmed) throw new Error(`${field} required`);
  return trimmed;
}

function assertKind(kind: string): asserts kind is LearningKind {
  if (kind !== 'skill' && kind !== 'master_prompt' && kind !== 'lesson') {
    throw new Error('kind must be skill, master_prompt, or lesson');
  }
}

function assertSourceStatus(
  status: string,
): asserts status is LearningSourceStatus {
  if (
    status !== 'verified' &&
    status !== 'candidate' &&
    status !== 'disputed' &&
    status !== 'retracted'
  ) {
    throw new Error('source status must be verified, candidate, disputed, or retracted');
  }
}

export function learningContentHasExecutableInstruction(content: string): boolean {
  return LEARNING_EXECUTABLE_PATTERN.test(content);
}

export function assertSanitizedLearningContent(content: string): void {
  if (SECRET_PATTERN.test(content)) {
    throw new Error('learning content must be sanitized');
  }
  if (learningContentHasExecutableInstruction(content)) {
    throw new Error('learning content must not contain executable instructions');
  }
}

export function assertSanitizedLearningEvidence(evidence: string | null | undefined): void {
  if (evidence && SECRET_PATTERN.test(evidence)) {
    throw new Error('learning evidence must be sanitized');
  }
}

function assertLessonEvidence(input: {
  kind: LearningKind;
  testedSha: string | null;
  artifactDigest: string | null;
  failureEvidence: string | null;
  passAfterEvidence: string | null;
  testsPassed: boolean;
}): void {
  if (input.kind !== 'lesson') return;
  if (!input.testedSha || !SHA_PATTERN.test(input.testedSha)) {
    throw new Error('lesson requires an exact tested sha');
  }
  if (!input.artifactDigest || !DIGEST_PATTERN.test(input.artifactDigest)) {
    throw new Error('lesson requires an artifact digest');
  }
  if (!input.failureEvidence?.trim() || !input.passAfterEvidence?.trim()) {
    throw new Error('lesson requires failure and pass-after evidence');
  }
  assertSanitizedLearningEvidence(input.failureEvidence);
  assertSanitizedLearningEvidence(input.passAfterEvidence);
  if (!input.testsPassed) {
    throw new Error('lesson tests did not pass');
  }
}

function isExpired(expiresAt: string | null, now: Date): boolean {
  if (!expiresAt) return false;
  const expires = Date.parse(expiresAt);
  return Number.isNaN(expires) || expires <= now.getTime();
}

function assertDigestMatches(revision: LearningRevision): void {
  if (revision.contentDigest !== learningContentDigest(revision.content)) {
    throw new Error('content digest mismatch');
  }
}

function assertLessonSourcePin(revision: {
  kind: LearningKind;
  testedSha: string | null;
  sourceSha: string | null;
}): void {
  if (revision.kind !== 'lesson') return;
  if (!revision.testedSha || !SHA_PATTERN.test(revision.testedSha)) {
    throw new Error('lesson requires an exact tested sha');
  }
  if (!revision.sourceSha || !SHA_PATTERN.test(revision.sourceSha)) {
    throw new Error('lesson requires an exact source sha');
  }
  if (revision.sourceSha !== revision.testedSha) {
    throw new Error('source sha mismatch');
  }
}

export function learningRevisionEligibleForExport(revision: LearningRevision): boolean {
  if (revision.sourceStatus !== 'verified') return false;
  if (!revision.sanitized) return false;
  if (learningContentHasExecutableInstruction(revision.content)) return false;
  if (!revision.reviewerSubjectId || revision.reviewerSubjectId === revision.authorSubjectId) {
    return false;
  }
  if (revision.kind !== 'lesson') return true;
  if (!revision.testsPassed) return false;
  if (!revision.testedSha || !revision.sourceSha || revision.sourceSha !== revision.testedSha) {
    return false;
  }
  if (!revision.artifactDigest || !DIGEST_PATTERN.test(revision.artifactDigest)) return false;
  if (!revision.failureEvidence?.trim() || !revision.passAfterEvidence?.trim()) return false;
  return true;
}

function assertLessonArtifactPin(
  revision: LearningRevision,
  expectedArtifactDigest: string | null | undefined,
): void {
  if (revision.kind !== 'lesson') return;
  const expected = expectedArtifactDigest?.trim().toLowerCase() ?? '';
  if (!expected || expected !== revision.artifactDigest) {
    throw new Error('artifact digest mismatch');
  }
}

export class LearningRegistry {
  readonly revisions = new Map<string, LearningRevision>();
  readonly byIdempotency = new Map<string, string>();

  propose(input: ProposeLearningInput): LearningRevision {
    assertKind(input.kind);
    const workspaceId = requiredText(input.workspaceId, 'workspace_id');
    const projectId = requiredText(input.projectId, 'project_id');
    const authorSubjectId = requiredText(input.authorSubjectId, 'author_subject_id');
    const idempotencyKey = requiredText(input.idempotencyKey, 'idempotency_key');
    const scope = requiredText(input.scope, 'scope');
    const content = requiredText(input.content, 'content');
    if (content.length > 4000) throw new Error('learning content exceeds 4000 characters');
    if (input.sanitized !== true) throw new Error('learning content must be sanitized');
    assertSanitizedLearningContent(content);
    assertSanitizedLearningEvidence(input.failureEvidence);
    assertSanitizedLearningEvidence(input.passAfterEvidence);

    const key =
      input.kind === 'master_prompt'
        ? CANONICAL_MASTER_PROMPT_KEY
        : requiredText(input.key, 'key');
    if (input.kind === 'master_prompt' && input.key.trim() && input.key.trim() !== key) {
      throw new Error('master prompt key must be canonical');
    }

    const digest = learningContentDigest(content);
    if (input.contentDigest && input.contentDigest !== digest) {
      throw new Error('content digest mismatch');
    }

    const sourceStatus = input.sourceStatus ?? 'candidate';
    assertSourceStatus(sourceStatus);

    const idemIndex = `${workspaceId}:${idempotencyKey}`;
    const existingId = this.byIdempotency.get(idemIndex);
    if (existingId) {
      const existing = this.revisions.get(existingId);
      if (!existing) throw new Error('idempotency index corrupt');
      const replaySourceSha = input.sourceSha?.trim().toLowerCase() || null;
      if (
        existing.contentDigest !== digest ||
        existing.kind !== input.kind ||
        existing.key !== key ||
        existing.projectId !== projectId ||
        existing.sourceSha !== replaySourceSha
      ) {
        throw new Error('idempotency key reused with different learning content');
      }
      return existing;
    }

    if (input.kind === 'master_prompt') {
      const competing = [...this.revisions.values()].find(
        (row) =>
          row.workspaceId === workspaceId &&
          row.kind === 'master_prompt' &&
          row.projectId !== projectId &&
          row.status !== 'rejected',
      );
      if (competing) {
        throw new Error('canonical master prompt already exists in another project');
      }
    }

    const testedSha = input.testedSha?.trim().toLowerCase() || null;
    const sourceSha = input.sourceSha?.trim().toLowerCase() || null;
    assertLessonSourcePin({ kind: input.kind, testedSha, sourceSha });
    const artifactDigest = input.artifactDigest?.trim().toLowerCase() || null;
    const revisionNumber =
      [...this.revisions.values()].filter(
        (row) =>
          row.workspaceId === workspaceId &&
          row.projectId === projectId &&
          row.kind === input.kind &&
          row.key === key,
      ).length + 1;

    const record: LearningRevision = {
      id: globalThis.crypto.randomUUID(),
      workspaceId,
      projectId,
      kind: input.kind,
      key,
      revision: revisionNumber,
      content,
      contentDigest: digest,
      testedSha,
      sourceSha,
      artifactDigest,
      failureEvidence: input.failureEvidence?.trim() || null,
      passAfterEvidence: input.passAfterEvidence?.trim() || null,
      testsPassed: input.testsPassed === true,
      sourceStatus,
      authorSubjectId,
      reviewerSubjectId: null,
      scope,
      allowedPrincipalIds: [...new Set(input.allowedPrincipalIds.map((id) => id.trim()).filter(Boolean))],
      expiresAt: input.expiresAt?.trim() || null,
      status: 'candidate',
      rollbackParentId: input.rollbackParentId?.trim() || null,
      labels: [...new Set((input.labels ?? []).map((label) => label.trim()).filter(Boolean))],
      idempotencyKey,
      createdAt: new Date().toISOString(),
      revokedAt: null,
      grantActive: false,
      sanitized: true,
    };
    this.revisions.set(record.id, record);
    this.byIdempotency.set(idemIndex, record.id);
    return record;
  }

  review(input: {
    revisionId: string;
    workspaceId: string;
    projectId: string;
    reviewerSubjectId: string;
    decision: 'approve' | 'reject';
    expectedDigest: string;
    expectedArtifactDigest?: string | null;
  }): LearningRevision {
    const revision = this.requireRevision(input.revisionId, input.workspaceId, input.projectId);
    if (revision.status !== 'candidate') {
      throw new Error('only a candidate revision can be reviewed');
    }
    if (revision.authorSubjectId === input.reviewerSubjectId) {
      throw new Error('self-approval is forbidden');
    }
    if (input.expectedDigest !== revision.contentDigest) {
      throw new Error('content digest mismatch');
    }
    assertDigestMatches(revision);
    if (input.decision === 'reject') {
      revision.status = 'rejected';
      revision.reviewerSubjectId = input.reviewerSubjectId;
      revision.grantActive = false;
      return revision;
    }
    if (input.decision !== 'approve') {
      throw new Error('decision must be approve or reject');
    }
    if (revision.sourceStatus !== 'verified') {
      throw new Error('unverified source cannot be approved');
    }
    assertLessonSourcePin(revision);
    assertLessonArtifactPin(revision, input.expectedArtifactDigest);
    revision.status = 'approved';
    revision.reviewerSubjectId = input.reviewerSubjectId;
    return revision;
  }

  promote(input: {
    revisionId: string;
    workspaceId: string;
    projectId: string;
    actorSubjectId: string;
    expectedDigest: string;
    expectedSha?: string | null;
    expectedArtifactDigest?: string | null;
    now?: Date;
  }): LearningRevision {
    const revision = this.requireRevision(input.revisionId, input.workspaceId, input.projectId);
    if (revision.status === 'promoted' && revision.grantActive) {
      return revision;
    }
    if (revision.status !== 'approved') {
      throw new Error('promotion requires independent approval');
    }
    if (!revision.reviewerSubjectId || revision.reviewerSubjectId === revision.authorSubjectId) {
      throw new Error('self-approval is forbidden');
    }
    if (input.expectedDigest !== revision.contentDigest) {
      throw new Error('content digest mismatch');
    }
    assertDigestMatches(revision);
    assertSanitizedLearningContent(revision.content);
    if (revision.sourceStatus !== 'verified') {
      throw new Error('unverified source cannot be promoted');
    }
    if (isExpired(revision.expiresAt, input.now ?? new Date())) {
      throw new Error('learning grant is stale');
    }
    assertLessonEvidence(revision);
    assertLessonSourcePin(revision);
    if (revision.kind === 'lesson') {
      const expectedSha = input.expectedSha?.trim().toLowerCase() ?? '';
      if (!expectedSha || expectedSha !== revision.testedSha) {
        throw new Error('tested sha mismatch');
      }
      assertLessonArtifactPin(revision, input.expectedArtifactDigest);
    }
    revision.status = 'promoted';
    revision.grantActive = true;
    return revision;
  }

  resolve(input: {
    workspaceId: string;
    projectId: string;
    kind: LearningKind;
    key: string;
    principalSubjectId: string;
    requestedLabel?: string | null;
    now?: Date;
  }): LearningRevision | null {
    assertKind(input.kind);
    const key =
      input.kind === 'master_prompt' ? CANONICAL_MASTER_PROMPT_KEY : input.key.trim();
    const now = input.now ?? new Date();
    const matches = [...this.revisions.values()]
      .filter(
        (row) =>
          row.workspaceId === input.workspaceId &&
          row.projectId === input.projectId &&
          row.kind === input.kind &&
          row.key === key &&
          row.status === 'promoted' &&
          row.grantActive &&
          !row.revokedAt &&
          !isExpired(row.expiresAt, now) &&
          row.allowedPrincipalIds.includes(input.principalSubjectId),
      )
      .sort((left, right) => right.revision - left.revision);
    const selected = matches[0] ?? null;
    if (!selected) return null;
    assertDigestMatches(selected);
    if (!learningRevisionEligibleForExport(selected)) {
      return null;
    }
    void input.requestedLabel;
    return selected;
  }

  revoke(input: {
    revisionId: string;
    workspaceId: string;
    projectId: string;
    actorSubjectId: string;
  }): LearningRevision {
    const revision = this.requireRevision(input.revisionId, input.workspaceId, input.projectId);
    revision.status = 'revoked';
    revision.grantActive = false;
    revision.revokedAt = new Date().toISOString();
    void input.actorSubjectId;
    return revision;
  }

  rollback(input: {
    revisionId: string;
    workspaceId: string;
    projectId: string;
    actorSubjectId: string;
  }): LearningRevision {
    const current = this.requireRevision(input.revisionId, input.workspaceId, input.projectId);
    if (!current.rollbackParentId) {
      throw new Error('rollback parent required');
    }
    const parent = this.requireRevision(
      current.rollbackParentId,
      input.workspaceId,
      input.projectId,
    );
    current.status = 'revoked';
    current.grantActive = false;
    current.revokedAt = current.revokedAt ?? new Date().toISOString();
    if (parent.status === 'revoked' || parent.revokedAt || !parent.grantActive) {
      throw new Error('rollback cannot restore a revoked grant');
    }
    if (parent.status !== 'promoted') {
      throw new Error('rollback parent is not an active promoted revision');
    }
    void input.actorSubjectId;
    return parent;
  }

  private requireRevision(
    revisionId: string,
    workspaceId: string,
    projectId: string,
  ): LearningRevision {
    const revision = this.revisions.get(revisionId);
    if (!revision) throw new Error('learning revision not found');
    if (revision.workspaceId !== workspaceId || revision.projectId !== projectId) {
      throw new Error('learning revision project mismatch');
    }
    return revision;
  }
}
