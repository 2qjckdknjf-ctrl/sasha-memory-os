import {
  type AuditLogEntry,
  type EffectiveMemoryPersonalization,
  filterCurrentMemories,
  type PrivacyRequest,
  nextProjectStateVersion,
  type Handoff,
  type MemoryConflictRecord,
  type MemoryPersonalizationRecord,
  type MemoryPersonalizationScope,
  type MemoryRecord,
  type ProjectStateVersion,
} from './memory.js';
import type { MemoryStatus } from './types.js';
import { LearningRegistry } from './verifiedLearning.js';
import { WorkstreamReceiptRegistry } from './workstreamReceipts.js';

function newId(): string {
  return globalThis.crypto.randomUUID();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Newer recordedAt wins; equal timestamps keep the UUID-sorted left id. */
function newerRecordedPair(
  memories: Map<string, MemoryRecord>,
  memoryIds: [string, string],
): { keeperId: string; duplicateId: string } {
  const [leftId, rightId] = memoryIds;
  const leftAt = memories.get(leftId)?.recordedAt ?? '';
  const rightAt = memories.get(rightId)?.recordedAt ?? '';
  const keeperId = leftAt >= rightAt ? leftId : rightId;
  const duplicateId = keeperId === leftId ? rightId : leftId;
  return { keeperId, duplicateId };
}

function memoryPersonalizationAuditState(
  record: MemoryPersonalizationRecord,
): Record<string, unknown> {
  return {
    projectId: record.projectId,
    memoryId: record.memoryId,
    scope: record.scope,
    actorSubjectId: record.actorSubjectId,
    pinned: record.pinned,
    importanceDelta: record.importanceDelta,
    rankingVersion: record.rankingVersion,
    version: record.version,
    updatedAt: record.updatedAt,
  };
}

export interface SourceEvent {
  id: string;
  workspaceId: string;
  projectId: string | null;
  provider: string;
  eventType: string;
  idempotencyKey: string;
  observedAt: string;
  recordedAt: string;
  sensitivity: MemoryRecord['sensitivity'];
  payload: Record<string, unknown>;
  createdBySubject: string | null;
  externalId?: string | null;
  externalVersion?: string | null;
  changeState?: 'upsert' | 'delete' | 'revoke';
  ingestionAdapter?: 'webhook' | 'polling' | 'agent' | 'manual';
  envelopeSchemaVersion?: string;
}

/** In-memory Memory Core for local demo slice until Postgres is wired. */
export class MemoryStore {
  readonly events = new Map<string, SourceEvent>();
  readonly eventByIdempotency = new Map<string, string>();
  readonly memories = new Map<string, MemoryRecord>();
  readonly memoryPersonalizations = new Map<string, MemoryPersonalizationRecord>();
  readonly memoryConflicts = new Map<string, MemoryConflictRecord>();
  readonly memoryConflictByKey = new Map<string, string>();
  readonly projectStates = new Map<string, ProjectStateVersion[]>();
  readonly handoffs = new Map<string, Handoff[]>();
  readonly auditLog: AuditLogEntry[] = [];
  readonly privacyRequests = new Map<string, PrivacyRequest>();
  readonly privacyRequestByIdempotency = new Map<string, string>();
  readonly learning = new LearningRegistry();
  readonly workstreams = new WorkstreamReceiptRegistry();

  ingestEvent(input: Omit<SourceEvent, 'id' | 'recordedAt'> & { id?: string }): SourceEvent {
    const idemKey = `${input.workspaceId}:${input.provider}:${input.idempotencyKey}`;
    const existingId = this.eventByIdempotency.get(idemKey);
    if (existingId) {
      const existing = this.events.get(existingId);
      if (!existing) throw new Error('idempotency index corrupt');
      return existing;
    }
    const event: SourceEvent = {
      ...input,
      id: input.id ?? newId(),
      recordedAt: new Date().toISOString(),
    };
    this.events.set(event.id, event);
    this.eventByIdempotency.set(idemKey, event.id);
    return event;
  }

  createAuditEvent(input: {
    workspaceId: string;
    actorSubjectId?: string | null;
    action: string;
    objectType?: string | null;
    objectId?: string | null;
    reason?: string | null;
    beforeState?: Record<string, unknown> | null;
    afterState?: Record<string, unknown> | null;
  }): AuditLogEntry {
    const event: AuditLogEntry = {
      id: newId(),
      workspaceId: input.workspaceId,
      actorSubjectId: input.actorSubjectId ?? null,
      action: input.action,
      objectType: input.objectType ?? null,
      objectId: input.objectId ?? null,
      reason: input.reason ?? null,
      beforeState: input.beforeState ?? null,
      afterState: input.afterState ?? null,
      recordedAt: new Date().toISOString(),
    };
    this.auditLog.unshift(event);
    return event;
  }

  listAudit(workspaceId: string, limit = 50): AuditLogEntry[] {
    return this.auditLog
      .filter((entry) => entry.workspaceId === workspaceId)
      .slice(0, Math.max(1, limit));
  }

  private handoffBucket(projectId?: string | null): string {
    return projectId ?? '__workspace__';
  }

  private memoryPersonalizationKey(input: {
    projectId: string;
    memoryId: string;
    scope: MemoryPersonalizationScope;
    actorSubjectId?: string | null;
  }): string {
    const scopeKey =
      input.scope === 'actor' ? (input.actorSubjectId ?? '').trim() : 'project_default';
    return `${input.projectId}:${input.memoryId}:${input.scope}:${scopeKey}`;
  }

  listEffectiveMemoryPersonalizations(input: {
    actorSubjectId: string;
    projectId?: string | null;
    memoryIds?: readonly string[];
  }): Map<string, EffectiveMemoryPersonalization> {
    const selectedMemoryIds = input.memoryIds ? new Set(input.memoryIds) : null;
    const effective = new Map<string, EffectiveMemoryPersonalization>();
    for (const row of this.memoryPersonalizations.values()) {
      if (input.projectId && row.projectId !== input.projectId) {
        continue;
      }
      if (selectedMemoryIds && !selectedMemoryIds.has(row.memoryId)) {
        continue;
      }
      if (row.scope === 'actor' && row.actorSubjectId !== input.actorSubjectId) {
        continue;
      }
      const nextPrecedence = row.scope === 'actor' ? 0 : 1;
      const existing = effective.get(row.memoryId);
      const existingPrecedence = existing?.scope === 'actor' ? 0 : 1;
      if (
        !existing ||
        nextPrecedence < existingPrecedence ||
        (nextPrecedence === existingPrecedence && row.version > existing.version)
      ) {
        effective.set(row.memoryId, {
          memoryId: row.memoryId,
          projectId: row.projectId,
          scope: row.scope,
          actorSubjectId: row.actorSubjectId,
          pinned: row.pinned,
          importanceDelta: row.importanceDelta,
          rankingVersion: row.rankingVersion,
          version: row.version,
        });
      }
    }
    return effective;
  }

  createDecision(input: {
    workspaceId: string;
    projectId?: string | null;
    title: string;
    content: string;
    actorSubjectId: string;
    idempotencyKey: string;
    importance?: number;
    confidence?: number;
    sensitivity?: MemoryRecord['sensitivity'];
  }): MemoryRecord {
    const event = this.ingestEvent({
      workspaceId: input.workspaceId,
      projectId: input.projectId ?? null,
      provider: 'manual',
      eventType: 'memory.decision.created',
      idempotencyKey: input.idempotencyKey,
      observedAt: new Date().toISOString(),
      sensitivity: input.sensitivity ?? 'internal',
      payload: { title: input.title },
      createdBySubject: input.actorSubjectId,
    });

    const existing = [...this.memories.values()].find(
      (m) => m.sourceEventId === event.id && m.memoryType === 'decision',
    );
    if (existing) return existing;

    const record: MemoryRecord = {
      id: newId(),
      workspaceId: input.workspaceId,
      projectId: input.projectId ?? null,
      memoryType: 'decision',
      title: input.title,
      content: input.content,
      status: 'verified',
      importance: input.importance ?? 0.8,
      confidence: input.confidence ?? 0.9,
      sensitivity: input.sensitivity ?? 'internal',
      validFrom: new Date().toISOString(),
      validTo: null,
      observedAt: event.observedAt,
      recordedAt: new Date().toISOString(),
      supersededBy: null,
      sourceEventId: event.id,
      createdBySubject: input.actorSubjectId,
      schemaVersion: '1.0',
      metadata: {
        source: {
          sourceEventId: event.id,
          provider: event.provider,
          eventType: event.eventType,
          observedAt: event.observedAt,
          recordedAt: event.recordedAt,
        },
        provenance: {
          origin: 'manual.decision',
          createdBySubject: input.actorSubjectId,
          sourceEventId: event.id,
        },
      },
    };
    this.memories.set(record.id, record);
    return record;
  }

  listCurrentMemories(workspaceId: string, projectId?: string): MemoryRecord[] {
    const all = [...this.memories.values()].filter((m) => {
      if (m.workspaceId !== workspaceId) return false;
      if (projectId && m.projectId !== projectId) return false;
      return true;
    });
    return filterCurrentMemories(all);
  }

  upsertMemoryConflict(input: {
    workspaceId: string;
    projectId: string;
    conflictKey: string;
    title: string;
    reason: string;
    memoryIds: [string, string];
    evidence: [
      { memoryId: string; title: string },
      { memoryId: string; title: string },
    ];
    detectorVersion: string;
    actorSubjectId: string;
  }): MemoryConflictRecord {
    const existingId = this.memoryConflictByKey.get(
      `${input.workspaceId}:${input.projectId}:${input.conflictKey}`,
    );
    const detectedAt = new Date().toISOString();
    if (existingId) {
      const existing = this.memoryConflicts.get(existingId);
      if (!existing) {
        throw new Error('memory conflict index corrupt');
      }
      const open = existing.status === 'candidate';
      const next: MemoryConflictRecord = {
        ...existing,
        title: open ? input.title : existing.title,
        reason: open ? input.reason : existing.reason,
        memoryIds: open ? input.memoryIds : existing.memoryIds,
        evidence: open ? input.evidence : existing.evidence,
        detectorVersion: open ? input.detectorVersion : existing.detectorVersion,
        createdBySubject: open ? input.actorSubjectId : existing.createdBySubject,
        detectionCount: existing.detectionCount + 1,
        lastDetectedAt: detectedAt,
      };
      this.memoryConflicts.set(next.id, next);
      return next;
    }
    const record: MemoryConflictRecord = {
      id: newId(),
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      conflictKey: input.conflictKey,
      status: 'candidate',
      title: input.title,
      reason: input.reason,
      memoryIds: input.memoryIds,
      evidence: input.evidence,
      detectorVersion: input.detectorVersion,
      detectionCount: 1,
      firstDetectedAt: detectedAt,
      lastDetectedAt: detectedAt,
      createdBySubject: input.actorSubjectId,
    };
    this.memoryConflicts.set(record.id, record);
    this.memoryConflictByKey.set(
      `${input.workspaceId}:${input.projectId}:${input.conflictKey}`,
      record.id,
    );
    return record;
  }

  listMemoryConflicts(workspaceId: string, projectId: string): MemoryConflictRecord[] {
    return [...this.memoryConflicts.values()]
      .filter((record) => record.workspaceId === workspaceId && record.projectId === projectId)
      .sort((left, right) => right.lastDetectedAt.localeCompare(left.lastDetectedAt));
  }

  getMemoryConflict(conflictId: string): MemoryConflictRecord | null {
    return this.memoryConflicts.get(conflictId) ?? null;
  }

  /**
   * Independent reviewer gate for consolidation proposals.
   * Self-approval (reviewer === detector) is rejected for approve/rollback.
   */
  decideMemoryConflict(input: {
    conflictId: string;
    decision: 'approve' | 'dismiss' | 'rollback';
    reason: string;
    actorSubjectId: string;
    keeperId?: string;
    duplicateId?: string;
  }): MemoryConflictRecord {
    const existing = this.memoryConflicts.get(input.conflictId);
    if (!existing) {
      throw new Error('memory conflict not found');
    }
    if (
      (input.decision === 'approve' || input.decision === 'rollback') &&
      existing.createdBySubject &&
      existing.createdBySubject === input.actorSubjectId
    ) {
      throw new Error('reviewer cannot self-approve consolidation proposals');
    }

    const decidedAt = new Date().toISOString();

    if (input.decision === 'dismiss') {
      if (existing.status !== 'candidate') {
        throw new Error('only candidate conflicts can be dismissed');
      }
      const dismissed: MemoryConflictRecord = {
        ...existing,
        status: 'dismissed',
        resolvedAt: decidedAt,
        resolvedBySubject: input.actorSubjectId,
        resolution: {
          decision: 'dismiss',
          reason: input.reason,
        },
      };
      this.memoryConflicts.set(dismissed.id, dismissed);
      this.createAuditEvent({
        workspaceId: existing.workspaceId,
        actorSubjectId: input.actorSubjectId,
        action: 'memory_conflict.dismissed',
        objectType: 'memory_conflict',
        objectId: existing.id,
        reason: input.reason,
        afterState: {
          conflictId: existing.id,
          decision: 'dismiss',
        },
      });
      return dismissed;
    }

    if (input.decision === 'approve') {
      if (existing.status !== 'candidate') {
        throw new Error('only candidate conflicts can be approved');
      }
      const [leftId, rightId] = existing.memoryIds;
      const survivor = newerRecordedPair(this.memories, existing.memoryIds);
      const keeperId =
        input.keeperId ??
        (input.duplicateId
          ? input.duplicateId === leftId
            ? rightId
            : leftId
          : survivor.keeperId);
      const duplicateId =
        input.duplicateId ?? (keeperId === leftId ? rightId : leftId);
      if (keeperId === duplicateId) {
        throw new Error('keeper and duplicate must differ');
      }
      const duplicateBefore = this.memories.get(duplicateId);
      if (!duplicateBefore) {
        throw new Error('memory not found');
      }
      this.supersedeMemory({
        duplicateId,
        keeperId,
        reason: input.reason,
        actorSubjectId: input.actorSubjectId,
      });
      const resolved: MemoryConflictRecord = {
        ...existing,
        status: 'resolved',
        resolvedAt: decidedAt,
        resolvedBySubject: input.actorSubjectId,
        resolution: {
          decision: 'approve',
          reason: input.reason,
          keeperId,
          duplicateId,
          priorDuplicateStatus: duplicateBefore.status,
          priorSupersededBy: duplicateBefore.supersededBy,
        },
      };
      this.memoryConflicts.set(resolved.id, resolved);
      this.createAuditEvent({
        workspaceId: existing.workspaceId,
        actorSubjectId: input.actorSubjectId,
        action: 'memory_conflict.approved',
        objectType: 'memory_conflict',
        objectId: existing.id,
        reason: input.reason,
        afterState: {
          conflictId: existing.id,
          decision: 'approve',
          keeperId,
          duplicateId,
        },
      });
      return resolved;
    }

    if (input.decision === 'rollback') {
      if (existing.status !== 'resolved') {
        throw new Error('only resolved conflicts can be rolled back');
      }
      const resolution = existing.resolution ?? {};
      const duplicateId =
        typeof resolution.duplicateId === 'string'
          ? resolution.duplicateId
          : existing.memoryIds[1];
      const priorStatus =
        typeof resolution.priorDuplicateStatus === 'string'
          ? resolution.priorDuplicateStatus
          : 'candidate';
      const duplicate = this.memories.get(duplicateId);
      if (!duplicate) {
        throw new Error('memory not found');
      }
      const restored: typeof duplicate = {
        ...duplicate,
        status: priorStatus as MemoryStatus,
        supersededBy:
          typeof resolution.priorSupersededBy === 'string'
            ? resolution.priorSupersededBy
            : null,
        metadata: {
          ...duplicate.metadata,
          status_reason: input.reason,
          status_actor: input.actorSubjectId,
          status_at: decidedAt,
          consolidation_rollback_of: existing.id,
        },
      };
      this.memories.set(restored.id, restored);
      const rolledBack: MemoryConflictRecord = {
        ...existing,
        status: 'candidate',
        resolvedAt: null,
        resolvedBySubject: null,
        resolution: {
          ...resolution,
          rolledBackAt: decidedAt,
          rolledBackBy: input.actorSubjectId,
          rollbackReason: input.reason,
        },
      };
      this.memoryConflicts.set(rolledBack.id, rolledBack);
      this.createAuditEvent({
        workspaceId: existing.workspaceId,
        actorSubjectId: input.actorSubjectId,
        action: 'memory_conflict.rolled_back',
        objectType: 'memory_conflict',
        objectId: existing.id,
        reason: input.reason,
        afterState: {
          conflictId: existing.id,
          decision: 'rollback',
          duplicateId,
          restoredStatus: priorStatus,
        },
      });
      return rolledBack;
    }

    const _exhaustive: never = input.decision;
    throw new Error(`unsupported conflict decision: ${String(_exhaustive)}`);
  }

  getProjectState(projectId: string): ProjectStateVersion | null {
    const versions = this.projectStates.get(projectId) ?? [];
    return versions[versions.length - 1] ?? null;
  }

  upsertProjectState(input: {
    workspaceId: string;
    projectId: string;
    expectedVersion: number;
    state: ProjectStateVersion['state'];
    summary?: string;
    actorSubjectId: string;
  }): ProjectStateVersion {
    const current = this.getProjectState(input.projectId);
    const version = nextProjectStateVersion(current, input.expectedVersion);
    const row: ProjectStateVersion = {
      id: newId(),
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      version,
      state: input.state,
      summary: input.summary ?? null,
      createdBySubject: input.actorSubjectId,
      createdAt: new Date().toISOString(),
    };
    const list = this.projectStates.get(input.projectId) ?? [];
    list.push(row);
    this.projectStates.set(input.projectId, list);
    return row;
  }

  captureText(input: {
    workspaceId: string;
    projectId?: string | null;
    title: string;
    text: string;
    actorSubjectId: string;
    idempotencyKey: string;
    sensitivity?: MemoryRecord['sensitivity'];
  }): {
    eventId: string;
    memoryId: string;
    jobId: string;
    checksum: string;
  } {
    const event = this.ingestEvent({
      workspaceId: input.workspaceId,
      projectId: input.projectId ?? null,
      provider: 'manual',
      eventType: 'capture.text.created',
      idempotencyKey: input.idempotencyKey,
      observedAt: new Date().toISOString(),
      sensitivity: input.sensitivity ?? 'internal',
      payload: {
        title: input.title,
        content: { mime_type: 'text/plain', text: input.text },
        quarantine: false,
      },
      createdBySubject: input.actorSubjectId,
    });

    const existing = [...this.memories.values()].find(
      (m) => m.sourceEventId === event.id && m.memoryType === 'fact',
    );
    if (existing) {
      return {
        eventId: event.id,
        memoryId: existing.id,
        jobId: existing.id,
        checksum: 'local',
      };
    }

    const record: MemoryRecord = {
      id: newId(),
      workspaceId: input.workspaceId,
      projectId: input.projectId ?? null,
      memoryType: 'fact',
      title: input.title,
      content: input.text,
      status: 'candidate',
      importance: 0.55,
      confidence: 0.6,
      sensitivity: input.sensitivity ?? 'internal',
      validFrom: null,
      validTo: null,
      observedAt: event.observedAt,
      recordedAt: new Date().toISOString(),
      supersededBy: null,
      sourceEventId: event.id,
      createdBySubject: input.actorSubjectId,
      schemaVersion: '1.0',
      metadata: {
        capture: true,
        needs_review: true,
        source: {
          sourceEventId: event.id,
          provider: event.provider,
          eventType: event.eventType,
          observedAt: event.observedAt,
          recordedAt: event.recordedAt,
          payload: event.payload,
        },
        evidence: [
          {
            kind: 'source_event',
            sourceEventId: event.id,
            observedAt: event.observedAt,
          },
        ],
        provenance: {
          origin: 'capture.text',
          createdBySubject: input.actorSubjectId,
          sourceEventId: event.id,
        },
      },
    };
    this.memories.set(record.id, record);
    return {
      eventId: event.id,
      memoryId: record.id,
      jobId: record.id,
      checksum: 'local',
    };
  }

  createHandoff(input: {
    workspaceId: string;
    projectId?: string | null;
    fromSubjectId: string;
    toSubjectId?: string;
    sessionId?: string;
    payload: Handoff['payload'];
  }): Handoff {
    const handoff: Handoff = {
      id: newId(),
      workspaceId: input.workspaceId,
      projectId: input.projectId ?? null,
      fromSubjectId: input.fromSubjectId,
      toSubjectId: input.toSubjectId ?? null,
      sessionId: input.sessionId ?? null,
      payload: input.payload,
      createdAt: new Date().toISOString(),
    };
    const bucket = this.handoffBucket(input.projectId);
    const list = this.handoffs.get(bucket) ?? [];
    list.push(handoff);
    this.handoffs.set(bucket, list);
    this.createAuditEvent({
      workspaceId: input.workspaceId,
      actorSubjectId: input.fromSubjectId,
      action: 'handoff.create',
      objectType: 'handoff',
      objectId: handoff.id,
      afterState: {
        projectId: handoff.projectId,
        fromSubjectId: handoff.fromSubjectId,
        toSubjectId: handoff.toSubjectId,
        payload: handoff.payload,
      },
    });
    return handoff;
  }

  latestHandoff(projectId: string): Handoff | null {
    const list = this.handoffs.get(this.handoffBucket(projectId)) ?? [];
    return list[list.length - 1] ?? null;
  }

  listHandoffs(projectId?: string | null, limit = 50): Handoff[] {
    const list = projectId
      ? [...(this.handoffs.get(projectId) ?? [])]
      : [...this.handoffs.values()].flat();
    return list
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      .slice(0, Math.max(1, limit));
  }

  createPrivacyRequest(input: {
    workspaceId: string;
    projectId?: string | null;
    actorSubjectId: string;
    requestType: PrivacyRequest['requestType'];
    targetMemoryId?: string | null;
    reason: string;
    correctionText?: string | null;
    idempotencyKey: string;
  }): PrivacyRequest {
    const idemKey = `${input.workspaceId}:${input.idempotencyKey}`;
    const existingId = this.privacyRequestByIdempotency.get(idemKey);
    if (existingId) {
      const existing = this.privacyRequests.get(existingId);
      if (!existing) throw new Error('privacy request index corrupt');
      return existing;
    }
    if (!input.projectId) {
      throw new Error('project_id is required for privacy requests');
    }
    const request: PrivacyRequest = {
      id: newId(),
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorSubjectId: input.actorSubjectId,
      requestType: input.requestType,
      status: 'submitted',
      targetMemoryId: input.targetMemoryId ?? null,
      reason: input.reason,
      correctionText: input.correctionText ?? null,
      createdAt: new Date().toISOString(),
    };
    this.privacyRequests.set(request.id, request);
    this.privacyRequestByIdempotency.set(idemKey, request.id);
    this.createAuditEvent({
      workspaceId: input.workspaceId,
      actorSubjectId: input.actorSubjectId,
      action: 'privacy.request.submitted',
      objectType: 'privacy_request',
      objectId: request.id,
      reason: 'privacy request submitted',
      afterState: {
        requestType: request.requestType,
        targetMemoryId: request.targetMemoryId,
        projectId: request.projectId,
        status: request.status,
      },
    });
    return request;
  }

  listPrivacyRequests(workspaceId: string, limit = 50): PrivacyRequest[] {
    return [...this.privacyRequests.values()]
      .filter((request) => request.workspaceId === workspaceId)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      .slice(0, Math.max(1, limit));
  }

  setMemoryPersonalization(input: {
    memoryId: string;
    projectId: string;
    scope: MemoryPersonalizationScope;
    reason: string;
    actorSubjectId: string;
    pinned?: boolean | null;
    importanceDelta?: number | null;
    rankingVersion: string;
  }): {
    cleared: boolean;
    personalization: EffectiveMemoryPersonalization | null;
  } {
    const current = this.memories.get(input.memoryId);
    if (!current) throw new Error('memory not found');
    if (!current.projectId || current.projectId !== input.projectId) {
      throw new Error('project mismatch');
    }
    if (
      input.importanceDelta !== undefined &&
      input.importanceDelta !== null &&
      (!Number.isFinite(input.importanceDelta) ||
        input.importanceDelta < -0.5 ||
        input.importanceDelta > 0.5)
    ) {
      throw new Error('importance_delta must be between -0.5 and 0.5');
    }

    const scopeKey =
      input.scope === 'actor' ? input.actorSubjectId.trim() : 'project_default';
    const key = this.memoryPersonalizationKey({
      projectId: input.projectId,
      memoryId: input.memoryId,
      scope: input.scope,
      actorSubjectId: input.scope === 'actor' ? input.actorSubjectId : null,
    });
    const existing = this.memoryPersonalizations.get(key) ?? null;
    const shouldClear =
      input.pinned !== true &&
      (input.importanceDelta === undefined || input.importanceDelta === null);

    if (shouldClear) {
      if (existing) {
        this.memoryPersonalizations.delete(key);
        this.createAuditEvent({
          workspaceId: current.workspaceId,
          actorSubjectId: input.actorSubjectId,
          action: 'memory.personalization.cleared',
          objectType: 'memory_personalization',
          objectId: existing.id,
          reason: input.reason,
          beforeState: memoryPersonalizationAuditState(existing),
          afterState: {
            projectId: current.projectId,
            memoryId: current.id,
            scope: input.scope,
            actorSubjectId:
              input.scope === 'actor' ? input.actorSubjectId : null,
            cleared: true,
            rankingVersion: input.rankingVersion,
          },
        });
      }
      return { cleared: true, personalization: null };
    }

    const now = new Date().toISOString();
    const next: MemoryPersonalizationRecord = {
      id: existing?.id ?? newId(),
      workspaceId: current.workspaceId,
      projectId: input.projectId,
      memoryId: current.id,
      scope: input.scope,
      scopeKey,
      actorSubjectId: input.scope === 'actor' ? input.actorSubjectId : null,
      pinned: input.pinned === true,
      importanceDelta:
        input.importanceDelta === undefined ? null : input.importanceDelta,
      rankingVersion: input.rankingVersion,
      version: (existing?.version ?? 0) + 1,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      updatedBySubject: input.actorSubjectId,
    };
    this.memoryPersonalizations.set(key, next);
    this.createAuditEvent({
      workspaceId: current.workspaceId,
      actorSubjectId: input.actorSubjectId,
      action: 'memory.personalization.set',
      objectType: 'memory_personalization',
      objectId: next.id,
      reason: input.reason,
      beforeState: existing ? memoryPersonalizationAuditState(existing) : null,
      afterState: memoryPersonalizationAuditState(next),
    });
    return {
      cleared: false,
      personalization: {
        memoryId: next.memoryId,
        projectId: next.projectId,
        scope: next.scope,
        actorSubjectId: next.actorSubjectId,
        pinned: next.pinned,
        importanceDelta: next.importanceDelta,
        rankingVersion: next.rankingVersion,
        version: next.version,
      },
    };
  }

  setMemoryStatus(input: {
    memoryId: string;
    status: MemoryRecord['status'];
    reason: string;
    actorSubjectId: string;
  }): MemoryRecord {
    const current = this.memories.get(input.memoryId);
    if (!current) throw new Error('memory not found');
    const statusAt = new Date().toISOString();
    const next: MemoryRecord = {
      ...current,
      status: input.status,
      metadata: {
        ...current.metadata,
        status_reason: input.reason,
        status_actor: input.actorSubjectId,
        status_at: statusAt,
      },
    };
    this.memories.set(next.id, next);
    this.createAuditEvent({
      workspaceId: next.workspaceId,
      actorSubjectId: input.actorSubjectId,
      action: 'memory.set_status',
      objectType: 'memory',
      objectId: next.id,
      reason: input.reason,
      beforeState: { status: current.status, projectId: current.projectId },
      afterState: {
        status: next.status,
        reason: input.reason,
        statusAt,
        projectId: next.projectId,
      },
    });
    return next;
  }

  correctMemory(input: {
    memoryId: string;
    reason: string;
    actorSubjectId: string;
    title?: string;
    content?: string;
    replacementMemoryId?: string;
  }): { superseded: MemoryRecord; authoritative: MemoryRecord } {
    const current = this.memories.get(input.memoryId);
    if (!current) throw new Error('memory not found');
    if (current.status === 'superseded') {
      throw new Error('superseded memory cannot be corrected');
    }
    if (current.status === 'deleted') {
      throw new Error('deleted memory cannot be corrected');
    }
    const reason = input.reason.trim();
    if (!reason) throw new Error('reason required');
    const correctionAt = new Date().toISOString();
    const priorProvenance = isRecord(current.metadata.provenance)
      ? current.metadata.provenance
      : {};

    let authoritative: MemoryRecord;
    if (input.replacementMemoryId) {
      if (input.replacementMemoryId === input.memoryId) {
        throw new Error('replacement memory must differ');
      }
      const existingReplacement = this.memories.get(input.replacementMemoryId);
      if (!existingReplacement) throw new Error('replacement memory not found');
      if (existingReplacement.workspaceId !== current.workspaceId) {
        throw new Error('workspace mismatch');
      }
      if (existingReplacement.projectId !== current.projectId) {
        throw new Error('project mismatch');
      }
      if (existingReplacement.status === 'superseded') {
        throw new Error('superseded replacement memory cannot become authoritative');
      }
      authoritative = {
        ...existingReplacement,
        status: 'verified',
        metadata: {
          ...existingReplacement.metadata,
          status_reason: reason,
          status_actor: input.actorSubjectId,
          status_at: correctionAt,
          corrected_from: current.id,
          correction_reason: reason,
          correction_actor: input.actorSubjectId,
          correction_at: correctionAt,
          provenance: {
            ...(isRecord(existingReplacement.metadata.provenance)
              ? existingReplacement.metadata.provenance
              : {}),
            origin: 'memory.correction',
            correctedFromMemoryId: current.id,
            correctedBySubject: input.actorSubjectId,
            correctionReason: reason,
            correctionAt,
          },
        },
      };
    } else {
      if (!input.content) {
        throw new Error('content is required when replacement memory is not provided');
      }
      authoritative = {
        ...current,
        id: newId(),
        title: input.title ?? current.title,
        content: input.content,
        status: 'verified',
        recordedAt: correctionAt,
        supersededBy: null,
        createdBySubject: input.actorSubjectId,
        metadata: {
          ...current.metadata,
          status_reason: reason,
          status_actor: input.actorSubjectId,
          status_at: correctionAt,
          corrected_from: current.id,
          correction_reason: reason,
          correction_actor: input.actorSubjectId,
          correction_at: correctionAt,
          provenance: {
            ...priorProvenance,
            origin: 'memory.correction',
            correctedFromMemoryId: current.id,
            correctedBySubject: input.actorSubjectId,
            correctionReason: reason,
            correctionAt,
            previousCreatedBySubject: current.createdBySubject,
            previousSourceEventId: current.sourceEventId,
          },
        },
      };
    }

    const superseded: MemoryRecord = {
      ...current,
      status: 'superseded',
      supersededBy: authoritative.id,
      metadata: {
        ...current.metadata,
        status_reason: reason,
        status_actor: input.actorSubjectId,
        status_at: correctionAt,
        corrected_by: authoritative.id,
        correction_reason: reason,
        correction_actor: input.actorSubjectId,
        correction_at: correctionAt,
      },
    };

    this.memories.set(superseded.id, superseded);
    this.memories.set(authoritative.id, authoritative);
    this.createAuditEvent({
      workspaceId: current.workspaceId,
      actorSubjectId: input.actorSubjectId,
      action: 'memory.correct',
      objectType: 'memory',
      objectId: superseded.id,
      reason,
      beforeState: {
        memoryId: current.id,
        status: current.status,
        title: current.title,
        content: current.content,
        projectId: current.projectId,
      },
      afterState: {
        supersededId: superseded.id,
        authoritativeId: authoritative.id,
        supersededStatus: superseded.status,
        authoritativeStatus: authoritative.status,
        reason,
        projectId: current.projectId,
      },
    });
    return { superseded, authoritative };
  }

  supersedeMemory(input: {
    duplicateId: string;
    keeperId: string;
    reason: string;
    actorSubjectId: string;
  }): MemoryRecord {
    if (input.duplicateId === input.keeperId) {
      throw new Error('duplicate and keeper must differ');
    }
    const duplicate = this.memories.get(input.duplicateId);
    const keeper = this.memories.get(input.keeperId);
    if (!duplicate || !keeper) throw new Error('memory not found');
    const nextDup: MemoryRecord = {
      ...duplicate,
      status: 'superseded',
      supersededBy: keeper.id,
      metadata: {
        ...duplicate.metadata,
        status_reason: input.reason,
        status_actor: input.actorSubjectId,
        status_at: new Date().toISOString(),
        consolidated_into: keeper.id,
      },
    };
    const from = Array.isArray(keeper.metadata.consolidated_from)
      ? [...(keeper.metadata.consolidated_from as string[])]
      : [];
    from.push(duplicate.id);
    const nextKeeper: MemoryRecord = {
      ...keeper,
      metadata: {
        ...keeper.metadata,
        consolidated_from: from,
        consolidated_at: new Date().toISOString(),
      },
    };
    this.memories.set(nextDup.id, nextDup);
    this.memories.set(nextKeeper.id, nextKeeper);
    this.createAuditEvent({
      workspaceId: duplicate.workspaceId,
      actorSubjectId: input.actorSubjectId,
      action: 'memory.supersede',
      objectType: 'memory',
      objectId: duplicate.id,
      reason: input.reason,
      afterState: {
        duplicateId: duplicate.id,
        keeperId: keeper.id,
        status: 'superseded',
        projectId: duplicate.projectId,
      },
    });
    return nextDup;
  }
}

export function createSeededStore(): MemoryStore {
  const store = new MemoryStore();
  const workspaceId = '11111111-1111-4111-8111-111111111111';
  const aistroykaProjectId = '44444444-4444-4444-8444-444444444401';
  const memoryOsProjectId = '44444444-4444-4444-8444-444444444402';
  const chatgpt = '33333333-3333-4333-8333-333333333302';
  const cursor = '33333333-3333-4333-8333-333333333303';

  const decision = store.createDecision({
    workspaceId,
    projectId: aistroykaProjectId,
    title: 'Порядок начала Slice 01',
    content: 'Slice 01 начинается после Product Design Audit PR #215.',
    actorSubjectId: chatgpt,
    idempotencyKey: 'manual/chatgpt/decision-slice-01',
    importance: 0.86,
    confidence: 0.99,
  });

  store.upsertProjectState({
    workspaceId,
    projectId: aistroykaProjectId,
    expectedVersion: 0,
    actorSubjectId: chatgpt,
    summary: 'Slice 01 ready after audit PR #215',
    state: {
      stage: 'slice-01-ready',
      completed: ['product-design-audit'],
      in_progress: [],
      blocked: [],
      next: ['implement slice 01'],
      risks: [],
      active_decisions: [decision.id],
    },
  });

  const osDecision = store.createDecision({
    workspaceId,
    projectId: memoryOsProjectId,
    title: 'Shared memory remediation kickoff',
    content: 'P0 project identity split: Memory OS UUID 444...402.',
    actorSubjectId: cursor,
    idempotencyKey: 'manual/cursor/decision-memory-os-01',
    importance: 0.9,
    confidence: 0.99,
  });

  store.upsertProjectState({
    workspaceId,
    projectId: memoryOsProjectId,
    expectedVersion: 0,
    actorSubjectId: cursor,
    summary: 'Sasha Memory OS engineering state',
    state: {
      stage: 'shared-memory-remediation',
      completed: ['m6-chatgpt-mode-a'],
      in_progress: ['shared-memory-e2e'],
      blocked: ['m15-live-e2e'],
      next: ['p0-project-identity'],
      risks: [],
      active_decisions: [osDecision.id],
    },
  });

  return store;
}
