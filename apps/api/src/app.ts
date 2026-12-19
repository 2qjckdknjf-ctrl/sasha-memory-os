import { Hono } from 'hono';
import { cors } from 'hono/cors';
import {
  authorize,
  resolveLocalSubject,
  buildProductionAgentAclEntries,
  type AclEntry,
  type AuthzContext,
} from '@memory-os/authz';
import {
  createSeededStore,
  type MemoryRecord,
  type MemoryStore,
} from '@memory-os/domain';
import {
  appleBridgeConnector,
  buildAppleBridgeRecord,
  type AppleBridgeRawObject,
} from '@memory-os/connector-apple-bridge';
import {
  githubConnector,
  reconcileGitHubAppWebhookDeliveries,
  type GitHubRepositoryRecord,
} from '@memory-os/connector-github';
import { gmailConnector } from '@memory-os/connector-gmail';
import { googleCalendarConnector } from '@memory-os/connector-google-calendar';
import { googleDriveConnector } from '@memory-os/connector-google-drive';
import {
  ConnectorRegistry,
  createConnectorRegistry,
  exchangeAuthorizationCode,
  fingerprintAuthorizationCode,
  resolveAuthorizeBase,
  resolveConnectorSyncOutcome,
  runConnectorDiscover,
  runConnectorHealthcheck,
  runConnectorSync,
  type ConnectorCollection,
  type RegisteredConnector,
  type SyncCursor,
} from '@memory-os/connector-sdk';
import {
  AISTROYKA_PROJECT_ID,
  CANONICAL_WORKSPACE_ID,
  CHATGPT_SUBJECT_ID,
  CURSOR_SUBJECT_ID,
  OWNER_SUBJECT_ID,
  PROJECT_ID_BY_SLUG,
  ROMA_SUBJECT_ID,
  SASHA_MEMORY_OS_PROJECT_ID,
  appleCompanionIngestRequestSchema,
  appleCompanionTransferredObjectDeleteRequestSchema,
  appleCompanionTransferredObjectSchema,
  appleCompanionTransferredObjectsListQuerySchema,
  applyExtractionSchema,
  bindAuthUserSchema,
  buildProjectContextPack,
  captureDocumentSchema,
  captureLinkSchema,
  connectionCollectionExclusionSet,
  connectionCollectionItems,
  enqueueRomaProjectFindingsJobSchema,
  captureTextSchema,
  correctMemorySchema,
  createDecisionSchema,
  createHandoffSchema,
  createPrivacyRequestSchema,
  executePrivacyRequestSchema,
  githubAppConnectionMetadata,
  githubAppInstallationId,
  githubAppReconcileRequestSchema,
  fuseGraphHybridHits,
  graphRetrieveRequestSchema,
  OFFICIAL_M17_GRAPH_HYBRID_FUSION_PACK_VERSION,
  planGraphRetrieval,
  parseSourceEventEnvelope,
  normalizeConnectionMetadata,
  oauthCompleteSchema,
  oauthStartSchema,
  replayConnectorJobSchema,
  runRetentionPolicySchema,
  routingCorrectionRequestSchema,
  resolveProjectContextMaxTokens,
  resyncConnectionSchema,
  revokeConnectionSchema,
  selectedConnectionCollections,
  setConnectionStatusSchema,
  setMemoryPersonalizationSchema,
  setMemoryStatusSchema,
  upsertRomaActionBudgetSchema,
  upsertRomaProjectHealthScheduleSchema,
  upsertConnectionSchema,
  upsertProjectStateSchema,
  updateConnectionSchema,
} from '@memory-os/schemas';
import {
  decodeBase64Document,
  extractTextFromBytes,
  fetchPublicLink,
} from '@memory-os/ingestion';
import {
  createEmbeddingAdapter,
  createExtractionAdapter,
  buildProactiveConsolidationReason,
  collectConsolidationProposals,
  CONSOLIDATION_PROPOSAL_DETECTOR_SUBJECT,
  embedMemoryText,
  type HybridHitLike,
  inRecordedWindow,
  isProposalOnlyApplyFlag,
  packSearchContext,
  planCandidateConsolidations,
  planProactiveConsolidation,
  PERSONALIZED_IMPORTANCE_VERSION,
  projectContext,
  PROACTIVE_CONSOLIDATION_RULES_VERSION,
  rerankHitsHybrid,
  runBoundedAgenticRetrieval,
  SEARCH_RANKING_VERSION,
  SEARCH_RANKING_WEIGHTS_VERSION,
  searchMemoriesHybrid,
} from '@memory-os/retrieval';
import { createConfiguredVaultStore } from '@memory-os/db';
import {
  createMcpHandlers,
  handleMcpJsonRpc,
  type JsonRpcReq,
} from '@memory-os/mcp-gateway';
import { recordSloObservation } from '@memory-os/observability';
import type { SupabaseMemoryGateway } from './supabase.js';
import {
  describeGitHubWebhookAction,
  GITHUB_WEBHOOK_CURSOR_STREAM,
  GITHUB_WEBHOOK_DELIVERY_HEADER,
  GITHUB_WEBHOOK_EVENT_HEADER,
  GITHUB_WEBHOOK_SIGNATURE_HEADER,
  type GitHubWebhookPayload,
  parseGitHubWebhookPayload,
  resolveGitHubWebhookInstallationAccount,
  resolveGitHubWebhookInstallationId,
  resolveGitHubWebhookRepositoryCollections,
  resolveGitHubWebhookRepositorySelection,
  resolveGitHubWebhookRepositoryCollection,
  verifyGitHubWebhookSignature,
} from './githubWebhook.js';
import {
  buildGoogleDriveWatchCursorPayload,
  GOOGLE_DRIVE_WATCH_CHANNEL_ID_HEADER,
  GOOGLE_DRIVE_WATCH_CHANNEL_TOKEN_HEADER,
  GOOGLE_DRIVE_WATCH_CURSOR_STREAM,
  GOOGLE_DRIVE_WATCH_MESSAGE_NUMBER_HEADER,
  GOOGLE_DRIVE_WATCH_RESOURCE_ID_HEADER,
  GOOGLE_DRIVE_WATCH_RESOURCE_STATE_HEADER,
  GOOGLE_DRIVE_WATCH_RESOURCE_URI_HEADER,
  hasSeenGoogleDriveWatchMessage,
  verifyGoogleDriveWatchToken,
  resolveGoogleDriveWebhookConnectionId,
} from './googleDriveWebhook.js';
import { requireHttpApiSecret } from './httpAuth.js';
import { withRequestId } from './requestId.js';

export type ApiVariables = {
  store: MemoryStore;
  authz: AuthzContext;
  gateway: SupabaseMemoryGateway | null;
  requestId: string;
  actor: {
    id: string;
    externalKey?: string;
    displayName?: string;
    kind?: string;
  };
};

const seedWorkspace = CANONICAL_WORKSPACE_ID;
const aistroykaProject = AISTROYKA_PROJECT_ID;
const memoryOsProject = SASHA_MEMORY_OS_PROJECT_ID;
const owner = OWNER_SUBJECT_ID;
const chatgpt = CHATGPT_SUBJECT_ID;
const cursor = CURSOR_SUBJECT_ID;
const roma = ROMA_SUBJECT_ID;
const PROACTIVE_CONSOLIDATION_PROJECT_ERROR =
  'project_id is required for proactive consolidation; never default to AISTROYKA';

type LocalAgentDescriptor = {
  purpose?: string;
  allowedTools?: string[];
  capabilities?: string[];
};

const LOCAL_AGENT_DETAILS: Record<string, LocalAgentDescriptor> = {
  [owner]: {
    purpose: 'Владелец рабочей области и политики доступа.',
    capabilities: ['workspace.owner', 'memory.export', 'connections.manage'],
  },
  [chatgpt]: {
    purpose: 'Стратегия, анализ, планирование и запись решений в разрешенной памяти.',
    allowedTools: [
      'memory.search',
      'memory.get',
      'context.project',
      'capture.text',
      'memory.store_decision',
      'handoff.create',
      'memory.set_status',
    ],
    capabilities: ['memory.read', 'memory.write.decision', 'memory.write.summary'],
  },
  [cursor]: {
    purpose: 'Инженерный контекст, repository/project state и handoff без доступа к личным данным.',
    allowedTools: [
      'memory.search',
      'memory.get',
      'context.project',
      'handoff.create',
      'memory.set_status',
    ],
    capabilities: ['memory.read.project', 'session.write', 'handoff.write'],
  },
  [roma]: {
    purpose:
      'Аудит, QA и findings по явно разрешенным проектам без наследования owner-прав.',
    allowedTools: [
      'memory.search',
      'memory.get',
      'context.project',
      'capture.text',
      'handoff.create',
      'memory.set_status',
    ],
    capabilities: ['memory.read.project', 'memory.write.findings', 'qa.read', 'handoff.write'],
  },
};

function seedAuthz(subjectId: string): AuthzContext {
  const isOwner = subjectId === owner;
  return {
    subjectId,
    workspaceId: seedWorkspace,
    isOwner,
    entries: [
      ...buildProductionAgentAclEntries(),
      {
        subjectId: roma,
        effect: 'allow',
        resourceType: 'memory',
        projectId: aistroykaProject,
        actions: ['read', 'write'],
        sensitivityMax: 'internal',
      },
      {
        subjectId: roma,
        effect: 'allow',
        resourceType: 'project',
        projectId: aistroykaProject,
        actions: ['read'],
        sensitivityMax: 'internal',
      },
      {
        subjectId: roma,
        effect: 'allow',
        resourceType: 'project_state',
        projectId: aistroykaProject,
        actions: ['read'],
        sensitivityMax: 'internal',
      },
      {
        subjectId: roma,
        effect: 'allow',
        resourceType: 'handoff',
        projectId: aistroykaProject,
        actions: ['read', 'write'],
        sensitivityMax: 'internal',
      },
    ],
  };
}

function resolveSeedActor(
  subjectId: string | null | undefined,
): {
  id: string;
  externalKey?: string;
  displayName?: string;
  kind?: string;
} | null {
  if (!subjectId) return null;
  return (
    resolveLocalSubject({
      subjectId,
      workspaceId: seedWorkspace,
    }) ?? { id: subjectId }
  );
}

function formatAclScope(entry: AclEntry): string {
  const actions = entry.actions.length > 0 ? entry.actions.join('+') : 'all';
  const sensitivity = entry.sensitivityMax ?? 'all';
  const project = entry.projectId ?? 'workspace';
  return `${entry.resourceType}.${actions}@${project}<=${sensitivity}`;
}

function buildLocalAgentRow(subjectId: string) {
  const actor = resolveSeedActor(subjectId);
  const authz = seedAuthz(subjectId);
  const details = LOCAL_AGENT_DETAILS[subjectId];
  const rights = authz.isOwner
    ? [
        {
          effect: 'allow',
          resourceType: '*',
          projectId: null,
          actions: ['read', 'write'],
          sensitivityMax: null,
          source: 'workspace_owner',
        },
      ]
    : authz.entries
        .filter((entry) => entry.subjectId === subjectId)
        .map((entry) => ({
          effect: entry.effect,
          resourceType: entry.resourceType,
          projectId: entry.projectId,
          actions: entry.actions,
          sensitivityMax: entry.sensitivityMax,
          source: 'acl',
        }));
  const scopes = authz.isOwner
    ? ['workspace.owner', 'memory.export', 'connections.manage']
    : authz.entries
        .filter((entry) => entry.subjectId === subjectId && entry.effect === 'allow')
        .map(formatAclScope);

  return {
    subjectId,
    externalKey: actor?.externalKey ?? null,
    displayName: actor?.displayName ?? subjectId,
    kind: actor?.kind ?? 'unknown',
    isOwner: authz.isOwner,
    purpose: details?.purpose ?? null,
    allowedTools: details?.allowedTools ?? null,
    scopes,
    capabilities:
      authz.isOwner
        ? (LOCAL_AGENT_DETAILS[owner]?.capabilities ?? scopes)
        : (details?.capabilities ?? scopes),
    rights,
  };
}

const appleTransferredSources = [
  'companion_app',
  'share_extension',
  'document_picker',
  'photo_library',
] as const;

type AppleTransferredSource = (typeof appleTransferredSources)[number];

const APPLE_TRANSFERRED_SOURCES = new Set<AppleTransferredSource>(appleTransferredSources);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pickString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) {
      return value;
    }
  }
  return null;
}

function pickBoolean(...values: unknown[]): boolean | null {
  for (const value of values) {
    if (typeof value === 'boolean') {
      return value;
    }
  }
  return null;
}

function stripMemorySourceContent(payload: Record<string, unknown>): Record<string, unknown> {
  if (!('content' in payload)) {
    return payload;
  }
  const { content: _content, ...rest } = payload;
  return rest;
}

function buildLocalMemoryDetail(store: MemoryStore, memory: MemoryRecord) {
  const metadata = memory.metadata ?? {};
  const sourceEvent = memory.sourceEventId ? store.events.get(memory.sourceEventId) ?? null : null;
  const sourcePayload =
    sourceEvent && isRecord(sourceEvent.payload) ? stripMemorySourceContent(sourceEvent.payload) : null;
  const metadataSource = isRecord(metadata.source) ? metadata.source : null;
  const source =
    sourceEvent && sourcePayload
      ? {
          sourceEventId: sourceEvent.id,
          provider: sourceEvent.provider,
          eventType: sourceEvent.eventType,
          observedAt: sourceEvent.observedAt,
          recordedAt: sourceEvent.recordedAt,
          payload: sourcePayload,
        }
      : metadataSource;
  const metadataProvenance = isRecord(metadata.provenance) ? metadata.provenance : null;
  const payloadProvenance =
    sourcePayload && isRecord(sourcePayload.provenance) ? sourcePayload.provenance : null;
  const provenance =
    metadataProvenance || payloadProvenance
      ? {
          ...(payloadProvenance ?? {}),
          ...(metadataProvenance ?? {}),
        }
      : undefined;
  const evidence =
    Array.isArray(metadata.evidence) && metadata.evidence.length > 0
      ? metadata.evidence
      : sourceEvent
        ? [
            {
              sourceEventId: sourceEvent.id,
              evidenceSpan: { kind: 'local_source_event' },
            },
          ]
        : undefined;
  return {
    id: memory.id,
    title: memory.title,
    content: memory.content,
    status: memory.status,
    sensitivity: memory.sensitivity,
    memoryType: memory.memoryType,
    projectId: memory.projectId,
    workspaceId: memory.workspaceId,
    recordedAt: memory.recordedAt,
    observedAt: memory.observedAt,
    validFrom: memory.validFrom,
    validTo: memory.validTo,
    sourceEventId: memory.sourceEventId,
    createdBySubject: memory.createdBySubject,
    supersededBy: memory.supersededBy,
    importance: memory.importance,
    confidence: memory.confidence,
    schemaVersion: memory.schemaVersion,
    source,
    evidence,
    provenance,
    metadata,
  };
}

type MemoryDetailLike = {
  id: string;
  title: string;
  status: string;
  sensitivity: string;
  memoryType?: string | null;
  projectId?: string | null;
  workspaceId?: string | null;
  observedAt?: string | null;
  recordedAt: string;
  sourceEventId?: string | null;
  source?: Record<string, unknown> | null;
};

function extractAppleTransferredKind(source: Record<string, unknown> | null): string | null {
  const eventType = pickString(source?.eventType, isRecord(source?.payload) ? source.payload.event_type : null);
  if (!eventType) return null;
  const match = /^apple\.(text|file|photo|video|url)\.captured$/i.exec(eventType);
  return match?.[1]?.toLowerCase() ?? null;
}

function extractAppleTransferredObject(memory: MemoryDetailLike) {
  const source = isRecord(memory.source) ? memory.source : null;
  if (pickString(source?.provider) !== 'apple') {
    return null;
  }
  const payload = source && isRecord(source.payload) ? source.payload : null;
  const payloadMetadata = payload && isRecord(payload.metadata) ? payload.metadata : null;
  const payloadProvenance = payload && isRecord(payload.provenance) ? payload.provenance : null;
  const transferredSource = pickString(payloadProvenance?.source, payloadMetadata?.source);
  if (
    !transferredSource ||
    !APPLE_TRANSFERRED_SOURCES.has(transferredSource as AppleTransferredSource)
  ) {
    return null;
  }
  const projectId = pickString(memory.projectId);
  const workspaceId = pickString(memory.workspaceId);
  const kind = extractAppleTransferredKind(source);
  if (!projectId || !workspaceId || !kind) {
    return null;
  }
  const identifiersRecord = payloadMetadata && isRecord(payloadMetadata.identifiers) ? payloadMetadata.identifiers : null;
  return appleCompanionTransferredObjectSchema.parse({
    id: memory.id,
    workspace_id: workspaceId,
    project_id: projectId,
    title: memory.title,
    status: memory.status,
    kind,
    source: transferredSource,
    sensitivity: memory.sensitivity,
    memory_type: pickString(memory.memoryType),
    source_event_id: pickString(memory.sourceEventId),
    device_id: pickString(payloadProvenance?.device_id, payloadMetadata?.deviceId),
    connection_id: pickString(payloadMetadata?.connectionId),
    item_id: pickString(payloadMetadata?.itemId),
    filename: pickString(payload?.filename),
    canonical_reference: pickString(payloadProvenance?.canonical_reference),
    observed_at: pickString(memory.observedAt, source?.observedAt),
    recorded_at: memory.recordedAt,
    delete_local_after_ack:
      pickBoolean(payloadProvenance?.delete_local_after_ack, payloadMetadata?.deleteLocalAfterAck) ??
      false,
    identifiers: {
      local_identifier: pickString(
        identifiersRecord?.local_identifier,
        identifiersRecord?.localIdentifier,
        payloadProvenance?.local_identifier,
      ) ?? undefined,
      cloud_identifier: pickString(
        identifiersRecord?.cloud_identifier,
        identifiersRecord?.cloudIdentifier,
        payloadProvenance?.cloud_identifier,
      ) ?? undefined,
      provider_item_identifier: pickString(
        identifiersRecord?.provider_item_identifier,
        identifiersRecord?.providerItemIdentifier,
        payloadProvenance?.provider_item_identifier,
      ) ?? undefined,
    },
  });
}

function auditProjectId(entry: {
  afterState?: Record<string, unknown> | null;
  beforeState?: Record<string, unknown> | null;
}) {
  const afterProjectId = entry.afterState?.projectId;
  if (typeof afterProjectId === 'string') return afterProjectId;
  const beforeProjectId = entry.beforeState?.projectId;
  return typeof beforeProjectId === 'string' ? beforeProjectId : null;
}

function isForbiddenError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /forbidden|42501|unauthorized/i.test(message);
}

function isNotFoundError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /not found|P0002/i.test(message);
}

function missingProjectResponse(c: { json: (body: { error: string }, status: 400) => Response }) {
  return c.json({ error: 'project_id is required for this write' }, 400);
}

function missingProjectReadResponse(c: { json: (body: { error: string }, status: 400) => Response }) {
  return c.json({ error: 'project_id is required for this read' }, 400);
}

function missingProjectExportResponse(c: {
  json: (body: { error: string }, status: 400) => Response;
}) {
  return c.json(
    { error: 'project_id is required for export; never default to AISTROYKA' },
    400,
  );
}

function missingAgenticProjectResponse(c: {
  json: (body: { error: string }, status: 400) => Response;
}) {
  return c.json(
    {
      error:
        'project_id is required for bounded agentic retrieval; never default to AISTROYKA',
    },
    400,
  );
}

function missingGraphProjectResponse(c: {
  json: (body: { error: string }, status: 400) => Response;
}) {
  return c.json(
    {
      error:
        'project_id is required for graph retrieval; never default to AISTROYKA',
    },
    400,
  );
}

type GraphHybridHit = HybridHitLike & {
  graphScore: number;
  hybridScore: number;
  fusedScore: number;
  evidenceRefs: string[];
};

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

function graphMemoryId(value: Record<string, unknown>): string | null {
  return typeof value.id === 'string' && value.id.trim() ? value.id : null;
}

function normalizeProjectId(value: string): string {
  return value.trim().toLowerCase();
}

function sameProjectId(left: string, right: string): boolean {
  return normalizeProjectId(left) === normalizeProjectId(right);
}

function fuseLiveGraphSearch(input: {
  projectId: string;
  hybridHits: HybridHitLike[];
  graph: Awaited<ReturnType<SupabaseMemoryGateway['graphRetrieve']>>;
  recordedAfter?: string;
  recordedBefore?: string;
}): GraphHybridHit[] {
  if (!sameProjectId(input.graph.projectId, input.projectId)) {
    throw new Error('graph retrieval project mismatch');
  }

  const hybridByMemory = new Map<string, HybridHitLike>();
  const hybridForFusion = input.hybridHits.flatMap((hit) => {
    const memoryProjectId =
      'projectId' in hit.memory && typeof hit.memory.projectId === 'string'
        ? hit.memory.projectId
        : 'project_id' in hit.memory && typeof hit.memory.project_id === 'string'
          ? hit.memory.project_id
          : null;
    if (memoryProjectId && !sameProjectId(memoryProjectId, input.projectId)) {
      throw new Error('hybrid search project mismatch');
    }
    const memoryId = hit.memory.id ? String(hit.memory.id) : '';
    if (!memoryId) return [];
    hybridByMemory.set(memoryId, hit);
    return [{ memoryId, score: Number(hit.score), reason: hit.reason ?? 'hybrid rrf' }];
  });

  const stableIdByEntityId = new Map<string, string>();
  for (const rawNode of input.graph.nodes) {
    const node = isRecord(rawNode) ? rawNode : {};
    if (typeof node.id === 'string' && typeof node.stableId === 'string') {
      stableIdByEntityId.set(node.id, node.stableId);
    }
  }

  const graphByMemory = new Map<string, Record<string, unknown>>();
  const graphForFusion = input.graph.memories.flatMap((rawMemory) => {
    const memory = isRecord(rawMemory) ? rawMemory : {};
    const memoryId = graphMemoryId(memory);
    if (!memoryId) return [];
    if (
      !inRecordedWindow(
        typeof memory.recordedAt === 'string' ? memory.recordedAt : null,
        {
          recordedAfter: input.recordedAfter,
          recordedBefore: input.recordedBefore,
        },
      )
    ) {
      return [];
    }
    graphByMemory.set(memoryId, memory);
    const entityIds = asStringArray(memory.entityIds);
    return [
      {
        memoryId,
        stableId:
          entityIds.map((id) => stableIdByEntityId.get(id)).find(Boolean) ??
          `memory:${memoryId}`,
        graphScore:
          typeof memory.graphScore === 'number' ? memory.graphScore : 0,
        evidenceRefs: asStringArray(memory.evidenceRefs),
      },
    ];
  });

  return fuseGraphHybridHits({
    projectId: input.projectId,
    hybridHits: hybridForFusion,
    graphHits: graphForFusion,
  })
    .slice(0, 50)
    .flatMap((fused) => {
      const hybrid = hybridByMemory.get(fused.memoryId);
      const graphMemory = graphByMemory.get(fused.memoryId);
      if (!hybrid && !graphMemory) return [];
      const memory = hybrid?.memory ?? {
        id: fused.memoryId,
        title:
          typeof graphMemory?.title === 'string' ? graphMemory.title : 'untitled',
        content:
          typeof graphMemory?.contentSnippet === 'string'
            ? graphMemory.contentSnippet
            : '',
        status:
          typeof graphMemory?.status === 'string' ? graphMemory.status : 'active',
        memoryType:
          typeof graphMemory?.memoryType === 'string'
            ? graphMemory.memoryType
            : null,
        projectId: input.projectId,
      };
      return [
        {
          ...(hybrid ?? { memory, score: fused.fusedScore }),
          memory,
          score: fused.fusedScore,
          reason: fused.reason,
          graphScore: fused.graphScore,
          hybridScore: fused.hybridScore,
          fusedScore: fused.fusedScore,
          evidenceRefs: fused.evidenceRefs,
        },
      ];
    });
}

function missingPersonalizationProjectResponse(c: {
  json: (body: { error: string }, status: 400) => Response;
}) {
  return c.json(
    {
      error:
        'project_id is required for personalized importance; never default to AISTROYKA',
    },
    400,
  );
}

async function resolveProjectIdForWrite(input: {
  gateway: SupabaseMemoryGateway | null;
  subjectId: string;
  workspaceId: string;
  projectRef: string;
}): Promise<{ projectId: string | null; error: 'not_found' | 'ambiguous' | null }> {
  const trimmed = input.projectRef.trim();
  if (!trimmed) {
    return { projectId: null, error: 'not_found' };
  }
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(trimmed)) {
    return { projectId: trimmed, error: null };
  }
  if (!input.gateway) {
    const slugHit = PROJECT_ID_BY_SLUG[trimmed.toLowerCase()];
    return {
      projectId: slugHit ?? null,
      error: slugHit ? null : 'not_found',
    };
  }
  const resolved = await input.gateway.resolveProjectRef({
    subjectId: input.subjectId,
    workspaceId: input.workspaceId,
    projectRef: trimmed,
  });
  if (!resolved.projectId) {
    return {
      projectId: null,
      error: resolved.matchCount > 1 ? 'ambiguous' : 'not_found',
    };
  }
  return { projectId: resolved.projectId, error: null };
}

async function maybeEmbedCapturedMemory(
  gateway: SupabaseMemoryGateway,
  input: {
    subjectId: string;
    title: string;
    text: string;
    captureResult: {
      process?: { memoryId?: string | null } | null;
      [key: string]: unknown;
    };
  },
) {
  const memoryId = input.captureResult.process?.memoryId;
  if (!memoryId) return null;
  try {
    const embedded = await embedMemoryText(input.title, input.text);
    if (embedded.vector.length === 0) return null;
    return gateway.setMemoryEmbedding({
      subjectId: input.subjectId,
      memoryId,
      embedding: embedded.vector,
      engine: embedded.engine,
    });
  } catch (err) {
    const strict =
      (process.env.MEMORY_OS_EMBED_STRICT ?? '').trim() === '1' ||
      (process.env.MEMORY_OS_EMBED_STRICT ?? '').trim().toLowerCase() === 'true';
    if (strict) throw err;
    // Capture must succeed even if embedding persistence fails (non-strict).
    return null;
  }
}

const defaultSdkConnectorRegistry = createConnectorRegistry([
  appleBridgeConnector,
  githubConnector,
  gmailConnector,
  googleDriveConnector,
  googleCalendarConnector,
]);

const connectorDisplayNames: Record<string, string> = {
  apple: 'Apple companion',
  github: 'GitHub',
  gmail: 'Gmail (stub)',
  'google-drive': 'Google Drive',
  'google-calendar': 'Google Calendar',
};

function buildLocalConnectorCatalog(connectorRegistry: ConnectorRegistry) {
  return connectorRegistry.list().map((manifest) => ({
    id: manifest.id,
    version: manifest.version,
    displayName: connectorDisplayNames[manifest.id] ?? manifest.id,
    authType: manifest.auth,
    capabilities: manifest.capabilities,
    supports: manifest.supports,
    storageModes: manifest.storage_modes,
  }));
}

type ConnectionLike = {
  id: string;
  connectorId: string;
  displayName?: string;
  status?: string;
  scopes?: string[];
  lastSyncAt?: string | null;
  lastError?: string | null;
  vaultRef?: string | null;
  workspaceId?: string;
  metadata?: Record<string, unknown>;
};

function collectionDisplayName(collection: ConnectorCollection): string {
  const fullName = collection.metadata?.full_name;
  return typeof fullName === 'string' && fullName.trim().length > 0
    ? fullName
    : (collection.title ?? collection.name);
}

function resolveCollectionProjectId(
  metadata: Record<string, unknown> | undefined,
  collectionId: string | undefined,
): string | null {
  const normalized = normalizeConnectionMetadata(metadata);
  if (!collectionId) return null;
  return normalized.collections?.project_bindings?.[collectionId] ?? null;
}

function resolveRecordProjectId(
  metadata: Record<string, unknown> | undefined,
  record: {
    externalObject: { collectionId?: string };
    envelope: { scope?: { project_id?: string } };
  },
): string | null {
  const boundProjectId = resolveCollectionProjectId(metadata, record.externalObject.collectionId);
  if (boundProjectId) return boundProjectId;
  return typeof record.envelope.scope?.project_id === 'string'
    ? record.envelope.scope.project_id
    : null;
}

function resolveOwnerSubjectId(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const explicit = env.MEMORY_OS_OWNER_SUBJECT_ID?.trim();
  return explicit && explicit.length > 0 ? explicit : owner;
}

function resolveOwnerWorkspaceId(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const explicit = env.MEMORY_OS_WORKSPACE_ID?.trim();
  return explicit && explicit.length > 0 ? explicit : seedWorkspace;
}

const GITHUB_WEBHOOK_RECENT_DELIVERY_LIMIT = 50;

type GitHubWebhookRouteMode = 'manual' | 'app';

type GitHubWebhookCursorState = {
  deliveryId?: string | null;
  recentDeliveryIds: string[];
};

function parseGitHubWebhookCursorState(cursor: SyncCursor | null): GitHubWebhookCursorState {
  const recentDeliveryIds = Array.isArray(cursor?.opaque?.recentDeliveryIds)
    ? cursor?.opaque?.recentDeliveryIds.filter(
        (value): value is string => typeof value === 'string' && value.trim().length > 0,
      )
    : [];
  return {
    deliveryId:
      typeof cursor?.opaque?.deliveryId === 'string' ? cursor.opaque.deliveryId : null,
    recentDeliveryIds,
  };
}

function hasSeenGitHubWebhookDelivery(
  cursor: SyncCursor | null,
  deliveryId: string | null,
): boolean {
  if (!deliveryId) return false;
  const parsed = parseGitHubWebhookCursorState(cursor);
  return parsed.deliveryId === deliveryId || parsed.recentDeliveryIds.includes(deliveryId);
}

function buildGitHubWebhookCursorPayload(input: {
  previousCursor: SyncCursor | null;
  deliveryId: string | null;
  event: string;
  action: string;
  receivedAt: string;
  routeMode: GitHubWebhookRouteMode;
  repository?: GitHubRepositoryRecord;
  installationId?: number | null;
}): Record<string, unknown> {
  const previous = parseGitHubWebhookCursorState(input.previousCursor);
  const recentDeliveryIds = input.deliveryId
    ? [input.deliveryId, ...previous.recentDeliveryIds.filter((value) => value !== input.deliveryId)].slice(
        0,
        GITHUB_WEBHOOK_RECENT_DELIVERY_LIMIT,
      )
    : previous.recentDeliveryIds.slice(0, GITHUB_WEBHOOK_RECENT_DELIVERY_LIMIT);
  return {
    deliveryId: input.deliveryId,
    recentDeliveryIds,
    event: input.event,
    action: input.action,
    receivedAt: input.receivedAt,
    routeMode: input.routeMode,
    installationId: input.installationId ?? null,
    repositoryId: input.repository?.id != null ? String(input.repository.id) : null,
    repositoryFullName: input.repository?.full_name ?? null,
  };
}

function isConnectionSyncSuppressed(connection: ConnectionLike): boolean {
  return connection.status === 'revoked' || connection.status === 'disabled';
}

function tagGitHubAppCollection(
  collection: ConnectorCollection,
  source: 'github_app_installation' | 'github_app_installation_repositories',
  addedAt = new Date().toISOString(),
): ConnectorCollection {
  return {
    ...collection,
    metadata: {
      ...(collection.metadata ?? {}),
      added_via: source,
      added_at: addedAt,
      repository_id: collection.external_id ?? null,
    },
  };
}

function mergeConnectionCollections(input: {
  current: ConnectorCollection[];
  added?: ConnectorCollection[];
  removedIds?: Set<string>;
}): ConnectorCollection[] {
  const removedIds = input.removedIds ?? new Set<string>();
  const merged = new Map<string, ConnectorCollection>();
  for (const collection of input.current) {
    if (!removedIds.has(collection.id)) {
      merged.set(collection.id, collection);
    }
  }
  for (const collection of input.added ?? []) {
    merged.set(collection.id, collection);
  }
  return Array.from(merged.values());
}

function selectedGitHubRepositoriesFromCollections(collections: ConnectorCollection[]) {
  return collections.flatMap((collection) => {
    const numericId = Number.parseInt(collection.external_id ?? '', 10);
    if (!Number.isFinite(numericId)) return [];
    const fullName =
      typeof collection.metadata?.full_name === 'string' && collection.metadata.full_name.trim().length > 0
        ? collection.metadata.full_name
        : collection.id;
    return [
      {
        id: numericId,
        name: collection.name,
        full_name: fullName,
        html_url: collection.url,
        default_branch: collection.default_branch ?? null,
        private: collection.metadata?.private === true,
        archived: collection.metadata?.archived === true,
      },
    ];
  });
}

function buildGitHubAppMetadata(input: {
  metadata: Record<string, unknown> | undefined;
  installationId: number | null;
  repositorySelection: 'all' | 'selected' | null;
  account: ReturnType<typeof resolveGitHubWebhookInstallationAccount>;
  collections: ConnectorCollection[];
  receivedAt: string;
  deliveryId: string | null;
  event: string;
  action: string;
  bindInstallation?: boolean;
  revokedAt?: string | null;
  suspendedAt?: string | null;
}): NonNullable<ReturnType<typeof githubAppConnectionMetadata>> {
  const current = githubAppConnectionMetadata(input.metadata) ?? {
    selected_repository_ids: [],
    selected_repositories: [],
  };
  const selectedRepositories = selectedGitHubRepositoriesFromCollections(input.collections);
  return {
    ...current,
    installation_id: input.installationId ?? current.installation_id,
    repository_selection: input.repositorySelection ?? current.repository_selection,
    account:
      input.account && typeof input.account.id === 'number' && typeof input.account.login === 'string'
        ? {
            id: input.account.id,
            login: input.account.login,
            type: input.account.type,
            html_url: input.account.html_url,
          }
        : current.account,
    selected_repository_ids: selectedRepositories.map((repository) => repository.id),
    selected_repositories: selectedRepositories,
    binding: {
      ...current.binding,
      target_account_id: current.binding?.target_account_id ?? input.account?.id,
      target_account_login: current.binding?.target_account_login ?? input.account?.login,
      bound_at: input.bindInstallation ? input.receivedAt : current.binding?.bound_at,
      bound_via: input.bindInstallation ? 'webhook_installation' : current.binding?.bound_via,
    },
    revoked_at: input.revokedAt === undefined ? (current.revoked_at ?? null) : input.revokedAt,
    suspended_at:
      input.suspendedAt === undefined ? (current.suspended_at ?? null) : input.suspendedAt,
    last_delivery: input.deliveryId
      ? {
          id: input.deliveryId,
          event: input.event,
          action: input.action,
          received_at: input.receivedAt,
        }
      : current.last_delivery,
  };
}

function withGitHubAppMetadata(input: {
  metadata: Record<string, unknown> | undefined;
  githubApp: NonNullable<ReturnType<typeof githubAppConnectionMetadata>>;
}): Record<string, unknown> {
  return {
    ...normalizeConnectionMetadata(input.metadata),
    github_app: input.githubApp,
  };
}

function isGitHubRepositorySelectedForRoute(input: {
  connection: ConnectionLike;
  payload: GitHubWebhookPayload;
  routeMode: GitHubWebhookRouteMode;
}): boolean {
  const collection = resolveGitHubWebhookRepositoryCollection(input.payload);
  if (!collection) return true;
  if (connectionCollectionExclusionSet(input.connection.metadata).has(collection.id)) return false;
  if (input.routeMode === 'manual') return true;
  const selectedIds = new Set(connectionCollectionItems(input.connection.metadata).map((item) => item.id));
  if (selectedIds.size === 0) return false;
  return selectedIds.has(collection.id);
}

async function resolveGitHubAppConnection(input: {
  gateway: SupabaseMemoryGateway;
  subjectId: string;
  payload: GitHubWebhookPayload;
}): Promise<{
  connection: ConnectionLike;
  bindInstallation: boolean;
}> {
  const installationId = resolveGitHubWebhookInstallationId(input.payload);
  if (installationId == null) {
    throw new Error('connection_id_required');
  }
  const workspaceId = resolveOwnerWorkspaceId();
  const connections = (await input.gateway.listConnections(input.subjectId, workspaceId)).filter(
    (connection) => connection.connectorId === 'github',
  );
  const exactMatches = connections.filter(
    (connection) => githubAppInstallationId(connection.metadata) === installationId,
  );
  if (exactMatches.length === 1) {
    return { connection: exactMatches[0], bindInstallation: false };
  }
  if (exactMatches.length > 1) {
    throw new Error('ambiguous_installation_binding');
  }
  const account = resolveGitHubWebhookInstallationAccount(input.payload);
  const pendingMatches = connections.filter((connection) => {
    const githubApp = githubAppConnectionMetadata(connection.metadata);
    if (githubApp?.installation_id != null) return false;
    if (
      account?.id != null &&
      githubApp?.binding?.target_account_id != null &&
      githubApp.binding.target_account_id === account.id
    ) {
      return true;
    }
    const targetLogin = githubApp?.binding?.target_account_login?.trim().toLowerCase();
    return Boolean(targetLogin && account?.login?.trim().toLowerCase() === targetLogin);
  });
  if (pendingMatches.length === 1) {
    return { connection: pendingMatches[0], bindInstallation: true };
  }
  if (pendingMatches.length > 1) {
    throw new Error('ambiguous_installation_binding');
  }
  throw new Error('connection_not_bound');
}

function tagWebhookCollection(
  collection: ConnectorCollection,
  addedAt = new Date().toISOString(),
): ConnectorCollection {
  return {
    ...collection,
    metadata: {
      ...(collection.metadata ?? {}),
      added_via: 'webhook',
      added_at: addedAt,
    },
  };
}

async function refreshAndSeedDiscoveredConnectionProjects(
  gateway: SupabaseMemoryGateway,
  subjectId: string,
  workspaceId: string,
  item: ConnectionLike,
  collections: ConnectorCollection[],
): Promise<ConnectionLike> {
  const refreshed = await gateway.refreshConnectionCollections({
    subjectId,
    connectionId: item.id,
    items: collections,
  });
  const excludedIds = connectionCollectionExclusionSet(refreshed.metadata);
  const projectBindings: Record<string, string> = {};
  for (const collection of connectionCollectionItems(refreshed.metadata)) {
    if (excludedIds.has(collection.id)) continue;
    const project = await gateway.upsertProjectFromConnector({
      subjectId,
      workspaceId,
      provider: item.connectorId,
      connectionId: item.id,
      collectionId: collection.id,
      externalId: collection.external_id ?? null,
      name: collectionDisplayName(collection),
      url: collection.url ?? null,
      description: collection.description ?? null,
      defaultBranch: collection.default_branch ?? null,
      metadata: collection.metadata,
    });
    projectBindings[collection.id] = project.projectId;
  }

  if (Object.keys(projectBindings).length === 0) {
    return gateway.getConnection(subjectId, refreshed.id);
  }

  await gateway.mergeConnectionProjectBindings({
    subjectId,
    connectionId: item.id,
    projectBindings,
  });
  return gateway.getConnection(subjectId, item.id);
}

async function upsertAndSeedConnectionCollection(
  gateway: SupabaseMemoryGateway,
  subjectId: string,
  workspaceId: string,
  item: ConnectionLike,
  collection: ConnectorCollection,
): Promise<ConnectionLike> {
  await gateway.upsertConnectionCollectionItem({
    subjectId,
    connectionId: item.id,
    item: collection,
  });
  const refreshed = await gateway.getConnection(subjectId, item.id);
  if (connectionCollectionExclusionSet(refreshed.metadata).has(collection.id)) {
    return refreshed;
  }

  const project = await gateway.upsertProjectFromConnector({
    subjectId,
    workspaceId,
    provider: item.connectorId,
    connectionId: item.id,
    collectionId: collection.id,
    externalId: collection.external_id ?? null,
    name: collectionDisplayName(collection),
    url: collection.url ?? null,
    description: collection.description ?? null,
    defaultBranch: collection.default_branch ?? null,
    metadata: collection.metadata,
  });
  await gateway.upsertConnectionCollectionItem({
    subjectId,
    connectionId: item.id,
    item: collection,
    projectBindings: { [collection.id]: project.projectId },
  });
  return gateway.getConnection(subjectId, item.id);
}

async function persistGitHubAppConnectionState(input: {
  gateway: SupabaseMemoryGateway;
  subjectId: string;
  connection: ConnectionLike;
  collections: ConnectorCollection[];
  installationId: number | null;
  repositorySelection: 'all' | 'selected' | null;
  account: ReturnType<typeof resolveGitHubWebhookInstallationAccount>;
  deliveryId: string | null;
  receivedAt: string;
  event: string;
  action: string;
  bindInstallation?: boolean;
  revokedAt?: string | null;
  suspendedAt?: string | null;
  nextStatus?: 'connected' | 'disabled' | 'revoked' | null;
}) {
  await input.gateway.setConnectionMetadata({
    subjectId: input.subjectId,
    connectionId: input.connection.id,
    metadata: withGitHubAppMetadata({
      metadata: input.connection.metadata,
      githubApp: buildGitHubAppMetadata({
        metadata: input.connection.metadata,
        installationId: input.installationId,
        repositorySelection: input.repositorySelection,
        account: input.account,
        collections: input.collections,
        deliveryId: input.deliveryId,
        receivedAt: input.receivedAt,
        event: input.event,
        action: input.action,
        bindInstallation: input.bindInstallation,
        revokedAt: input.revokedAt,
        suspendedAt: input.suspendedAt,
      }),
    }),
  });
  if (input.nextStatus) {
    await input.gateway.setConnectionStatus({
      subjectId: input.subjectId,
      connectionId: input.connection.id,
      status: input.nextStatus,
      lastError: null,
    });
  }
  return input.gateway.getConnection(input.subjectId, input.connection.id);
}

async function processGitHubWebhookForConnection(input: {
  gateway: SupabaseMemoryGateway;
  subjectId: string;
  connection: ConnectionLike;
  routeMode: GitHubWebhookRouteMode;
  payload: GitHubWebhookPayload;
  event: string;
  action: string;
  deliveryId: string | null;
  previousCursor: SyncCursor | null;
  receivedAt: string;
  bindInstallation?: boolean;
}): Promise<{
  connection: ConnectionLike;
  projectId: string | null;
  enqueued: number;
  note: string;
}> {
  if (
    input.event !== 'installation' &&
    input.event !== 'installation_repositories' &&
    isConnectionSyncSuppressed(input.connection)
  ) {
    return {
      connection: input.connection,
      projectId: null,
      enqueued: 0,
      note: `github ${input.event} acknowledged for ${input.connection.status} connection; sync skipped`,
    };
  }

  const installationId = resolveGitHubWebhookInstallationId(input.payload);
  const account = resolveGitHubWebhookInstallationAccount(input.payload);
  const repositorySelection = resolveGitHubWebhookRepositorySelection(input.payload);

  switch (input.event) {
    case 'ping':
      return {
        connection: input.connection,
        projectId: null,
        enqueued: 0,
        note: 'github webhook ping acknowledged',
      };
    case 'installation': {
      const action = input.payload.action ?? 'updated';
      if (action === 'deleted') {
        const updatedConnection = await persistGitHubAppConnectionState({
          gateway: input.gateway,
          subjectId: input.subjectId,
          connection: input.connection,
          collections: connectionCollectionItems(input.connection.metadata),
          installationId,
          repositorySelection,
          account,
          deliveryId: input.deliveryId,
          receivedAt: input.receivedAt,
          event: input.event,
          action: input.action,
          bindInstallation: input.bindInstallation,
          revokedAt: input.receivedAt,
          nextStatus: 'revoked',
        });
        return {
          connection: updatedConnection,
          projectId: null,
          enqueued: 0,
          note: 'github app installation revoked; connector sync stopped',
        };
      }

      if (action === 'suspend') {
        const updatedConnection = await persistGitHubAppConnectionState({
          gateway: input.gateway,
          subjectId: input.subjectId,
          connection: input.connection,
          collections: connectionCollectionItems(input.connection.metadata),
          installationId,
          repositorySelection,
          account,
          deliveryId: input.deliveryId,
          receivedAt: input.receivedAt,
          event: input.event,
          action: input.action,
          bindInstallation: input.bindInstallation,
          suspendedAt: input.payload.installation?.suspended_at ?? input.receivedAt,
          nextStatus: 'disabled',
        });
        return {
          connection: updatedConnection,
          projectId: null,
          enqueued: 0,
          note: 'github app installation suspended; connector sync stopped',
        };
      }

      let updatedConnection = input.connection;
      if (
        repositorySelection === 'selected' &&
        Array.isArray(input.payload.repositories) &&
        input.payload.repositories.length > 0
      ) {
        updatedConnection = await refreshAndSeedDiscoveredConnectionProjects(
          input.gateway,
          input.subjectId,
          input.connection.workspaceId ?? seedWorkspace,
          input.connection,
          resolveGitHubWebhookRepositoryCollections(input.payload.repositories).map((collection) =>
            tagGitHubAppCollection(collection, 'github_app_installation', input.receivedAt),
          ),
        );
      }
      updatedConnection = await persistGitHubAppConnectionState({
        gateway: input.gateway,
        subjectId: input.subjectId,
        connection: updatedConnection,
        collections: connectionCollectionItems(updatedConnection.metadata),
        installationId,
        repositorySelection,
        account,
        deliveryId: input.deliveryId,
        receivedAt: input.receivedAt,
        event: input.event,
        action: input.action,
        bindInstallation: input.bindInstallation,
        revokedAt: null,
        suspendedAt: null,
        nextStatus: action === 'created' || action === 'new_permissions_accepted' || action === 'unsuspend'
          ? 'connected'
          : null,
      });
      const selectedCollections = selectedConnectionCollections(updatedConnection.metadata);
      const shouldEnqueue = repositorySelection === 'selected' && selectedCollections.length > 0;
      if (!shouldEnqueue || isConnectionSyncSuppressed(updatedConnection)) {
        return {
          connection: updatedConnection,
          projectId: null,
          enqueued: 0,
          note:
            repositorySelection === 'all'
              ? 'github app installation bound without implicit repository indexing'
              : 'github app installation metadata updated without selected repository sync',
        };
      }
      const sync = await input.gateway.enqueueConnectorSync({
        subjectId: input.subjectId,
        workspaceId: updatedConnection.workspaceId ?? seedWorkspace,
        connectionId: updatedConnection.id,
      });
      return {
        connection: updatedConnection,
        projectId: null,
        enqueued: sync.count ?? 0,
        note: 'github app installation bound and connector sync enqueued for selected repositories',
      };
    }
    case 'installation_repositories': {
      const currentCollections = connectionCollectionItems(input.connection.metadata);
      const nextCollections =
        repositorySelection === 'selected'
          ? mergeConnectionCollections({
              current: currentCollections,
              added: resolveGitHubWebhookRepositoryCollections(
                input.payload.repositories_added,
              ).map((collection) =>
                tagGitHubAppCollection(
                  collection,
                  'github_app_installation_repositories',
                  input.receivedAt,
                ),
              ),
              removedIds: new Set(
                resolveGitHubWebhookRepositoryCollections(input.payload.repositories_removed).map(
                  (collection) => collection.id,
                ),
              ),
            })
          : currentCollections;
      let updatedConnection = input.connection;
      if (repositorySelection === 'selected') {
        updatedConnection = await refreshAndSeedDiscoveredConnectionProjects(
          input.gateway,
          input.subjectId,
          input.connection.workspaceId ?? seedWorkspace,
          input.connection,
          nextCollections,
        );
      }
      updatedConnection = await persistGitHubAppConnectionState({
        gateway: input.gateway,
        subjectId: input.subjectId,
        connection: updatedConnection,
        collections:
          repositorySelection === 'selected'
            ? nextCollections
            : connectionCollectionItems(updatedConnection.metadata),
        installationId,
        repositorySelection,
        account,
        deliveryId: input.deliveryId,
        receivedAt: input.receivedAt,
        event: input.event,
        action: input.action,
        bindInstallation: input.bindInstallation,
        revokedAt: null,
      });
      if (
        input.payload.action === 'added' &&
        repositorySelection === 'selected' &&
        !isConnectionSyncSuppressed(updatedConnection)
      ) {
        const sync = await input.gateway.enqueueConnectorSync({
          subjectId: input.subjectId,
          workspaceId: updatedConnection.workspaceId ?? seedWorkspace,
          connectionId: updatedConnection.id,
        });
        return {
          connection: updatedConnection,
          projectId: null,
          enqueued: sync.count ?? 0,
          note: 'github app repository selection updated and connector sync enqueued',
        };
      }
      return {
        connection: updatedConnection,
        projectId: null,
        enqueued: 0,
        note: 'github app repository selection updated',
      };
    }
    case 'push': {
      if (!isGitHubRepositorySelectedForRoute(input)) {
        return {
          connection: input.connection,
          projectId: null,
          enqueued: 0,
          note:
            input.routeMode === 'app'
              ? 'github push acknowledged outside selected repositories; sync skipped'
              : 'github push acknowledged for excluded repository; sync enqueue skipped',
        };
      }
      const sync = await input.gateway.enqueueConnectorSync({
        subjectId: input.subjectId,
        workspaceId: input.connection.workspaceId ?? seedWorkspace,
        connectionId: input.connection.id,
      });
      return {
        connection: input.connection,
        projectId: null,
        enqueued: sync.count ?? 0,
        note: 'connector sync enqueued from github push',
      };
    }
    case 'public':
    case 'repository': {
      const shouldSeedRepository =
        input.event === 'public' ||
        input.payload.action === 'created' ||
        input.payload.action === 'publicized';
      if (!shouldSeedRepository) {
        return {
          connection: input.connection,
          projectId: null,
          enqueued: 0,
          note: input.payload.action
            ? `github repository.${input.payload.action} ignored`
            : 'github repository webhook ignored',
        };
      }
      const collection = resolveGitHubWebhookRepositoryCollection(input.payload);
      if (!collection) {
        throw new Error('repository_payload_required');
      }
      if (
        input.routeMode === 'app' &&
        !isGitHubRepositorySelectedForRoute(input)
      ) {
        return {
          connection: input.connection,
          projectId: null,
          enqueued: 0,
          note: 'repository acknowledged outside selected repositories; project upsert skipped',
        };
      }
      const taggedCollection =
        input.routeMode === 'app'
          ? tagGitHubAppCollection(collection, 'github_app_installation_repositories', input.receivedAt)
          : tagWebhookCollection(collection, input.receivedAt);
      const updatedConnection = await upsertAndSeedConnectionCollection(
        input.gateway,
        input.subjectId,
        input.connection.workspaceId ?? seedWorkspace,
        input.connection,
        taggedCollection,
      );
      const projectId = resolveCollectionProjectId(updatedConnection.metadata, taggedCollection.id);
      if (!projectId || isConnectionSyncSuppressed(updatedConnection)) {
        return {
          connection: updatedConnection,
          projectId,
          enqueued: 0,
          note: 'repository recorded but excluded from project seeding and sync enqueue',
        };
      }
      const sync = await input.gateway.enqueueConnectorSync({
        subjectId: input.subjectId,
        workspaceId: updatedConnection.workspaceId ?? seedWorkspace,
        connectionId: updatedConnection.id,
      });
      return {
        connection: updatedConnection,
        projectId,
        enqueued: sync.count ?? 0,
        note: 'repository project upserted and connector sync enqueued',
      };
    }
    default: {
      if (!isGitHubRepositorySelectedForRoute(input) || isConnectionSyncSuppressed(input.connection)) {
        return {
          connection: input.connection,
          projectId: null,
          enqueued: 0,
          note: `github ${input.event} acknowledged without connector action`,
        };
      }
      const sync = await input.gateway.enqueueConnectorSync({
        subjectId: input.subjectId,
        workspaceId: input.connection.workspaceId ?? seedWorkspace,
        connectionId: input.connection.id,
      });
      return {
        connection: input.connection,
        projectId: null,
        enqueued: sync.count ?? 0,
        note: `connector sync enqueued from github ${input.event}`,
      };
    }
  }
}

async function discoverAndSeedConnectionProjects(
  gateway: SupabaseMemoryGateway,
  subjectId: string,
  workspaceId: string,
  item: ConnectionLike,
  connector: RegisteredConnector<any>,
): Promise<ConnectionLike> {
  if (typeof connector.lifecycle.discover !== 'function') {
    return item;
  }

  const baseConnection =
    item.metadata === undefined ? await gateway.getConnection(subjectId, item.id) : item;

  const vault = createConfiguredVaultStore({ gateway });
  const discovered = await runConnectorDiscover({
    connector,
    context: {
      account: {
        connectionId: baseConnection.id,
        connectorId: baseConnection.connectorId,
        displayName: baseConnection.displayName ?? baseConnection.connectorId,
        vaultRef: baseConnection.vaultRef ?? undefined,
        scopes: baseConnection.scopes ?? [],
        metadata: baseConnection.metadata,
      },
      workspaceId,
      vault,
    },
  });

  if (!discovered) return item;
  return refreshAndSeedDiscoveredConnectionProjects(
    gateway,
    subjectId,
    workspaceId,
    baseConnection,
    discovered.collections,
  );
}

function toSyncCursor(
  row:
    | {
        stream: string;
        cursor: Record<string, unknown>;
        schemaVersion: string;
        updatedAt: string;
      }
    | null,
): SyncCursor | null {
  if (!row) return null;
  return {
    stream: row.stream,
    opaque: row.cursor,
    schemaVersion: row.schemaVersion,
    updatedAt: row.updatedAt,
  };
}

function describeDerivedHealth(connection: ConnectionLike) {
  switch (connection.status) {
    case 'revoked':
      return {
        status: 'revoked' as const,
        note: 'Connection access was revoked and will no longer enqueue sync jobs.',
        checks: [
          {
            name: 'connection_status',
            status: 'fail' as const,
            detail: 'Connector account status is revoked.',
          },
        ],
      };
    case 'disabled':
      return {
        status: 'disabled' as const,
        note: 'Connector is disabled for this workspace.',
        checks: [
          {
            name: 'connection_status',
            status: 'warn' as const,
            detail: 'Connector account status is disabled.',
          },
        ],
      };
    case 'reauth_required':
      return {
        status: 'reauth_required' as const,
        note: connection.lastError ?? 'OAuth reconnect is required before the next sync.',
        checks: [
          {
            name: 'connection_status',
            status: 'fail' as const,
            detail: connection.lastError ?? 'Connector account status is reauth_required.',
          },
        ],
      };
    case 'degraded':
      return {
        status: 'degraded' as const,
        note: connection.lastError ?? 'Connector is degraded because the last sync failed.',
        checks: [
          {
            name: 'connection_status',
            status: 'warn' as const,
            detail: connection.lastError ?? 'Connector account status is degraded.',
          },
        ],
      };
    default:
      return {
        status: 'healthy' as const,
        note: connection.vaultRef
          ? 'Connector account is connected and has a vault reference.'
          : 'Connector account is connected.',
        checks: [
          {
            name: 'connection_status',
            status: 'pass' as const,
            detail: 'Connector account status is connected.',
          },
        ],
      };
  }
}

async function buildConnectionHealth(
  gateway: SupabaseMemoryGateway | null,
  subjectId: string,
  connection: ConnectionLike,
  connectorRegistry: ConnectorRegistry,
) {
  const derived = describeDerivedHealth(connection);
  if (!gateway) {
    return {
      connectionId: connection.id,
      connectorId: connection.connectorId,
      status: derived.status,
      note: derived.note,
      vaultRef: connection.vaultRef ?? undefined,
      checkedAt: new Date().toISOString(),
      checks: derived.checks,
    };
  }
  if (connection.status === 'revoked' || connection.status === 'disabled') {
    return {
      connectionId: connection.id,
      connectorId: connection.connectorId,
      status: derived.status,
      note: derived.note,
      vaultRef: connection.vaultRef ?? undefined,
      checkedAt: new Date().toISOString(),
      checks: derived.checks,
    };
  }
  const connector = connectorRegistry.get(connection.connectorId);
  if (!connector) {
    return {
      connectionId: connection.id,
      connectorId: connection.connectorId,
      status: derived.status,
      note: derived.note,
      vaultRef: connection.vaultRef ?? undefined,
      checkedAt: new Date().toISOString(),
      checks: derived.checks,
    };
  }
  const vault = createConfiguredVaultStore({ gateway });
  return (
    (await runConnectorHealthcheck({
      connector,
      context: {
        account: {
          connectionId: connection.id,
          connectorId: connection.connectorId,
          displayName: connection.displayName,
          vaultRef: connection.vaultRef ?? undefined,
          scopes: connection.scopes ?? [],
        },
        workspaceId: connection.workspaceId ?? seedWorkspace,
        vault,
      },
    })) ?? {
      connectionId: connection.id,
      connectorId: connection.connectorId,
      status: derived.status,
      note: derived.note,
      vaultRef: connection.vaultRef ?? undefined,
      checkedAt: new Date().toISOString(),
      checks: derived.checks,
    }
  );
}

async function ingestSdkConnectorDelta(
  gateway: SupabaseMemoryGateway,
  subjectId: string,
  workspaceId: string,
  item: ConnectionLike,
  connector: RegisteredConnector<any>,
) {
  const syncedConnection = await discoverAndSeedConnectionProjects(
    gateway,
    subjectId,
    workspaceId,
    item,
    connector,
  );
  const stream = connector.manifest.default_stream ?? connector.manifest.id;
  const vault = createConfiguredVaultStore({ gateway });
  const cursor = toSyncCursor(
    await gateway.getConnectorCursor({
      subjectId,
      accountId: syncedConnection.id,
      stream,
    }),
  );
  const syncRun = await runConnectorSync({
    connector,
    context: {
      account: {
        connectionId: syncedConnection.id,
        connectorId: syncedConnection.connectorId,
        displayName: syncedConnection.displayName ?? syncedConnection.connectorId,
        vaultRef: syncedConnection.vaultRef ?? undefined,
        scopes: syncedConnection.scopes ?? [],
        metadata: syncedConnection.metadata,
      },
      workspaceId,
      vault,
      cursor,
    },
  });
  let captured = 0;
  let tombstoned = 0;
  let skippedWithoutProject = 0;
  for (const record of syncRun.records) {
    const projectId = resolveRecordProjectId(syncedConnection.metadata, record);
    if (record.externalObject.deleted) {
      await gateway.tombstoneConnectorObject({
        subjectId,
        workspaceId,
        projectId,
        provider: record.externalObject.provider,
        accountId: record.externalObject.accountId,
        externalId: record.externalObject.externalId,
        eventType: record.envelope.event_type,
        observedAt: record.envelope.observed_at,
        idempotencyKey: record.envelope.idempotency_key,
        reason:
          typeof record.externalObject.permissionsSnapshot.reason === 'string'
            ? record.externalObject.permissionsSnapshot.reason
            : String(record.envelope.provenance.changeState ?? 'connector object removed'),
        provenance: record.envelope.provenance,
        metadata: record.externalObject.metadata,
      });
      tombstoned += 1;
      continue;
    }
    if (!projectId) {
      skippedWithoutProject += 1;
      continue;
    }
    const captureResult = await gateway.captureConnectorRecord({
      subjectId,
      workspaceId,
      projectId,
      provider: record.externalObject.provider,
      accountId: record.externalObject.accountId,
      externalId: record.externalObject.externalId,
      externalVersion: record.externalObject.externalVersion ?? null,
      eventType: record.envelope.event_type,
      title: record.capture.title,
      text: record.capture.text,
      idempotencyKey: record.envelope.idempotency_key,
      sensitivity: record.envelope.scope.sensitivity,
      storageMode: record.envelope.scope.storage_mode,
      observedAt: record.envelope.observed_at,
      filename: record.capture.filename,
      mimeType: record.capture.mimeType,
      canonicalReference: record.externalObject.canonicalReference,
      provenance: record.envelope.provenance,
      metadata: record.externalObject.metadata,
      processNow: true,
    });
    await maybeEmbedCapturedMemory(gateway, {
      subjectId,
      title: record.capture.title,
      text: record.capture.text,
      captureResult,
    });
    captured += 1;
  }
  if (syncRun.nextCursor) {
    await gateway.upsertConnectorCursor({
      subjectId,
      accountId: syncedConnection.id,
      stream: syncRun.nextCursor.stream,
      cursor: syncRun.nextCursor.opaque,
      schemaVersion: syncRun.nextCursor.schemaVersion,
    });
  }
  return {
    captured,
    pullMode: syncRun.page.pullMode ?? 'stub',
    note: [
      syncRun.page.note ?? `${syncRun.manifest.id} connector sync completed`,
      tombstoned > 0 ? `tombstoned ${tombstoned}` : null,
      skippedWithoutProject > 0 ? `skipped ${skippedWithoutProject} without project binding` : null,
    ]
      .filter((value): value is string => Boolean(value))
      .join('; '),
  };
}

function resolveCorsOrigins(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const configured = env.MEMORY_OS_CORS_ORIGINS?.split(',')
    .map((v) => v.trim())
    .filter(Boolean);
  if (configured && configured.length > 0) return configured;
  return ['http://localhost:5173', 'http://127.0.0.1:5173'];
}

export function createApp(options?: {
  store?: MemoryStore;
  gateway?: SupabaseMemoryGateway | null;
  connectorRegistry?: ConnectorRegistry;
}) {
  const store = options?.store ?? createSeededStore();
  const gateway = options?.gateway ?? null;
  const connectorRegistry = options?.connectorRegistry ?? defaultSdkConnectorRegistry;
  const mcp = createMcpHandlers({
    store,
    gateway,
    profile: process.env.MEMORY_OS_MCP_PROFILE,
    connectorRegistry,
  });
  const app = new Hono<{ Variables: ApiVariables }>();

  app.use(
    '*',
    cors({
      origin: resolveCorsOrigins(),
      allowHeaders: [
        'Content-Type',
        'x-subject-id',
        'x-actor-key',
        'x-client-id',
        'x-auth-user-id',
        'x-memory-os-api-secret',
        'x-request-id',
        'Authorization',
      ],
      exposeHeaders: ['x-request-id'],
    }),
  );

  app.use('*', withRequestId);

  app.use('*', async (c, next) => {
    const headerSubject = c.req.header('x-subject-id');
    const actorKey = c.req.header('x-actor-key');
    const clientId = c.req.header('x-client-id');
    const authUserId = c.req.header('x-auth-user-id');
    c.set('store', store);
    c.set('gateway', gateway);

    let subjectId: string = owner;
    let actorMeta: ApiVariables['actor'] = {
      id: owner,
      externalKey: 'owner',
      displayName: 'Sasha',
      kind: 'user',
    };

    if (gateway && (headerSubject || actorKey || clientId || authUserId)) {
      try {
        const resolved = await gateway.resolveSubject({
          workspaceId: seedWorkspace,
          subjectId: headerSubject,
          actorKey,
          clientId,
          authUserId,
        });
        subjectId = resolved.id;
        actorMeta = {
          id: resolved.id,
          externalKey: resolved.externalKey,
          displayName: resolved.displayName,
          kind: resolved.kind,
        };
      } catch {
        const local = resolveLocalSubject({
          subjectId: headerSubject,
          actorKey,
          clientId,
        });
        if (local) {
          subjectId = local.id;
          actorMeta = local;
        } else if (headerSubject) {
          subjectId = headerSubject;
          actorMeta = { id: headerSubject };
        }
      }
    } else {
      const local = resolveLocalSubject({
        subjectId: headerSubject,
        actorKey,
        clientId,
      });
      if (local) {
        subjectId = local.id;
        actorMeta = local;
      } else if (headerSubject) {
        subjectId = headerSubject;
        actorMeta = { id: headerSubject };
      }
    }

    c.set('actor', actorMeta);
    c.set('authz', seedAuthz(subjectId));
    await next();
  });

  app.get('/health', (c) =>
    c.json({
      ok: true,
      service: 'memory-api',
      backend: gateway ? 'supabase' : 'memory-store',
      embedEngine: (process.env.MEMORY_OS_EMBED_ENGINE ?? 'stub').trim() || 'stub',
      vaultBackend:
        (process.env.MEMORY_OS_VAULT_BACKEND ?? '').trim() ||
        (process.env.MEMORY_OS_SUPABASE_URL ? 'supabase' : 'local'),
      connectorPullMode:
        (process.env.MEMORY_OS_CONNECTOR_PULL_MODE ?? 'auto').trim() || 'auto',
      mcp: '/mcp',
      mcpProfile: mcp.profile,
      requestId: c.get('requestId'),
    }),
  );

  // Remote MCP Streamable HTTP (ChatGPT mode A when host reachable).
  // Auth outside local/test. POST returns application/json JSON-RPC responses.
  app.use('/mcp', requireHttpApiSecret);
  app.get('/mcp/health', (c) =>
    c.json({
      ok: true,
      service: 'memory-os-mcp',
      backend: mcp.backend,
      profile: mcp.profile,
      transport: 'streamable-http',
    }),
  );
  // Stateless JSON-only: no long-lived GET SSE stream on /mcp.
  app.get('/mcp', (c) => {
    c.header('Allow', 'POST');
    return c.json({ error: 'method_not_allowed', allow: ['POST'] }, 405);
  });
  app.post('/mcp', async (c) => {
    let msg: JsonRpcReq;
    try {
      msg = (await c.req.json()) as JsonRpcReq;
    } catch {
      return c.json(
        {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        },
        400,
      );
    }
    const result = await handleMcpJsonRpc(mcp, msg);
    if (result === null) return c.body(null, 204);
    return c.json(result);
  });

  // Owner/cron ops — require HTTP API secret outside local/test (see httpAuth.ts).
  app.use('/v1/consolidation/*', requireHttpApiSecret);
  app.use('/v1/connections/sync', requireHttpApiSecret);
  app.use('/v1/connections/*/resync', requireHttpApiSecret);
  app.use('/v1/connections/*/github/reconcile', requireHttpApiSecret);
  app.use('/v1/governance/*', requireHttpApiSecret);
  app.use('/v1/routing/*', requireHttpApiSecret);
  app.use('/v1/jobs', requireHttpApiSecret);
  app.use('/v1/jobs/dead-letter-stale', requireHttpApiSecret);
  app.use('/v1/jobs/*/replay', requireHttpApiSecret);
  app.use('/v1/outbox/*', requireHttpApiSecret);
  app.use('/v1/memories/embed-missing', requireHttpApiSecret);
  app.use('/v1/roma/qa-findings', requireHttpApiSecret);
  app.use('/v1/roma/project-health/schedules', requireHttpApiSecret);
  app.use('/v1/export/*', requireHttpApiSecret);
  app.use('/v1/privacy/*', requireHttpApiSecret);
  app.use('/v1/learning/*', requireHttpApiSecret);
  app.use('/v1/workstreams/*', requireHttpApiSecret);

  app.post('/v1/webhooks/:connectorId', async (c) => {
    const connectorId = c.req.param('connectorId');
    const connector = connectorRegistry.get(connectorId);
    if (!connector) {
      return c.json({ error: 'connector_not_found' }, 404);
    }

    if (connectorId === 'google-drive') {
      const gw = c.get('gateway');
      const resourceState = c.req.header(GOOGLE_DRIVE_WATCH_RESOURCE_STATE_HEADER);
      const channelId = c.req.header(GOOGLE_DRIVE_WATCH_CHANNEL_ID_HEADER);
      const resourceId = c.req.header(GOOGLE_DRIVE_WATCH_RESOURCE_ID_HEADER);
      const resourceUri = c.req.header(GOOGLE_DRIVE_WATCH_RESOURCE_URI_HEADER);
      const messageNumber = c.req.header(GOOGLE_DRIVE_WATCH_MESSAGE_NUMBER_HEADER);
      const channelToken = c.req.header(GOOGLE_DRIVE_WATCH_CHANNEL_TOKEN_HEADER);
      const verification = verifyGoogleDriveWatchToken({
        channelToken,
      });
      if (!verification.ok) {
        return c.json({ error: 'unauthorized', reason: verification.error }, 401);
      }
      const connectionId = resolveGoogleDriveWebhookConnectionId({
        queryConnectionId: c.req.query('connection_id') ?? null,
        channelToken,
      });
      if (!connectionId) {
        return c.json({ error: 'connection_id_required' }, 400);
      }
      if (!gw) {
        return c.json(
          {
            accepted: true,
            duplicate: false,
            connectorId,
            connectionId,
            resourceState,
            enqueued: 0,
            backend: 'memory-store',
            note: 'Drive watch receiver requires supabase backend for sync enqueue',
          },
          202,
        );
      }

      const subjectId = resolveOwnerSubjectId();
      const receivedAt = new Date().toISOString();
      try {
        const connection = await gw.getConnection(subjectId, connectionId);
        if (connection.connectorId !== connectorId) {
          return c.json({ error: 'connection_connector_mismatch' }, 400);
        }
        const previousCursor = toSyncCursor(
          await gw.getConnectorCursor({
            subjectId,
            accountId: connection.id,
            stream: GOOGLE_DRIVE_WATCH_CURSOR_STREAM,
          }),
        );
        if (
          hasSeenGoogleDriveWatchMessage(previousCursor, {
            channelId,
            messageNumber,
          })
        ) {
          return c.json({
            accepted: true,
            duplicate: true,
            connectorId,
            connectionId: connection.id,
            resourceState,
            enqueued: 0,
            note: 'duplicate Drive watch message ignored',
          });
        }
        const enqueued = isConnectionSyncSuppressed(connection)
          ? { count: 0 }
          : await gw.enqueueConnectorSync({
              subjectId,
              workspaceId: connection.workspaceId ?? seedWorkspace,
              connectionId: connection.id,
            });
        await gw.upsertConnectorCursor({
          subjectId,
          accountId: connection.id,
          stream: GOOGLE_DRIVE_WATCH_CURSOR_STREAM,
          cursor: buildGoogleDriveWatchCursorPayload({
            previousCursor,
            channelId,
            resourceId,
            resourceState,
            resourceUri,
            messageNumber,
            receivedAt,
          }),
          schemaVersion: '1.0',
        });
        await gw.appendAuditEvent({
          subjectId,
          workspaceId: connection.workspaceId ?? seedWorkspace,
          action: 'connection.webhook.received',
          objectType: 'connector_webhook',
          objectId:
            typeof messageNumber === 'string' && typeof channelId === 'string'
              ? `${channelId}:${messageNumber}`
              : connection.id,
          reason: `${connectorId}.${resourceState ?? 'watch'}`,
          afterState: {
            connectionId: connection.id,
            connectorId,
            resourceState: resourceState ?? null,
            channelId: channelId ?? null,
            resourceId: resourceId ?? null,
            resourceUri: resourceUri ?? null,
            messageNumber: messageNumber ?? null,
            enqueued: enqueued.count ?? 0,
          },
        });
        return c.json(
          {
            accepted: true,
            duplicate: false,
            connectorId,
            connectionId: connection.id,
            resourceState,
            enqueued: enqueued.count ?? 0,
            note: isConnectionSyncSuppressed(connection)
              ? 'connection is revoked or disabled; Drive watch acknowledged without enqueue'
              : 'Drive watch acknowledged and connector sync enqueued',
          },
          202,
        );
      } catch (err) {
        if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
        console.error(
          JSON.stringify({
            event: 'connector_webhook_failed',
            connectorId,
            connectionId,
            resourceState,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
        return c.json({ error: 'internal_error' }, 500);
      }
    }

    if (connectorId !== 'github') {
      return c.json(
        {
          error: 'not_implemented',
          note: 'Webhook receiver currently supports GitHub and Google Drive signal-only watch ACK.',
        },
        501,
      );
    }

    const rawBody = await c.req.raw.text();
    const verification = verifyGitHubWebhookSignature({
      rawBody,
      signatureHeader: c.req.header(GITHUB_WEBHOOK_SIGNATURE_HEADER),
    });
    if (!verification.ok) {
      return c.json({ error: 'unauthorized', reason: verification.error }, 401);
    }

    let payload: GitHubWebhookPayload;
    try {
      payload = parseGitHubWebhookPayload(rawBody);
    } catch {
      return c.json({ error: 'invalid_json' }, 400);
    }

    const event = (c.req.header(GITHUB_WEBHOOK_EVENT_HEADER) ?? '').trim().toLowerCase();
    if (!event) {
      return c.json({ error: 'missing_event' }, 400);
    }

    const deliveryId = c.req.header(GITHUB_WEBHOOK_DELIVERY_HEADER)?.trim() ?? null;
    const action = describeGitHubWebhookAction({ event, payload });
    const manualConnectionId = c.req.query('connection_id') ?? payload.connection_id ?? null;
    const routeMode: GitHubWebhookRouteMode =
      manualConnectionId !== null ? 'manual' : resolveGitHubWebhookInstallationId(payload) != null ? 'app' : 'manual';
    const gw = c.get('gateway');
    if (!gw) {
      return c.json(
        {
          accepted: true,
          duplicate: false,
          connectorId,
          connectionId: manualConnectionId,
          deliveryId,
          event,
          action,
          routeMode,
          enqueued: 0,
          backend: 'memory-store',
          note: 'webhook receiver requires supabase backend for project upsert and sync enqueue',
        },
        event === 'ping' ? 200 : 202,
      );
    }

    const subjectId = resolveOwnerSubjectId();
    const receivedAt = new Date().toISOString();
    try {
      const resolved =
        routeMode === 'manual'
          ? {
              connection: await gw.getConnection(
                subjectId,
                manualConnectionId ?? (() => {
                  throw new Error('connection_id_required');
                })(),
              ),
              bindInstallation: false,
            }
          : await resolveGitHubAppConnection({
              gateway: gw,
              subjectId,
              payload,
            });
      const connection = resolved.connection;
      if (connection.connectorId !== connectorId) {
        return c.json({ error: 'connection_connector_mismatch' }, 400);
      }

      const previousCursor = toSyncCursor(
        await gw.getConnectorCursor({
          subjectId,
          accountId: connection.id,
          stream: GITHUB_WEBHOOK_CURSOR_STREAM,
        }),
      );
      if (hasSeenGitHubWebhookDelivery(previousCursor, deliveryId)) {
        return c.json({
          accepted: true,
          duplicate: true,
          connectorId,
          connectionId: connection.id,
          deliveryId,
          event,
          action,
          routeMode,
          enqueued: 0,
          note: 'duplicate delivery ignored',
        });
      }

      const processed = await processGitHubWebhookForConnection({
        gateway: gw,
        subjectId,
        connection,
        routeMode,
        payload,
        event,
        action,
        deliveryId,
        previousCursor,
        receivedAt,
        bindInstallation: resolved.bindInstallation,
      });

      await gw.upsertConnectorCursor({
        subjectId,
        accountId: connection.id,
        stream: GITHUB_WEBHOOK_CURSOR_STREAM,
        cursor: buildGitHubWebhookCursorPayload({
          previousCursor,
          deliveryId,
          event,
          action,
          receivedAt,
          routeMode,
          repository: payload.repository,
          installationId: resolveGitHubWebhookInstallationId(payload),
        }),
        schemaVersion: '1.0',
      });
      await gw.appendAuditEvent({
        subjectId,
        workspaceId: connection.workspaceId ?? seedWorkspace,
        action: 'connection.webhook.received',
        objectType: 'connector_webhook',
        objectId: deliveryId,
        reason: `${connectorId}.${action}`,
        afterState: {
          connectionId: processed.connection.id,
          connectorId,
          event,
          action,
          deliveryId,
          routeMode,
          projectId: processed.projectId,
          enqueued: processed.enqueued,
          repository: payload.repository?.full_name ?? null,
          installationId: resolveGitHubWebhookInstallationId(payload),
        },
      });

      return c.json(
        {
          accepted: true,
          duplicate: false,
          connectorId,
          connectionId: processed.connection.id,
          deliveryId,
          event,
          action,
          routeMode,
          projectId: processed.projectId,
          enqueued: processed.enqueued,
          note: processed.note,
        },
        event === 'ping' ? 200 : 202,
      );
    } catch (err) {
      if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
      if (err instanceof Error) {
        if (err.message === 'connection_id_required') {
          return c.json({ error: 'connection_id_required' }, 400);
        }
        if (err.message === 'repository_payload_required') {
          return c.json({ error: 'repository_payload_required' }, 400);
        }
        if (err.message === 'connection_not_bound') {
          return c.json({ error: 'connection_not_bound' }, 404);
        }
        if (err.message === 'ambiguous_installation_binding') {
          return c.json({ error: 'ambiguous_installation_binding' }, 409);
        }
      }
      console.error(
        JSON.stringify({
          event: 'connector_webhook_failed',
          connectorId,
          connectionId: manualConnectionId,
          deliveryId,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      return c.json({ error: 'internal_error' }, 500);
    }
  });

  app.get('/v1/me', (c) => {
    const authz = c.get('authz');
    const actor = c.get('actor');
    return c.json({
      subjectId: authz.subjectId,
      workspaceId: authz.workspaceId,
      isOwner: authz.isOwner,
      actor,
    });
  });

  app.get('/v1/agents/rights', async (c) => {
    const authz = c.get('authz');
    const actor = c.get('actor');
    const workspaceId = c.req.query('workspace_id') ?? seedWorkspace;
    const gw = c.get('gateway');
    if (gw) {
      try {
        const matrix = await gw.getAgentRights({
          subjectId: authz.subjectId,
          workspaceId,
        });
        return c.json(matrix);
      } catch (err) {
        if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
        return c.json({ error: (err as Error).message }, 500);
      }
    }
    return c.json({
      currentActor: {
        subjectId: authz.subjectId,
        isOwner: authz.isOwner,
        actor,
      },
      actors: [owner, chatgpt, cursor, roma].map(buildLocalAgentRow),
      backend: 'memory-store',
    });
  });

  app.get('/v1/audit', async (c) => {
    const authz = c.get('authz');
    const workspaceId = c.req.query('workspace_id') ?? seedWorkspace;
    const projectId = c.req.query('project_id') ?? null;
    const limit = Number(c.req.query('limit') ?? '50');
    const gw = c.get('gateway');
    if (gw) {
      try {
        const result = await gw.listAudit({
          subjectId: authz.subjectId,
          workspaceId,
          limit: Number.isFinite(limit) ? limit : 50,
        });
        const events =
          projectId === null
            ? result.events
            : result.events.filter((event) => {
                const afterProjectId =
                  typeof event.afterState?.projectId === 'string'
                    ? event.afterState.projectId
                    : null;
                const beforeProjectId =
                  typeof event.beforeState?.projectId === 'string'
                    ? event.beforeState.projectId
                    : null;
                return afterProjectId === projectId || beforeProjectId === projectId;
              });
        return c.json({ ...result, events });
      } catch (err) {
        if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
        return c.json({ error: (err as Error).message }, 500);
      }
    }
    const events = c
      .get('store')
      .listAudit(workspaceId, Number.isFinite(limit) ? limit : 50)
      .filter((entry) => projectId === null || auditProjectId(entry) === projectId)
      .map((entry) => ({
        ...entry,
        actor: resolveSeedActor(entry.actorSubjectId),
      }));
    return c.json({ events, backend: 'memory-store' });
  });

  app.get('/v1/governance/overview', async (c) => {
    const authz = c.get('authz');
    if (!authz.isOwner) return c.json({ error: 'forbidden' }, 403);
    const workspaceId = c.req.query('workspace_id')?.trim();
    if (!workspaceId) return c.json({ error: 'workspace_id is required' }, 400);
    const projectId = c.req.query('project_id')?.trim() || null;
    const gw = c.get('gateway');
    if (!gw) {
      return c.json({
        workspaceId,
        projectId,
        generatedAt: new Date().toISOString(),
        freshness: {
          status: 'unknown',
          newestRecordedAt: null,
          latestMemoryAt: null,
          latestSourceEventAt: null,
          latestConnectorSyncAt: null,
          slaSeconds: 86_400,
        },
        projects: { total: 0, withState: 0 },
        memories: { total: 0, candidate: 0, disputed: 0 },
        routing: { unclassified: 0 },
        connections: { total: 0, needsAttention: 0, revoked: 0 },
        jobs: { queued: 0, running: 0, failed: 0, deadLetter: 0 },
        outbox: { pending: 0 },
        backend: 'memory-store',
      });
    }
    try {
      const result = await gw.controlCenterOverview({
        subjectId: authz.subjectId,
        workspaceId,
        projectId,
      });
      return c.json({ ...(result as Record<string, unknown>), backend: 'supabase' });
    } catch (err) {
      if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
      if (isNotFoundError(err)) return c.json({ error: 'project_not_found' }, 404);
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  app.get('/v1/routing/unclassified', async (c) => {
    const authz = c.get('authz');
    if (!authz.isOwner) return c.json({ error: 'forbidden' }, 403);
    const workspaceId = c.req.query('workspace_id')?.trim();
    if (!workspaceId) return c.json({ error: 'workspace_id is required' }, 400);
    const limitRaw = Number(c.req.query('limit') ?? '50');
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 200) : 50;
    const gw = c.get('gateway');
    if (!gw) return c.json({ count: 0, items: [], backend: 'memory-store' });
    try {
      const result = await gw.listUnclassifiedMemories({
        subjectId: authz.subjectId,
        workspaceId,
        limit,
      });
      return c.json({ ...(result as Record<string, unknown>), backend: 'supabase' });
    } catch (err) {
      if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  app.post('/v1/routing/:memoryId/correct', async (c) => {
    const authz = c.get('authz');
    if (!authz.isOwner) return c.json({ error: 'forbidden' }, 403);
    const body = routingCorrectionRequestSchema.parse(await c.req.json().catch(() => ({})));
    const gw = c.get('gateway');
    if (!gw) return c.json({ error: 'supabase gateway required' }, 501);
    try {
      const result = await gw.applyProjectRoutingCorrection({
        subjectId: authz.subjectId,
        memoryId: c.req.param('memoryId'),
        correctedProjectId: body.corrected_project_id,
        classification: body.classification,
        reason: body.reason,
        sourceEvidence: body.source_evidence,
      });
      return c.json({ ...(result as Record<string, unknown>), corrected: true });
    } catch (err) {
      if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
      if (isNotFoundError(err)) return c.json({ error: 'memory_not_found' }, 404);
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  app.get('/v1/connectors', async (c) => {
    const authz = c.get('authz');
    const gw = c.get('gateway');
    if (!gw) {
      return c.json({
        connectors: buildLocalConnectorCatalog(connectorRegistry),
        backend: 'memory-store',
      });
    }
    try {
      const connectors = await gw.listConnectors(authz.subjectId);
      return c.json({ connectors });
    } catch (err) {
      if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  app.get('/v1/connections', async (c) => {
    const authz = c.get('authz');
    const workspaceId = c.req.query('workspace_id') ?? seedWorkspace;
    const gw = c.get('gateway');
    if (!gw) {
      return c.json({
        connections: [
          {
            id: '88888888-8888-4888-8888-888888888801',
            connectorId: 'github',
            displayName: 'AISTROYKA repos',
            status: 'connected',
            scopes: ['repositories.read'],
            metadata: {
              collections: {
                selection_mode: 'all',
                excluded_ids: [],
                items: [
                  {
                    id: 'aistroyka/core',
                    kind: 'repository',
                    name: 'core',
                    title: 'aistroyka/core',
                    url: 'https://github.com/aistroyka/core',
                    description: 'Основной продуктовый репозиторий AISTROYKA.',
                    default_branch: 'main',
                  },
                  {
                    id: 'sasha-memory-os/platform',
                    kind: 'repository',
                    name: 'platform',
                    title: 'sasha-memory-os/platform',
                    url: 'https://github.com/sasha-memory-os/platform',
                    description: 'Пилотная монорепа Sasha Memory OS.',
                    default_branch: 'main',
                  },
                ],
              },
            },
          },
        ],
      });
    }
    try {
      const connections = await gw.listConnections(authz.subjectId, workspaceId);
      return c.json({ connections });
    } catch (err) {
      if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  app.get('/v1/connections/:id/health', async (c) => {
    const connectionId = c.req.param('id');
    const authz = c.get('authz');
    const gw = c.get('gateway');
    if (!gw) {
      return c.json({
        connectionId,
        connectorId: 'github',
        status: 'healthy',
        note: 'Local preview uses synthetic connector health.',
        checkedAt: new Date().toISOString(),
        checks: [
          {
            name: 'preview_mode',
            status: 'pass',
            detail: 'Local preview connection health is synthetic.',
          },
        ],
        backend: 'memory-store',
      });
    }
    try {
      const connection = await gw.getConnection(authz.subjectId, connectionId);
      const health = await buildConnectionHealth(
        gw,
        authz.subjectId,
        connection,
        connectorRegistry,
      );
      return c.json(health);
    } catch (err) {
      if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  app.post('/v1/connections/:id/discover', async (c) => {
    const connectionId = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as {
      workspace_id?: string;
      actor_subject_id?: string;
    };
    const authz = c.get('authz');
    const actorSubjectId = body.actor_subject_id ?? authz.subjectId;
    if (!authz.isOwner && authz.subjectId !== actorSubjectId) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const gw = c.get('gateway');
    if (!gw) {
      return c.json({
        connectionId,
        collections: selectedConnectionCollections({
          collections: {
            selection_mode: 'all',
            excluded_ids: [],
            items: [
              {
                id: 'aistroyka/core',
                kind: 'repository',
                name: 'core',
                title: 'aistroyka/core',
                url: 'https://github.com/aistroyka/core',
                description: 'Основной продуктовый репозиторий AISTROYKA.',
                default_branch: 'main',
                metadata: {},
              },
              {
                id: 'sasha-memory-os/platform',
                kind: 'repository',
                name: 'platform',
                title: 'sasha-memory-os/platform',
                url: 'https://github.com/sasha-memory-os/platform',
                description: 'Пилотная монорепа Sasha Memory OS.',
                default_branch: 'main',
                metadata: {},
              },
            ],
          },
        }),
        backend: 'memory-store',
      });
    }
    try {
      const connection = await gw.getConnection(actorSubjectId, connectionId);
      const connector = connectorRegistry.get(connection.connectorId);
      if (!connector || typeof connector.lifecycle.discover !== 'function') {
        return c.json({
          connectionId,
          collections: [],
          note: 'connector does not support discover',
        });
      }
      const updated = await discoverAndSeedConnectionProjects(
        gw,
        actorSubjectId,
        connection.workspaceId,
        connection,
        connector,
      );
      return c.json({
        connectionId,
        collections: selectedConnectionCollections(updated.metadata),
        metadata: updated.metadata ?? {},
      });
    } catch (err) {
      if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  app.post('/v1/connections/sync', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      workspace_id?: string;
      connection_id?: string;
      actor_subject_id?: string;
      complete_now?: boolean;
    };
    const authz = c.get('authz');
    const workspaceId = body.workspace_id ?? seedWorkspace;
    const actorSubjectId = body.actor_subject_id ?? authz.subjectId;
    if (!authz.isOwner && authz.subjectId !== actorSubjectId) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const gw = c.get('gateway');
    if (!gw) {
      c.get('store').createAuditEvent({
        workspaceId,
        actorSubjectId: actorSubjectId,
        action: 'connection.sync.requested',
        objectType: 'connector_sync',
        reason: 'connector sync requested in memory-store mode',
        afterState: {
          connectionId: body.connection_id ?? null,
          count: 0,
        },
      });
      return c.json({
        count: 0,
        enqueued: [],
        completed: [],
        backend: 'memory-store',
        note: 'connector sync requires supabase backend',
      });
    }
    try {
      const result = await gw.enqueueConnectorSync({
        subjectId: actorSubjectId,
        workspaceId,
        connectionId: body.connection_id ?? null,
      });
      const completed: Array<Record<string, unknown>> = [];
      let captured = 0;
      if (body.complete_now !== false) {
        for (const item of result.enqueued ?? []) {
          if (!item.jobId) continue;
          try {
            const sdkConnector = connectorRegistry.get(item.connectorId);
            let pullMode = 'none';
            let note = 'unsupported connector';
            if (sdkConnector) {
              const ingested = await ingestSdkConnectorDelta(
                gw,
                actorSubjectId,
                workspaceId,
                {
                  id: item.connectionId,
                  connectorId: item.connectorId,
                  displayName: item.displayName,
                  vaultRef: item.vaultRef,
                },
                sdkConnector,
              );
              captured += ingested.captured;
              pullMode = ingested.pullMode;
              note = ingested.note;
            }
            const outcome = resolveConnectorSyncOutcome({ pullMode, note });
            completed.push({
              ...(await gw.completeConnectorSync({
                subjectId: actorSubjectId,
                jobId: item.jobId,
                status: outcome.status,
                error: outcome.error,
              })),
              pullMode,
              note,
            });
          } catch (err) {
            completed.push(
              await gw.completeConnectorSync({
                subjectId: actorSubjectId,
                jobId: item.jobId,
                status: 'failed',
                error: (err as Error).message,
              }),
            );
          }
        }
      }
      await gw.appendAuditEvent({
        subjectId: actorSubjectId,
        workspaceId,
        action: 'connection.sync.requested',
        objectType: 'connector_sync',
        reason: body.connection_id
          ? `connector sync requested for ${body.connection_id}`
          : 'connector sync requested',
        afterState: {
          connectionId: body.connection_id ?? null,
          enqueued: result.count ?? 0,
          completed: completed.length,
          captured,
        },
      });
      return c.json({ ...result, completed, captured }, 202);
    } catch (err) {
      if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  app.post('/v1/connections/:id/revoke', async (c) => {
    const connectionId = c.req.param('id');
    const body = revokeConnectionSchema.parse(await c.req.json().catch(() => ({})));
    const authz = c.get('authz');
    if (!authz.isOwner && authz.subjectId !== body.actor_subject_id) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const gw = c.get('gateway');
    if (!gw) {
      return c.json({
        id: connectionId,
        connectorId: 'github',
        status: 'revoked',
        revoked: true,
        backend: 'memory-store',
      });
    }
    try {
      const connection = await gw.getConnection(body.actor_subject_id, connectionId);
      const connector = connectorRegistry.get(connection.connectorId);
      const vault = createConfiguredVaultStore({ gateway: gw });
      if (connector) {
        await connector.lifecycle.revoke?.({
          account: {
            connectionId: connection.id,
            connectorId: connection.connectorId,
            displayName: connection.displayName,
            vaultRef: connection.vaultRef ?? undefined,
            scopes: connection.scopes ?? [],
          },
          workspaceId: connection.workspaceId,
          vault,
        });
      } else if (connection.vaultRef) {
        await vault.delete(connection.vaultRef);
      }
      const updated = await gw.setConnectionStatus({
        subjectId: body.actor_subject_id,
        connectionId,
        status: 'revoked',
        lastError: null,
      });
      return c.json({ ...updated, revoked: true });
    } catch (err) {
      if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  app.post('/v1/connections/:id/resync', async (c) => {
    const connectionId = c.req.param('id');
    const body = resyncConnectionSchema.parse(await c.req.json().catch(() => ({})));
    const authz = c.get('authz');
    if (!authz.isOwner && authz.subjectId !== body.actor_subject_id) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const gw = c.get('gateway');
    if (!gw) {
      return c.json(
        {
          connectionId,
          clearedCursorCount: 0,
          backend: 'memory-store',
          note: 'connector resync requires supabase backend',
        },
        501,
      );
    }
    try {
      const connection = await gw.getConnection(body.actor_subject_id, connectionId);
      const result = await gw.resyncConnector({
        subjectId: body.actor_subject_id,
        workspaceId: connection.workspaceId,
        connectionId,
      });
      return c.json({ ...result, resync: true }, 202);
    } catch (err) {
      if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  app.post('/v1/connections/:id/github/reconcile', async (c) => {
    const connectionId = c.req.param('id');
    const body = githubAppReconcileRequestSchema.parse(await c.req.json().catch(() => ({})));
    const authz = c.get('authz');
    if (!authz.isOwner && authz.subjectId !== body.actor_subject_id) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const gw = c.get('gateway');
    if (!gw) {
      return c.json(
        {
          connectionId,
          reconciled: false,
          recoveredDeliveries: 0,
          backend: 'memory-store',
          note: 'github app reconcile requires supabase backend',
        },
        501,
      );
    }

    const appId = process.env.MEMORY_OS_GITHUB_APP_ID?.trim();
    const privateKey = process.env.MEMORY_OS_GITHUB_APP_PRIVATE_KEY?.trim();
    if (!appId || !privateKey) {
      return c.json({ error: 'github_app_credentials_missing' }, 501);
    }

    try {
      let connection: ConnectionLike = await gw.getConnection(body.actor_subject_id, connectionId);
      if (connection.connectorId !== 'github') {
        return c.json({ error: 'connection_connector_mismatch' }, 400);
      }
      const installationId = githubAppInstallationId(connection.metadata);
      if (installationId == null) {
        return c.json({ error: 'installation_id_required' }, 400);
      }

      const previousCursor = toSyncCursor(
        await gw.getConnectorCursor({
          subjectId: body.actor_subject_id,
          accountId: connection.id,
          stream: GITHUB_WEBHOOK_CURSOR_STREAM,
        }),
      );
      const reconcile = await reconcileGitHubAppWebhookDeliveries({
        appId,
        privateKey,
        installationId,
        selectedRepositoryIds:
          githubAppConnectionMetadata(connection.metadata)?.selected_repository_ids ?? [],
        seenDeliveryIds: parseGitHubWebhookCursorState(previousCursor).recentDeliveryIds,
        maxDeliveries: body.max_deliveries ?? 25,
        apiBase: process.env.MEMORY_OS_GITHUB_API_BASE,
      });

      let recoveredDeliveries = 0;
      let recoveredSyncs = 0;
      const replayedDeliveryIds: string[] = [];

      for (const delivery of reconcile.deliveries) {
        const replayCursor = toSyncCursor(
          await gw.getConnectorCursor({
            subjectId: body.actor_subject_id,
            accountId: connection.id,
            stream: GITHUB_WEBHOOK_CURSOR_STREAM,
          }),
        );
        if (hasSeenGitHubWebhookDelivery(replayCursor, delivery.guid)) {
          continue;
        }
        const payload =
          delivery.request?.payload && typeof delivery.request.payload === 'object'
            ? (delivery.request.payload as GitHubWebhookPayload)
            : null;
        if (!payload) continue;
        const deliveryAction = describeGitHubWebhookAction({
          event: delivery.event,
          payload,
        });
        const processed = await processGitHubWebhookForConnection({
          gateway: gw,
          subjectId: body.actor_subject_id,
          connection,
          routeMode: 'app',
          payload,
          event: delivery.event,
          action: deliveryAction,
          deliveryId: delivery.guid,
          previousCursor: replayCursor,
          receivedAt: delivery.delivered_at,
          bindInstallation: false,
        });
        await gw.upsertConnectorCursor({
          subjectId: body.actor_subject_id,
          accountId: connection.id,
          stream: GITHUB_WEBHOOK_CURSOR_STREAM,
          cursor: buildGitHubWebhookCursorPayload({
            previousCursor: replayCursor,
            deliveryId: delivery.guid,
            event: delivery.event,
            action: deliveryAction,
            receivedAt: delivery.delivered_at,
            routeMode: 'app',
            repository: payload.repository,
            installationId: resolveGitHubWebhookInstallationId(payload),
          }),
          schemaVersion: '1.0',
        });
        await gw.appendAuditEvent({
          subjectId: body.actor_subject_id,
          workspaceId: connection.workspaceId ?? seedWorkspace,
          action: 'connection.webhook.reconciled',
          objectType: 'connector_webhook',
          objectId: delivery.guid,
          reason: `github.${deliveryAction}`,
          afterState: {
            connectionId: processed.connection.id,
            connectorId: 'github',
            event: delivery.event,
            action: deliveryAction,
            deliveryId: delivery.guid,
            enqueued: processed.enqueued,
          },
        });
        connection = processed.connection;
        recoveredDeliveries += 1;
        recoveredSyncs += processed.enqueued;
        replayedDeliveryIds.push(delivery.guid);
      }

      return c.json(
        {
          connectionId: connection.id,
          reconciled: true,
          installationId,
          inspectedDeliveries: reconcile.inspectedCount,
          matchedDeliveries: reconcile.matchedCount,
          recoveredDeliveries,
          recoveredSyncs,
          replayedDeliveryIds,
          truncated: reconcile.truncated,
        },
        202,
      );
    } catch (err) {
      if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  app.post('/v1/connections', async (c) => {
    const body = upsertConnectionSchema.parse(await c.req.json());
    const authz = c.get('authz');
    if (!authz.isOwner && authz.subjectId !== body.actor_subject_id) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const gw = c.get('gateway');
    if (!gw) {
      return c.json(
        {
          id: crypto.randomUUID(),
          connectorId: body.connector_id,
          displayName: body.display_name,
          status: body.status,
          scopes: body.scopes,
          backend: 'memory-store',
        },
        201,
      );
    }
    try {
      const connection = await gw.upsertConnection({
        subjectId: body.actor_subject_id,
        workspaceId: body.workspace_id,
        connectorId: body.connector_id,
        displayName: body.display_name,
        scopes: body.scopes,
        status: body.status,
        metadata: body.metadata,
      });
      return c.json(connection, 201);
    } catch (err) {
      if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  app.post('/v1/oauth/start', async (c) => {
    const body = oauthStartSchema.parse(await c.req.json());
    const authz = c.get('authz');
    if (!authz.isOwner && authz.subjectId !== body.actor_subject_id) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const gw = c.get('gateway');
    const authorizeBase = resolveAuthorizeBase(body.connector_id);
    if (!gw) {
      const state = crypto.randomUUID().replace(/-/g, '');
      return c.json(
        {
          state,
          connectionId: crypto.randomUUID(),
          authorizeUrl: `stub://oauth/${body.connector_id}?state=${state}`,
          backend: 'memory-store',
        },
        201,
      );
    }
    try {
      const result = await gw.oauthStart({
        subjectId: body.actor_subject_id,
        workspaceId: body.workspace_id,
        connectorId: body.connector_id,
        displayName: body.display_name,
        scopes: body.scopes,
        redirectUri: body.redirect_uri,
        authorizeBase,
      });
      return c.json(result, 201);
    } catch (err) {
      if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  app.post('/v1/oauth/callback', async (c) => {
    const body = oauthCompleteSchema.parse(await c.req.json());
    const authz = c.get('authz');
    if (!authz.isOwner && authz.subjectId !== body.actor_subject_id) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const codeFingerprint = fingerprintAuthorizationCode(body.code);
    const gw = c.get('gateway');
    if (!gw) {
      return c.json({
        status: 'connected',
        tokenPersisted: false,
        vaultRef: `vault:local/connectors/stub/${body.state}`,
        exchangeMode: 'stub',
        codeFingerprint,
        backend: 'memory-store',
      });
    }
    try {
      // Peek → HTTP exchange into vault → complete with mode. Raw code never sent to DB.
      const peeked = await gw.oauthPeekState({
        subjectId: body.actor_subject_id,
        state: body.state,
      });
      const vault = createConfiguredVaultStore({ gateway: gw });
      const exchange = await exchangeAuthorizationCode({
        connectorId: peeked.connectorId,
        connectionId: peeked.connectionId,
        code: body.code,
        redirectUri: peeked.redirectUri,
        vault,
      });
      const result = await gw.oauthCompleteStub({
        subjectId: body.actor_subject_id,
        state: body.state,
        codeFingerprint: exchange.codeFingerprint ?? codeFingerprint,
        exchangeMode: exchange.exchangeMode,
      });
      const connection = await gw.getConnection(body.actor_subject_id, result.connectionId);
      const connector = connectorRegistry.get(connection.connectorId);
      const discovered =
        connector && typeof connector.lifecycle.discover === 'function'
          ? await discoverAndSeedConnectionProjects(
              gw,
              body.actor_subject_id,
              connection.workspaceId,
              connection,
              connector,
            )
          : connection;
      return c.json({
        ...result,
        vaultRef: exchange.vaultRef,
        tokenPersisted: false,
        exchangeMode: exchange.exchangeMode,
        codeFingerprint: exchange.codeFingerprint,
        clientIdConfigured: exchange.clientIdConfigured,
        clientSecretConfigured: exchange.clientSecretConfigured,
        tokensInVault: exchange.exchangeMode === 'exchanged',
        note: exchange.note,
        discoveredCollections: selectedConnectionCollections(discovered.metadata).length,
      });
    } catch (err) {
      if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  app.post('/v1/auth/bind', async (c) => {
    const body = bindAuthUserSchema.parse(await c.req.json());
    const authz = c.get('authz');
    const gw = c.get('gateway');
    if (!gw) {
      return c.json(
        {
          authUserId: body.auth_user_id,
          subjectId: crypto.randomUUID(),
          workspaceId: body.workspace_id,
          backend: 'memory-store',
        },
        201,
      );
    }
    try {
      const result = await gw.bindAuthUser({
        workspaceId: body.workspace_id,
        authUserId: body.auth_user_id,
        email: body.email,
        displayName: body.display_name,
        actingSubjectId: body.acting_subject_id ?? authz.subjectId,
      });
      return c.json(result, 201);
    } catch (err) {
      if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  app.post('/v1/connections/:id/status', async (c) => {
    const connectionId = c.req.param('id');
    const body = setConnectionStatusSchema.parse(await c.req.json());
    const authz = c.get('authz');
    if (!authz.isOwner && authz.subjectId !== body.actor_subject_id) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const gw = c.get('gateway');
    if (!gw) {
      return c.json({
        id: connectionId,
        status: body.status,
        lastError: body.last_error ?? null,
        backend: 'memory-store',
      });
    }
    try {
      const connection = await gw.setConnectionStatus({
        subjectId: body.actor_subject_id,
        connectionId,
        status: body.status,
        lastError: body.last_error,
      });
      return c.json(connection);
    } catch (err) {
      if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  app.patch('/v1/connections/:id', async (c) => {
    const connectionId = c.req.param('id');
    const body = updateConnectionSchema.parse(await c.req.json());
    const authz = c.get('authz');
    if (!authz.isOwner && authz.subjectId !== body.actor_subject_id) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const gw = c.get('gateway');
    if (!gw) {
      return c.json({
        id: connectionId,
        metadata: body.metadata,
        backend: 'memory-store',
      });
    }
    try {
      const collections =
        typeof body.metadata.collections === 'object' &&
        body.metadata.collections !== null &&
        !Array.isArray(body.metadata.collections)
          ? (body.metadata.collections as { excluded_ids?: unknown })
          : null;
      const excludedIdsRaw = collections?.excluded_ids;
      const excludedIds = Array.isArray(excludedIdsRaw)
        ? excludedIdsRaw.filter((value): value is string => typeof value === 'string')
        : null;
      const connection = excludedIds
        ? await gw.setConnectionCollectionExclusions({
            subjectId: body.actor_subject_id,
            connectionId,
            excludedIds,
          })
        : await gw.setConnectionMetadata({
            subjectId: body.actor_subject_id,
            connectionId,
            metadata: body.metadata,
          });
      return c.json(connection);
    } catch (err) {
      if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  app.get('/v1/rls/probe', async (c) => {
    const projectId = c.req.query('project_id') ?? null;
    const sensitivity = c.req.query('sensitivity') ?? 'internal';
    const authz = c.get('authz');
    const gw = c.get('gateway');
    if (!projectId) {
      return c.json({ error: 'project_id is required for rls probe' }, 400);
    }
    if (!gw) {
      return c.json({
        subjectId: authz.subjectId,
        backend: 'memory-store',
        canReadMemory: authorize(authz, {
          resourceType: 'memory',
          action: 'read',
          projectId,
          sensitivity: sensitivity as 'internal',
        }),
        canWriteMemory: authorize(authz, {
          resourceType: 'memory',
          action: 'write',
          projectId,
          sensitivity: sensitivity as 'internal',
        }),
        canWriteHandoff: authorize(authz, {
          resourceType: 'handoff',
          action: 'write',
          projectId,
        }),
      });
    }
    try {
      const probe = await gw.rlsProbe({
        subjectId: authz.subjectId,
        projectId,
        sensitivity,
      });
      return c.json(probe);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  app.post('/v1/ingestion/events', async (c) => {
    const raw = await c.req.json();
    const body = parseSourceEventEnvelope(raw);
    const authz = c.get('authz');
    if (!body.scope.project_id) {
      return c.json({ error: 'project_id is required for this write' }, 400);
    }
    if (
      !authorize(authz, {
        resourceType: 'source_event',
        action: 'write',
        projectId: body.scope.project_id,
        sensitivity: body.scope.sensitivity,
      }) &&
      !authz.isOwner &&
      !authorize(authz, {
        resourceType: 'memory',
        action: 'write',
        projectId: body.scope.project_id,
        sensitivity: body.scope.sensitivity,
      })
    ) {
      return c.json({ error: 'forbidden' }, 403);
    }

    const gateway = c.get('gateway');
    if (gateway) {
      const result = await gateway.ingestSourceEvent({
        subjectId: authz.subjectId,
        envelope: body as unknown as Record<string, unknown>,
      });
      return c.json(
        {
          id: result.eventId,
          idempotent: Boolean(result.idempotent),
          changeState: result.changeState ?? body.change_state,
          ingestionAdapter: result.ingestionAdapter ?? body.ingestion_adapter,
          backend: 'supabase',
        },
        result.idempotent ? 200 : 201,
      );
    }

    const event = c.get('store').ingestEvent({
      workspaceId: body.workspace_id,
      projectId: body.scope.project_id,
      provider: body.source.provider,
      eventType: body.event_type,
      idempotencyKey: body.idempotency_key,
      observedAt: body.observed_at,
      sensitivity: body.scope.sensitivity,
      payload: body as unknown as Record<string, unknown>,
      createdBySubject: authz.subjectId,
      externalId: body.source.external_id ?? null,
      externalVersion: body.source.external_version ?? null,
      changeState: body.change_state,
      ingestionAdapter: body.ingestion_adapter,
      envelopeSchemaVersion: body.schema_version,
    });
    return c.json(
      {
        id: event.id,
        idempotent: true,
        changeState: event.changeState ?? body.change_state,
        ingestionAdapter: event.ingestionAdapter ?? body.ingestion_adapter,
        backend: 'memory-store',
      },
      201,
    );
  });

  app.post('/v1/ingestion/apple-items', async (c) => {
    const parsedBody = appleCompanionIngestRequestSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsedBody.success) {
      const missingProject = parsedBody.error.issues.some((issue) => issue.path[0] === 'project_id');
      return c.json(
        {
          error: missingProject
            ? 'project_id is required for this write'
            : parsedBody.error.issues[0]?.message ?? 'invalid apple ingest request',
        },
        400,
      );
    }
    const body = parsedBody.data;
    const authz = c.get('authz');
    const gw = c.get('gateway');
    const resolved = await resolveProjectIdForWrite({
      gateway: gw,
      subjectId: body.actor_subject_id,
      workspaceId: body.workspace_id,
      projectRef: body.project_id,
    });
    if (!resolved.projectId) {
      return c.json(
        {
          error:
            resolved.error === 'ambiguous'
              ? 'project_id is ambiguous'
              : 'project_id was not found',
        },
        resolved.error === 'ambiguous' ? 409 : 404,
      );
    }
    if (
      !authorize(authz, {
        resourceType: 'memory',
        action: 'write',
        projectId: resolved.projectId,
        sensitivity: body.sensitivity,
      })
    ) {
      return c.json({ error: 'forbidden' }, 403);
    }

    const rawObject: AppleBridgeRawObject = {
      ...body,
      project_id: resolved.projectId,
    };
    const accountId = body.connection_id ?? `device:${body.device_id}`;
    const normalized = buildAppleBridgeRecord({
      workspaceId: body.workspace_id,
      accountId,
      rawObject,
    });

    if (gw) {
      try {
        const result = await gw.captureConnectorRecord({
          subjectId: body.actor_subject_id,
          workspaceId: body.workspace_id,
          projectId: resolved.projectId,
          provider: normalized.envelope.source.provider,
          accountId: normalized.envelope.source.account_id ?? null,
          externalId: normalized.envelope.source.external_id ?? rawObject.item_id,
          externalVersion: normalized.envelope.source.external_version ?? null,
          eventType: normalized.envelope.event_type,
          title: normalized.capture.title,
          text: normalized.capture.text,
          idempotencyKey: normalized.capture.idempotencyKey,
          sensitivity: normalized.envelope.scope.sensitivity,
          storageMode: normalized.envelope.scope.storage_mode,
          observedAt: normalized.envelope.observed_at,
          filename: normalized.capture.filename,
          mimeType: normalized.capture.mimeType,
          canonicalReference: normalized.externalObject.canonicalReference ?? null,
          provenance: normalized.envelope.provenance,
          metadata: normalized.externalObject.metadata,
          processNow: body.process_now,
        });
        const embedding = await maybeEmbedCapturedMemory(gw, {
          subjectId: body.actor_subject_id,
          title: normalized.capture.title,
          text: normalized.capture.text,
          captureResult: result,
        });
        return c.json(
          {
            queued: true,
            projectId: resolved.projectId,
            normalized,
            result: {
              ...result,
              embedding,
            },
          },
          201,
        );
      } catch (err) {
        if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
        return c.json({ error: (err as Error).message }, 500);
      }
    }

    const event = c.get('store').ingestEvent({
      workspaceId: body.workspace_id,
      projectId: resolved.projectId,
      provider: normalized.envelope.source.provider,
      eventType: normalized.envelope.event_type,
      idempotencyKey: normalized.envelope.idempotency_key,
      observedAt: normalized.envelope.observed_at,
      sensitivity: normalized.envelope.scope.sensitivity,
      payload: {
        ...normalized.envelope,
        title: normalized.capture.title,
        filename: normalized.capture.filename,
        mime_type: normalized.capture.mimeType,
        metadata: normalized.externalObject.metadata,
      } as Record<string, unknown>,
      createdBySubject: body.actor_subject_id,
    });
    return c.json(
      {
        queued: true,
        projectId: resolved.projectId,
        eventId: event.id,
        backend: 'memory-store',
        normalized,
      },
      201,
    );
  });

  app.get('/v1/apple/transferred-objects', async (c) => {
    const rawProjectId = c.req.query('project_id') ?? '';
    if (!rawProjectId.trim()) {
      return missingProjectReadResponse(c);
    }

    const parsed = appleCompanionTransferredObjectsListQuerySchema.safeParse({
      workspace_id: c.req.query('workspace_id') ?? seedWorkspace,
      project_id: rawProjectId,
      limit: c.req.query('limit') ?? '50',
    });
    if (!parsed.success) {
      return c.json(
        {
          error: parsed.error.issues[0]?.message ?? 'invalid transferred objects query',
        },
        400,
      );
    }

    const authz = c.get('authz');
    const gw = c.get('gateway');
    const resolved = await resolveProjectIdForWrite({
      gateway: gw,
      subjectId: authz.subjectId,
      workspaceId: parsed.data.workspace_id,
      projectRef: parsed.data.project_id,
    });
    if (!resolved.projectId) {
      return c.json(
        {
          error:
            resolved.error === 'ambiguous'
              ? 'project_id is ambiguous'
              : 'project_id was not found',
        },
        resolved.error === 'ambiguous' ? 409 : 404,
      );
    }

    const requestedLimit = parsed.data.limit;
    const fetchLimit = Math.max(requestedLimit, 500);

    if (gw) {
      try {
        const rows = await gw.listMemories({
          subjectId: authz.subjectId,
          workspaceId: parsed.data.workspace_id,
          projectId: resolved.projectId,
          limit: fetchLimit,
        });
        const objects = [];
        for (const row of rows) {
          const memory = await gw.getMemory({
            subjectId: authz.subjectId,
            memoryId: row.id,
          });
          if (
            memory.projectId !== resolved.projectId ||
            memory.status === 'deleted' ||
            memory.status === 'retracted' ||
            memory.status === 'superseded'
          ) {
            continue;
          }
          const object = extractAppleTransferredObject(memory);
          if (!object) {
            continue;
          }
          objects.push(object);
          if (objects.length >= requestedLimit) {
            break;
          }
        }
        return c.json({ objects, backend: 'supabase' });
      } catch (err) {
        if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
        return c.json({ error: (err as Error).message }, 500);
      }
    }

    const objects = [...c.get('store').memories.values()]
      .filter((memory) => {
        if (memory.workspaceId !== parsed.data.workspace_id) return false;
        if (memory.projectId !== resolved.projectId) return false;
        if (
          memory.status === 'deleted' ||
          memory.status === 'retracted' ||
          memory.status === 'superseded'
        ) {
          return false;
        }
        return authorize(authz, {
          resourceType: 'memory',
          action: 'read',
          projectId: memory.projectId,
          sensitivity: memory.sensitivity,
        });
      })
      .map((memory) => extractAppleTransferredObject(buildLocalMemoryDetail(c.get('store'), memory)))
      .filter((memory): memory is NonNullable<typeof memory> => memory !== null)
      .sort((left, right) => right.recorded_at.localeCompare(left.recorded_at))
      .slice(0, requestedLimit);

    return c.json({ objects, backend: 'memory-store' });
  });

  app.post('/v1/apple/transferred-objects/:id/delete', async (c) => {
    const memoryId = c.req.param('id');
    const parsed = appleCompanionTransferredObjectDeleteRequestSchema.safeParse(
      await c.req.json().catch(() => ({})),
    );
    if (!parsed.success) {
      const missingProject = parsed.error.issues.some((issue) => issue.path[0] === 'project_id');
      return c.json(
        {
          error: missingProject
            ? 'project_id is required for this write'
            : parsed.error.issues[0]?.message ?? 'invalid transferred object delete request',
        },
        400,
      );
    }

    const body = parsed.data;
    const authz = c.get('authz');
    if (!authz.isOwner || authz.subjectId !== body.actor_subject_id) {
      return c.json({ error: 'forbidden' }, 403);
    }

    const gw = c.get('gateway');
    try {
      const memory = gw
        ? await gw.getMemory({
            subjectId: authz.subjectId,
            memoryId,
          })
        : (() => {
            const record = c.get('store').memories.get(memoryId);
            if (!record) {
              throw new Error('memory not found');
            }
            if (
              !authorize(authz, {
                resourceType: 'memory',
                action: 'read',
                projectId: record.projectId,
                sensitivity: record.sensitivity,
              })
            ) {
              throw new Error('forbidden');
            }
            return buildLocalMemoryDetail(c.get('store'), record);
          })();

      const transferredObject = extractAppleTransferredObject(memory);
      if (!transferredObject) {
        return c.json({ error: 'transferred apple object not found' }, 404);
      }

      const resolved = await resolveProjectIdForWrite({
        gateway: gw,
        subjectId: body.actor_subject_id,
        workspaceId: transferredObject.workspace_id,
        projectRef: body.project_id,
      });
      if (!resolved.projectId) {
        return c.json(
          {
            error:
              resolved.error === 'ambiguous'
                ? 'project_id is ambiguous'
                : 'project_id was not found',
          },
          resolved.error === 'ambiguous' ? 409 : 404,
        );
      }
      if (resolved.projectId !== transferredObject.project_id) {
        return c.json({ error: 'memory does not belong to the requested project_id' }, 409);
      }

      const result = gw
        ? await gw.setMemoryStatus({
            subjectId: body.actor_subject_id,
            memoryId,
            status: 'deleted',
            reason: body.reason,
          })
        : c.get('store').setMemoryStatus({
            memoryId,
            status: 'deleted',
            reason: body.reason,
            actorSubjectId: body.actor_subject_id,
          });

      return c.json({
        id: result.id,
        status: 'deleted',
        projectId: resolved.projectId,
        deleted: true,
        reason: body.reason,
        backend: gw ? 'supabase' : 'memory-store',
      });
    } catch (err) {
      if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
      if (isNotFoundError(err)) return c.json({ error: 'memory not found' }, 404);
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  app.post('/v1/capture/text', async (c) => {
    const body = captureTextSchema.parse(await c.req.json());
    if (!body.project_id) return missingProjectResponse(c);
    const authz = c.get('authz');
    if (
      !authorize(authz, {
        resourceType: 'memory',
        action: 'write',
        projectId: body.project_id,
        sensitivity: body.sensitivity,
      })
    ) {
      return c.json({ error: 'forbidden' }, 403);
    }

    const gw = c.get('gateway');
    if (gw) {
      try {
        const result = await gw.captureText({
          subjectId: body.actor_subject_id,
          workspaceId: body.workspace_id,
          projectId: body.project_id,
          title: body.title,
          text: body.text,
          idempotencyKey: body.idempotency_key,
          sensitivity: body.sensitivity,
          processNow: body.process_now,
        });
        const embedding = await maybeEmbedCapturedMemory(gw, {
          subjectId: body.actor_subject_id,
          title: body.title,
          text: body.text,
          captureResult: result,
        });
        return c.json({ ...result, embedding }, 201);
      } catch (err) {
        if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
        return c.json({ error: (err as Error).message }, 500);
      }
    }

    const result = c.get('store').captureText({
      workspaceId: body.workspace_id,
      projectId: body.project_id,
      title: body.title,
      text: body.text,
      actorSubjectId: body.actor_subject_id,
      idempotencyKey: body.idempotency_key,
      sensitivity: body.sensitivity,
    });
    return c.json(result, 201);
  });

  app.post('/v1/capture/document', async (c) => {
    const body = captureDocumentSchema.parse(await c.req.json());
    if (!body.project_id) return missingProjectResponse(c);
    const authz = c.get('authz');
    if (
      !authorize(authz, {
        resourceType: 'memory',
        action: 'write',
        projectId: body.project_id,
        sensitivity: body.sensitivity,
      })
    ) {
      return c.json({ error: 'forbidden' }, 403);
    }

    let parsed;
    try {
      parsed = await extractTextFromBytes({
        filename: body.filename,
        mimeType: body.mime_type,
        bytes: decodeBase64Document(body.content_base64),
      });
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }

    const enrichedText = [
      `Source file: ${parsed.filename} (${parsed.mimeType})`,
      parsed.engine !== 'native' ? `OCR engine: ${parsed.engine}` : null,
      parsed.pageHint ? `Pages: ${parsed.pageHint}` : null,
      '',
      parsed.text,
    ]
      .filter((line) => line !== null)
      .join('\n');

    const gw = c.get('gateway');
    if (gw) {
      try {
        const result = await gw.captureText({
          subjectId: body.actor_subject_id,
          workspaceId: body.workspace_id,
          projectId: body.project_id,
          title: body.title,
          text: enrichedText,
          idempotencyKey: body.idempotency_key,
          sensitivity: body.sensitivity,
          processNow: body.process_now,
          filename: parsed.filename,
          mimeType: parsed.mimeType,
        });
        const embedding = await maybeEmbedCapturedMemory(gw, {
          subjectId: body.actor_subject_id,
          title: body.title,
          text: enrichedText,
          captureResult: result,
        });
        return c.json(
          {
            ...(result as Record<string, unknown>),
            extractedChars: parsed.text.length,
            pageHint: parsed.pageHint ?? null,
            embedding,
          },
          201,
        );
      } catch (err) {
        if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
        return c.json({ error: (err as Error).message }, 500);
      }
    }

    const result = c.get('store').captureText({
      workspaceId: body.workspace_id,
      projectId: body.project_id,
      title: body.title,
      text: enrichedText,
      actorSubjectId: body.actor_subject_id,
      idempotencyKey: body.idempotency_key,
      sensitivity: body.sensitivity,
    });
    return c.json(
      {
        ...result,
        filename: parsed.filename,
        mimeType: parsed.mimeType,
        extractedChars: parsed.text.length,
        pageHint: parsed.pageHint ?? null,
      },
      201,
    );
  });

  app.post('/v1/capture/link', async (c) => {
    const body = captureLinkSchema.parse(await c.req.json());
    if (!body.project_id) return missingProjectResponse(c);
    const authz = c.get('authz');
    if (
      !authorize(authz, {
        resourceType: 'memory',
        action: 'write',
        projectId: body.project_id,
        sensitivity: body.sensitivity,
      })
    ) {
      return c.json({ error: 'forbidden' }, 403);
    }

    let fetched;
    try {
      fetched = await fetchPublicLink(body.url);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }

    const title = body.title ?? fetched.title;
    const text = [
      `Source URL: ${fetched.finalUrl}`,
      fetched.contentType ? `Content-Type: ${fetched.contentType}` : null,
      '',
      fetched.text,
    ]
      .filter((line) => line !== null)
      .join('\n');

    const gw = c.get('gateway');
    if (gw) {
      try {
        const result = await gw.captureText({
          subjectId: body.actor_subject_id,
          workspaceId: body.workspace_id,
          projectId: body.project_id,
          title,
          text,
          idempotencyKey: body.idempotency_key,
          sensitivity: body.sensitivity,
          processNow: body.process_now,
          filename: fetched.finalUrl,
          mimeType: 'text/html',
        });
        const embedding = await maybeEmbedCapturedMemory(gw, {
          subjectId: body.actor_subject_id,
          title,
          text,
          captureResult: result,
        });
        return c.json(
          {
            ...(result as Record<string, unknown>),
            url: fetched.url,
            finalUrl: fetched.finalUrl,
            extractedChars: fetched.text.length,
            embedding,
          },
          201,
        );
      } catch (err) {
        if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
        return c.json({ error: (err as Error).message }, 500);
      }
    }

    const result = c.get('store').captureText({
      workspaceId: body.workspace_id,
      projectId: body.project_id,
      title,
      text,
      actorSubjectId: body.actor_subject_id,
      idempotencyKey: body.idempotency_key,
      sensitivity: body.sensitivity,
    });
    return c.json(
      {
        ...result,
        url: fetched.url,
        finalUrl: fetched.finalUrl,
        extractedChars: fetched.text.length,
      },
      201,
    );
  });

  app.get('/v1/jobs', async (c) => {
    const authz = c.get('authz');
    if (!authz.isOwner) return c.json({ error: 'forbidden' }, 403);
    const workspaceId = c.req.query('workspace_id')?.trim();
    if (!workspaceId) return c.json({ error: 'workspace_id is required' }, 400);
    const requestedStatuses = (c.req.query('statuses') ?? 'queued,running,failed,dead_letter')
      .split(',')
      .map((status) => status.trim())
      .filter(Boolean);
    const allowedStatuses = new Set([
      'queued',
      'running',
      'succeeded',
      'failed',
      'dead_letter',
    ]);
    if (requestedStatuses.some((status) => !allowedStatuses.has(status))) {
      return c.json({ error: 'invalid job status' }, 400);
    }
    const limitRaw = Number(c.req.query('limit') ?? '50');
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 200) : 50;
    const gw = c.get('gateway');
    if (!gw) return c.json({ count: 0, jobs: [], backend: 'memory-store' });
    try {
      const result = await gw.listProcessingJobs({
        subjectId: authz.subjectId,
        workspaceId,
        statuses: requestedStatuses,
        limit,
      });
      return c.json({ ...(result as Record<string, unknown>), backend: 'supabase' });
    } catch (err) {
      if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  app.get('/v1/jobs/:id', async (c) => {
    const jobId = c.req.param('id');
    const authz = c.get('authz');
    const gw = c.get('gateway');
    if (!gw) {
      return c.json({ id: jobId, status: 'succeeded', backend: 'memory-store' });
    }
    try {
      const job = await gw.getJob(authz.subjectId, jobId);
      if (!job) return c.json({ error: 'not found' }, 404);
      return c.json(job);
    } catch (err) {
      if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  app.post('/v1/jobs/:id/process', async (c) => {
    const jobId = c.req.param('id');
    const authz = c.get('authz');
    const gw = c.get('gateway');
    if (!gw) {
      return c.json({ error: 'supabase gateway required' }, 501);
    }
    try {
      const result = await gw.processIngestJob(authz.subjectId, jobId);
      return c.json(result);
    } catch (err) {
      if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  app.post('/v1/jobs/:id/replay', async (c) => {
    const jobId = c.req.param('id');
    const body = replayConnectorJobSchema.parse(await c.req.json().catch(() => ({})));
    const authz = c.get('authz');
    if (!authz.isOwner && authz.subjectId !== body.actor_subject_id) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const gw = c.get('gateway');
    if (!gw) {
      return c.json({ error: 'supabase gateway required' }, 501);
    }
    try {
      const result = await gw.replayConnectorSync({
        subjectId: body.actor_subject_id,
        jobId,
        resync: body.resync,
      });
      return c.json({ ...result, replayed: true }, 202);
    } catch (err) {
      if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  app.get('/v1/outbox/pending', async (c) => {
    const authz = c.get('authz');
    if (!authz.isOwner) return c.json({ error: 'forbidden' }, 403);
    const gw = c.get('gateway');
    if (!gw) {
      return c.json({ count: 0, events: [], backend: 'memory-store' });
    }
    const workspaceId =
      c.req.query('workspace_id')?.trim() || seedWorkspace;
    const eventType = c.req.query('event_type')?.trim() || null;
    const limitRaw = Number(c.req.query('limit') ?? '50');
    try {
      const result = await gw.listOutboxPending({
        subjectId: authz.subjectId,
        workspaceId,
        eventType,
        limit: Number.isFinite(limitRaw) ? limitRaw : 50,
      });
      return c.json({ ...result, backend: 'supabase' });
    } catch (err) {
      if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  app.post('/v1/jobs/dead-letter-stale', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      workspace_id?: string;
      older_than_minutes?: number;
    };
    const authz = c.get('authz');
    if (!authz.isOwner) return c.json({ error: 'forbidden' }, 403);
    const gw = c.get('gateway');
    if (!gw) {
      return c.json({
        deadLettered: 0,
        backend: 'memory-store',
        note: 'dead-letter requires supabase backend',
      });
    }
    try {
      const result = await gw.deadLetterStaleJobs({
        subjectId: authz.subjectId,
        workspaceId: body.workspace_id ?? seedWorkspace,
        olderThanMinutes: body.older_than_minutes,
      });
      return c.json({ ...result, backend: 'supabase' });
    } catch (err) {
      if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  app.post('/v1/roma/project-health/schedules', async (c) => {
    const rawBody = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const parsed = upsertRomaProjectHealthScheduleSchema.safeParse(rawBody);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0]?.message ?? 'invalid request';
      return c.json({ error: firstIssue }, 400);
    }

    const body = parsed.data;
    const authz = c.get('authz');
    if (authz.subjectId !== body.actor_subject_id) {
      return c.json({ error: 'forbidden' }, 403);
    }

    const gw = c.get('gateway');
    if (!gw) {
      return c.json(
        {
          error: 'not_implemented',
          note: 'ROMA project-health schedules require supabase backend',
        },
        501,
      );
    }

    try {
      const result = await gw.upsertRomaProjectHealthSchedule({
        subjectId: body.actor_subject_id,
        workspaceId: body.workspace_id,
        projectId: body.project_id,
        cadenceMinutes: body.cadence_minutes,
        enabled: body.enabled,
        nextRunAt: body.next_run_at,
        reason: body.reason,
      });
      return c.json({ ...result, backend: 'supabase' });
    } catch (err) {
      if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
      if (isNotFoundError(err)) return c.json({ error: 'project_not_found' }, 404);
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  app.post('/v1/roma/action-budgets', async (c) => {
    const rawBody = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const parsed = upsertRomaActionBudgetSchema.safeParse(rawBody);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0]?.message ?? 'invalid request';
      return c.json({ error: firstIssue }, 400);
    }

    const body = parsed.data;
    const authz = c.get('authz');
    if (authz.subjectId !== body.actor_subject_id) {
      return c.json({ error: 'forbidden' }, 403);
    }

    const gw = c.get('gateway');
    if (!gw) {
      return c.json(
        {
          error: 'not_implemented',
          note: 'ROMA action budgets require supabase backend',
        },
        501,
      );
    }

    try {
      const result = await gw.upsertRomaActionBudget({
        subjectId: body.actor_subject_id,
        workspaceId: body.workspace_id,
        projectId: body.project_id,
        maxActions: body.max_actions,
        windowMinutes: body.window_minutes,
        enabled: body.enabled,
      });
      return c.json({ ...result, backend: 'supabase' });
    } catch (err) {
      if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
      if (isNotFoundError(err)) return c.json({ error: 'project_not_found' }, 404);
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  app.post('/v1/roma/qa-findings', async (c) => {
    const rawBody = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const parsed = enqueueRomaProjectFindingsJobSchema.safeParse(rawBody);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0]?.message ?? 'invalid request';
      return c.json({ error: firstIssue }, 400);
    }

    const body = parsed.data;
    const authz = c.get('authz');
    if (authz.subjectId !== body.actor_subject_id) {
      return c.json({ error: 'forbidden' }, 403);
    }

    const gw = c.get('gateway');
    if (!gw) {
      return c.json(
        {
          error: 'not_implemented',
          note: 'ROMA QA findings require supabase backend',
        },
        501,
      );
    }

    try {
      const result = await gw.enqueueRomaProjectFindings({
        subjectId: body.actor_subject_id,
        workspaceId: body.workspace_id,
        projectId: body.project_id,
        idempotencyKey: body.idempotency_key,
        reason: body.reason,
      });
      return c.json({ ...result, backend: 'supabase' });
    } catch (err) {
      if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
      if (isNotFoundError(err)) return c.json({ error: 'project_not_found' }, 404);
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  app.post('/v1/outbox/:id/publish', async (c) => {
    const eventId = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as { error?: string };
    const authz = c.get('authz');
    if (!authz.isOwner) return c.json({ error: 'forbidden' }, 403);
    const gw = c.get('gateway');
    if (!gw) {
      return c.json({
        id: eventId,
        publishedAt: new Date().toISOString(),
        backend: 'memory-store',
      });
    }
    try {
      const result = await gw.publishOutboxEvent({
        subjectId: authz.subjectId,
        eventId,
        error: body.error ?? null,
      });
      return c.json({ ...result, backend: 'supabase' });
    } catch (err) {
      if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  app.get('/v1/memories', async (c) => {
    const authz = c.get('authz');
    const workspaceId = c.req.query('workspace_id') ?? seedWorkspace;
    const projectId = c.req.query('project_id') ?? undefined;
    const status = c.req.query('status') ?? undefined;
    const recordedAfter = c.req.query('recorded_after') ?? undefined;
    const recordedBefore = c.req.query('recorded_before') ?? undefined;
    const limit = Number(c.req.query('limit') ?? '50');
    const gw = c.get('gateway');
    if (gw) {
      try {
        const memories = await gw.listMemories({
          subjectId: authz.subjectId,
          workspaceId,
          projectId: projectId ?? null,
          status: status ?? null,
          limit: Number.isFinite(limit) ? limit : 50,
          recordedAfter: recordedAfter ?? null,
          recordedBefore: recordedBefore ?? null,
        });
        return c.json({ memories });
      } catch (err) {
        if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
        return c.json({ error: (err as Error).message }, 500);
      }
    }
    const memories = [...c.get('store').memories.values()]
      .filter((m) => {
        if (projectId && m.projectId !== projectId) return false;
        if (status && m.status !== status) return false;
        if (recordedAfter && m.recordedAt < recordedAfter) return false;
        if (recordedBefore && m.recordedAt > recordedBefore) return false;
        return authorize(authz, {
          resourceType: 'memory',
          action: 'read',
          projectId: m.projectId,
          sensitivity: m.sensitivity,
        });
      })
      .sort((a, b) => b.recordedAt.localeCompare(a.recordedAt))
      .slice(0, Number.isFinite(limit) ? limit : 50)
      .map((m) => ({
        id: m.id,
        title: m.title,
        content: m.content.slice(0, 500),
        status: m.status,
        sensitivity: m.sensitivity,
        memoryType: m.memoryType,
        projectId: m.projectId,
        recordedAt: m.recordedAt,
        metadata: m.metadata,
      }));
    return c.json({ memories });
  });

  app.get('/v1/entities', async (c) => {
    const authz = c.get('authz');
    const projectId = c.req.query('project_id')?.trim();
    if (!projectId) {
      return c.json({ error: 'project_id is required' }, 400);
    }
    const query = c.req.query('query') ?? '';
    const rawLimit = Number(c.req.query('limit') ?? '20');
    if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 50) {
      return c.json({ error: 'limit must be between 1 and 50' }, 400);
    }

    const gw = c.get('gateway');
    if (!gw) {
      return c.json(
        {
          error: 'not_implemented',
          note: 'Entity graph requires the Supabase backend.',
          available: false,
          backend: 'memory-store',
        },
        501,
      );
    }

    try {
      return c.json(
        await gw.searchEntities({
          subjectId: authz.subjectId,
          projectId,
          query,
          limit: rawLimit,
        }),
      );
    } catch (err) {
      if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
      if (isNotFoundError(err)) return c.json({ error: 'project_not_found' }, 404);
      const message = (err as Error).message;
      if (/required|must be between/i.test(message)) {
        return c.json({ error: message }, 400);
      }
      return c.json({ error: message }, 500);
    }
  });

  app.get('/v1/entities/:id', async (c) => {
    const authz = c.get('authz');
    const entityId = c.req.param('id');
    const projectId = c.req.query('project_id')?.trim();
    if (!projectId) {
      return c.json({ error: 'project_id is required' }, 400);
    }
    const rawMaxEdges = Number(c.req.query('max_edges') ?? '48');
    if (!Number.isInteger(rawMaxEdges) || rawMaxEdges < 1 || rawMaxEdges > 48) {
      return c.json({ error: 'max_edges must be between 1 and 48' }, 400);
    }

    const gw = c.get('gateway');
    if (!gw) {
      return c.json(
        {
          error: 'not_implemented',
          note: 'Entity graph requires the Supabase backend.',
          available: false,
          backend: 'memory-store',
        },
        501,
      );
    }

    try {
      return c.json(
        await gw.getEntityGraph({
          subjectId: authz.subjectId,
          projectId,
          entityId,
          maxEdges: rawMaxEdges,
        }),
      );
    } catch (err) {
      if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
      if (isNotFoundError(err)) return c.json({ error: 'entity_not_found' }, 404);
      const message = (err as Error).message;
      if (/required|must be between/i.test(message)) {
        return c.json({ error: message }, 400);
      }
      return c.json({ error: message }, 500);
    }
  });

  app.post('/v1/graph/retrieve', async (c) => {
    const parsed = graphRetrieveRequestSchema.safeParse(
      await c.req.json().catch(() => ({})),
    );
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? 'invalid graph retrieval request' },
        400,
      );
    }

    const gw = c.get('gateway');
    if (!gw) {
      return c.json(
        {
          error: 'not_implemented',
          note: 'Graph retrieval requires the Supabase backend.',
          available: false,
          backend: 'memory-store',
        },
        501,
      );
    }

    const authz = c.get('authz');
    const body = parsed.data;
    try {
      return c.json(
        await gw.graphRetrieve({
          subjectId: authz.subjectId,
          projectId: body.project_id,
          seedEntityIds: body.seed_entity_ids,
          maxHops: body.max_hops,
          maxNodes: body.max_nodes,
          maxEdges: body.max_edges,
          minConfidence: body.min_confidence,
        }),
      );
    } catch (err) {
      if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
      if (isNotFoundError(err)) return c.json({ error: 'entity_or_project_not_found' }, 404);
      const message = (err as Error).message;
      if (/required|must be|at least|at most/i.test(message)) {
        return c.json({ error: message }, 400);
      }
      return c.json({ error: message }, 500);
    }
  });

  /** Owner portable dump (full content). Complements list truncation. */
  app.get('/v1/export/memories', async (c) => {
    const authz = c.get('authz');
    if (!authz.isOwner) return c.json({ error: 'forbidden' }, 403);
    const workspaceId = c.req.query('workspace_id') ?? seedWorkspace;
    const projectId = c.req.query('project_id') ?? undefined;
    if (!projectId) return missingProjectExportResponse(c);
    const status = c.req.query('status') ?? undefined;
    const recordedAfter = c.req.query('recorded_after') ?? undefined;
    const recordedBefore = c.req.query('recorded_before') ?? undefined;
    const rawLimit = Number(c.req.query('limit') ?? '200');
    const limit = Math.min(Math.max(Number.isFinite(rawLimit) ? rawLimit : 200, 1), 500);
    const gw = c.get('gateway');
    const exportedAt = new Date().toISOString();

    if (gw) {
      try {
        const listed = (await gw.listMemories({
          subjectId: authz.subjectId,
          workspaceId,
          projectId: projectId ?? null,
          status: status ?? null,
          limit,
          recordedAfter: recordedAfter ?? null,
          recordedBefore: recordedBefore ?? null,
        })) as Array<{ id: string }>;
        const memories = [];
        for (const row of listed) {
          const memory = await gw.getMemory({
            subjectId: authz.subjectId,
            memoryId: row.id,
          });
          memories.push(memory);
        }
        await gw.appendAuditEvent({
          subjectId: authz.subjectId,
          workspaceId,
          action: 'memory.export',
          objectType: 'memory_export',
          reason: `exported ${memories.length} memories`,
          afterState: {
            workspaceId,
            count: memories.length,
            projectId: projectId ?? null,
            recordedAfter: recordedAfter ?? null,
            recordedBefore: recordedBefore ?? null,
          },
        });
        return c.json({
          format: 'memory-os.export.memories.v1',
          exportedAt,
          workspaceId,
          subjectId: authz.subjectId,
          count: memories.length,
          memories,
          recordedAfter: recordedAfter ?? null,
          recordedBefore: recordedBefore ?? null,
          backend: 'supabase',
        });
      } catch (err) {
        if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
        return c.json({ error: (err as Error).message }, 500);
      }
    }

    const memories = [...c.get('store').memories.values()]
      .filter((m) => {
        if (projectId && m.projectId !== projectId) return false;
        if (status && m.status !== status) return false;
        if (recordedAfter && m.recordedAt < recordedAfter) return false;
        if (recordedBefore && m.recordedAt > recordedBefore) return false;
        return authorize(authz, {
          resourceType: 'memory',
          action: 'read',
          projectId: m.projectId,
          sensitivity: m.sensitivity,
        });
      })
      .sort((a, b) => b.recordedAt.localeCompare(a.recordedAt))
      .slice(0, limit)
      .map((m) => ({
        id: m.id,
        title: m.title,
        content: m.content,
        status: m.status,
        sensitivity: m.sensitivity,
        memoryType: m.memoryType,
        projectId: m.projectId,
        recordedAt: m.recordedAt,
        metadata: m.metadata,
      }));

    c.get('store').createAuditEvent({
      workspaceId,
      actorSubjectId: authz.subjectId,
      action: 'memory.export',
      objectType: 'memory_export',
      reason: `exported ${memories.length} memories`,
      afterState: {
        workspaceId,
        count: memories.length,
        projectId: projectId ?? null,
        recordedAfter: recordedAfter ?? null,
        recordedBefore: recordedBefore ?? null,
      },
    });

    return c.json({
      format: 'memory-os.export.memories.v1',
      exportedAt,
      workspaceId,
      subjectId: authz.subjectId,
      count: memories.length,
      memories,
      recordedAfter: recordedAfter ?? null,
      recordedBefore: recordedBefore ?? null,
      backend: 'memory-store',
    });
  });

  /** Owner data-portability bundle: memories plus derived/source evidence. */
  app.get('/v1/export/privacy', async (c) => {
    const authz = c.get('authz');
    if (!authz.isOwner) return c.json({ error: 'forbidden' }, 403);
    const workspaceId = c.req.query('workspace_id') ?? seedWorkspace;
    const projectId = c.req.query('project_id') ?? undefined;
    if (!projectId) return missingProjectExportResponse(c);
    const rawLimit = Number(c.req.query('limit') ?? '500');
    const limit = Math.min(Math.max(Number.isFinite(rawLimit) ? rawLimit : 500, 1), 500);
    const rawOffset = Number(c.req.query('offset') ?? '0');
    const offset = Math.max(Number.isFinite(rawOffset) ? Math.trunc(rawOffset) : 0, 0);
    // Validate the cursor without rounding PostgreSQL microseconds to JS milliseconds.
    const snapshotAt = c.req.query('snapshot_at') || undefined;
    if (snapshotAt && !Number.isFinite(Date.parse(snapshotAt))) {
      return c.json({ error: 'invalid_snapshot_at' }, 400);
    }
    const exportId = c.req.query('export_id') ?? undefined;
    if (
      exportId &&
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        exportId,
      )
    ) {
      return c.json({ error: 'invalid_export_id' }, 400);
    }
    const gw = c.get('gateway');
    if (!gw) {
      return c.json(
        { error: 'privacy export requires the Supabase backend' },
        501,
      );
    }
    try {
      return c.json(
        await gw.exportPrivacyBundle({
          subjectId: authz.subjectId,
          workspaceId,
          projectId,
          limit,
          offset,
          snapshotAt,
          exportId,
        }),
      );
    } catch (err) {
      if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
      if (/privacy export snapshot/i.test((err as Error).message)) {
        return c.json({ error: 'privacy_export_snapshot_not_found' }, 404);
      }
      if (isNotFoundError(err)) return c.json({ error: 'project_not_found' }, 404);
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  app.get('/v1/privacy/requests', async (c) => {
    const authz = c.get('authz');
    if (!authz.isOwner) return c.json({ error: 'forbidden' }, 403);
    const workspaceId = c.req.query('workspace_id') ?? seedWorkspace;
    const limit = Number(c.req.query('limit') ?? '50');
    const gw = c.get('gateway');
    if (gw) {
      try {
        const requests = await gw.listPrivacyRequests({
          subjectId: authz.subjectId,
          workspaceId,
          limit: Number.isFinite(limit) ? limit : 50,
        });
        return c.json(requests);
      } catch (err) {
        if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
        return c.json({ error: (err as Error).message }, 500);
      }
    }
    const requests = c
      .get('store')
      .listPrivacyRequests(workspaceId, Number.isFinite(limit) ? limit : 50)
      .map((request) => ({
        ...request,
        actor: resolveSeedActor(request.actorSubjectId),
      }));
    return c.json({ requests, backend: 'memory-store' });
  });

  app.post('/v1/privacy/requests', async (c) => {
    const body = createPrivacyRequestSchema.parse(await c.req.json());
    if (!body.project_id) return missingProjectResponse(c);
    const authz = c.get('authz');
    if (!authz.isOwner || authz.subjectId !== body.actor_subject_id) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const gw = c.get('gateway');
    if (gw) {
      try {
        const request = await gw.createPrivacyRequest({
          subjectId: body.actor_subject_id,
          workspaceId: body.workspace_id,
          projectId: body.project_id ?? null,
          requestType: body.request_type,
          targetMemoryId: body.target_memory_id ?? null,
          targetConnectorAccountId: body.target_connector_account_id ?? null,
          reason: body.reason,
          correctionText: body.correction_text ?? null,
          idempotencyKey: body.idempotency_key,
        });
        return c.json(request, 201);
      } catch (err) {
        if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
        return c.json({ error: (err as Error).message }, 500);
      }
    }
    const request = c.get('store').createPrivacyRequest({
      workspaceId: body.workspace_id,
      projectId: body.project_id ?? null,
      actorSubjectId: body.actor_subject_id,
      requestType: body.request_type,
      targetMemoryId: body.target_memory_id ?? null,
      reason: body.reason,
      correctionText: body.correction_text ?? null,
      idempotencyKey: body.idempotency_key,
    });
    return c.json(
      {
        ...request,
        actor: resolveSeedActor(request.actorSubjectId),
        backend: 'memory-store',
      },
      201,
    );
  });

  app.post('/v1/privacy/requests/:id/execute', async (c) => {
    const body = executePrivacyRequestSchema.parse(await c.req.json());
    const authz = c.get('authz');
    if (!authz.isOwner || authz.subjectId !== body.actor_subject_id) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const gw = c.get('gateway');
    if (!gw) {
      return c.json({ error: 'privacy execution requires the Supabase backend' }, 501);
    }
    try {
      return c.json(
        await gw.executePrivacyRequest({
          subjectId: body.actor_subject_id,
          requestId: c.req.param('id'),
        }),
      );
    } catch (err) {
      if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
      // Supabase RPC failures can be plain objects, and P0002 also denotes a missing target.
      const message = (err as Error).message;
      if (message === 'privacy request not found') {
        return c.json({ error: 'privacy_request_not_found' }, 404);
      }
      if (message === 'memory target not found in project' || message === 'connector target not found in workspace') {
        return c.json({ error: 'privacy_request_target_not_found' }, 409);
      }
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  app.post('/v1/privacy/retention/run', async (c) => {
    const body = runRetentionPolicySchema.parse(await c.req.json());
    const authz = c.get('authz');
    if (!authz.isOwner || authz.subjectId !== body.actor_subject_id) {
      return c.json({ error: 'forbidden' }, 403);
    }
    if (body.as_of && Date.parse(body.as_of) > Date.now()) {
      return c.json({ error: 'as_of_must_not_be_in_the_future' }, 400);
    }
    const gw = c.get('gateway');
    if (!gw) {
      return c.json({ error: 'retention requires the Supabase backend' }, 501);
    }
    try {
      return c.json(
        await gw.runRetentionPolicy({
          subjectId: body.actor_subject_id,
          workspaceId: body.workspace_id,
          projectId: body.project_id,
          asOf: body.as_of ?? null,
          dryRun: body.dry_run,
        }),
      );
    } catch (err) {
      if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  app.get('/v1/memories/:id', async (c) => {
    const memoryId = c.req.param('id');
    const authz = c.get('authz');
    const gw = c.get('gateway');
    if (gw) {
      try {
        const memory = await gw.getMemory({
          subjectId: authz.subjectId,
          memoryId,
        });
        return c.json({ memory, backend: 'supabase' });
      } catch (err) {
        if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
        const message = (err as Error).message;
        if (/not found|P0002/i.test(message)) {
          return c.json({ error: 'memory not found' }, 404);
        }
        return c.json({ error: message }, 500);
      }
    }
    const memory = c.get('store').memories.get(memoryId);
    if (!memory) return c.json({ error: 'memory not found' }, 404);
    if (
      !authorize(authz, {
        resourceType: 'memory',
        action: 'read',
        projectId: memory.projectId,
        sensitivity: memory.sensitivity,
      })
    ) {
      return c.json({ error: 'forbidden' }, 403);
    }
    return c.json({
      memory: buildLocalMemoryDetail(c.get('store'), memory),
      backend: 'memory-store',
    });
  });

  app.post('/v1/memories', async (c) => {
    const body = createDecisionSchema.parse(await c.req.json());
    if (!body.project_id) return missingProjectResponse(c);
    const authz = c.get('authz');
    if (
      !authorize(authz, {
        resourceType: 'memory',
        action: 'write',
        projectId: body.project_id,
        sensitivity: body.sensitivity,
      })
    ) {
      return c.json({ error: 'forbidden' }, 403);
    }

    const gw = c.get('gateway');
    if (gw) {
      try {
        const memory = await gw.createDecision({
          subjectId: body.actor_subject_id,
          workspaceId: body.workspace_id,
          projectId: body.project_id,
          title: body.title,
          content: body.content,
          idempotencyKey: body.idempotency_key,
          importance: body.importance,
          confidence: body.confidence,
          sensitivity: body.sensitivity,
          rationale: body.rationale,
        });
        return c.json(memory, 201);
      } catch (err) {
        if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
        return c.json({ error: (err as Error).message }, 500);
      }
    }

    const memory = c.get('store').createDecision({
      workspaceId: body.workspace_id,
      projectId: body.project_id,
      title: body.title,
      content: body.content,
      actorSubjectId: body.actor_subject_id,
      idempotencyKey: body.idempotency_key,
      importance: body.importance,
      confidence: body.confidence,
      sensitivity: body.sensitivity,
    });
    return c.json(memory, 201);
  });

  app.post('/v1/consolidation/run', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      workspace_id?: string;
      actor_subject_id?: string;
      project_id?: string;
      apply?: boolean;
      limit?: number;
      scan_limit?: number;
      max_merges?: number;
      max_conflicts?: number;
      max_time_ms?: number;
      proactive?: boolean;
      reason?: string;
      enqueue?: boolean;
    };
    const authz = c.get('authz');
    if (!authz.isOwner) return c.json({ error: 'forbidden' }, 403);
    const workspaceId = body.workspace_id ?? seedWorkspace;
    const actorSubjectId = body.actor_subject_id ?? authz.subjectId;
    if (authz.subjectId !== actorSubjectId) {
      return c.json({ error: 'forbidden' }, 403);
    }
    // Proposal-only by default: trusted supersession requires explicit apply or review decide.
    const apply = body.apply === true;
    const proposalOnly = isProposalOnlyApplyFlag(body.apply);
    const proactive = body.proactive === true;
    const gw = c.get('gateway');
    try {
      if (proactive) {
        const projectId = body.project_id?.trim();
        if (!projectId) {
          return c.json({ error: PROACTIVE_CONSOLIDATION_PROJECT_ERROR }, 400);
        }
        const runId = crypto.randomUUID();
        const scanLimit = body.scan_limit ?? body.limit ?? 100;
        if (gw) {
          let jobMeta: {
            jobId: string;
            eventId: string;
            idempotencyKey: string;
            projectId?: string | null;
            mode?: string | null;
          } | null = null;
          if (body.enqueue) {
            jobMeta = await gw.enqueueConsolidation({
              subjectId: actorSubjectId,
              workspaceId,
              projectId,
              proactive: true,
              reason: body.reason ?? null,
            });
          }
          const rows = await gw.listMemories({
            subjectId: actorSubjectId,
            workspaceId,
            projectId,
            limit: scanLimit,
          });
          const candidateRows = rows.map((row) => ({
            id: row.id,
            title: row.title,
            content: row.content,
            status: row.status,
            recordedAt: row.recordedAt,
            validTo: row.validTo ?? null,
            embedding: Array.isArray(row.embedding) ? row.embedding : null,
            projectId: row.projectId,
            metadata: row.metadata,
          }));
          const plan = await planProactiveConsolidation(candidateRows, {
            scanLimit,
            maxMerges: body.max_merges,
            maxConflicts: body.max_conflicts,
            maxTimeMs: body.max_time_ms,
          });
          const proposals = collectConsolidationProposals({
            candidates: candidateRows,
            mergeCandidates: plan.mergeCandidates,
            detectedConflicts: plan.detectedConflicts,
            proposalOnly,
          });
          const persistedConflictIds: string[] = [];
          for (const conflict of proposals) {
            const persisted = await gw.upsertMemoryConflict({
              subjectId: actorSubjectId,
              workspaceId,
              projectId,
              conflictKey: conflict.key,
              title: conflict.title,
              reason: conflict.reason,
              memoryIds: conflict.memoryIds,
              evidence: conflict.evidence,
              detectorVersion: PROACTIVE_CONSOLIDATION_RULES_VERSION,
              detectedBySubject: CONSOLIDATION_PROPOSAL_DETECTOR_SUBJECT,
            });
            persistedConflictIds.push(persisted.id);
            await gw.appendAuditEvent({
              subjectId: actorSubjectId,
              workspaceId,
              action: 'memory_conflict.detected',
              objectType: 'memory_conflict',
              objectId: persisted.id,
              reason: conflict.reason,
              afterState: {
                runId,
                projectId,
                rulesVersion: PROACTIVE_CONSOLIDATION_RULES_VERSION,
                conflictKey: conflict.key,
                title: conflict.title,
                reason: conflict.reason,
                memoryIds: conflict.memoryIds,
                evidence: conflict.evidence,
                proposedKeeperId: conflict.proposedKeeperId ?? null,
                proposedDuplicateId: conflict.proposedDuplicateId ?? null,
                proposalOnly,
                detectedBySubject: CONSOLIDATION_PROPOSAL_DETECTOR_SUBJECT,
              },
            });
          }
          const applied = [];
          const failed = [];
          if (apply) {
            for (const pair of plan.mergeCandidates) {
              const reason = buildProactiveConsolidationReason({
                runId,
                pairReason: pair.reason,
              });
              try {
                await gw.supersedeMemory({
                  subjectId: actorSubjectId,
                  duplicateId: pair.duplicateId,
                  keeperId: pair.keeperId,
                  reason,
                });
                applied.push(pair);
              } catch (err) {
                failed.push({
                  pair,
                  error: err instanceof Error ? err.message : String(err),
                });
              }
            }
          }
          const status =
            failed.length > 0 && applied.length === 0 ? 'failed' : 'succeeded';
          if (jobMeta) {
            await gw.completeConsolidation({
              subjectId: actorSubjectId,
              jobId: jobMeta.jobId,
              status,
              error:
                status === 'failed'
                  ? failed
                      .map((entry) => entry.error)
                      .join('; ')
                      .slice(0, 500)
                  : null,
            });
          }
          const audit = await gw.appendAuditEvent({
            subjectId: actorSubjectId,
            workspaceId,
            action: apply
              ? 'consolidation.proactive.completed'
              : 'consolidation.proactive.planned',
            objectType: 'consolidation_run',
            objectId: runId,
            reason: 'project-scoped proactive consolidation',
            afterState: {
              runId,
              projectId,
              rulesVersion: PROACTIVE_CONSOLIDATION_RULES_VERSION,
              apply,
              jobId: jobMeta?.jobId ?? null,
              eventId: jobMeta?.eventId ?? null,
              scanned: plan.scanned,
              inputMemoryIds: plan.inputMemoryIds,
              mergeCandidates: plan.mergeCandidates,
              mergeCandidatesTotal: plan.mergeCandidatesTotal,
              candidateConflicts: plan.candidateConflicts,
              candidateConflictsTotal: plan.candidateConflictsTotal,
              detectedConflicts: plan.detectedConflicts,
              detectedConflictsTotal: plan.detectedConflictsTotal,
              persistedConflictIds,
              appliedPairs: applied,
              failedPairs: failed,
              stopReason: plan.stopReason,
              exhausted: plan.exhausted,
              verifiedWrites: 0,
            },
          });
          return c.json({
            runId,
            projectId,
            rulesVersion: PROACTIVE_CONSOLIDATION_RULES_VERSION,
            scanned: plan.scanned,
            planned: plan.mergeCandidates.length,
            pairs: plan.mergeCandidates,
            mergeCandidatesTotal: plan.mergeCandidatesTotal,
            candidateConflicts: plan.candidateConflicts,
            candidateConflictsTotal: plan.candidateConflictsTotal,
            detectedConflicts: plan.detectedConflicts,
            detectedConflictsTotal: plan.detectedConflictsTotal,
            persistedConflictIds,
            applied,
            failed,
            proposalOnly,
            stopReason: plan.stopReason,
            exhausted: plan.exhausted,
            verifiedWrites: 0,
            auditEventId: audit.id,
            backend: 'supabase',
            job: jobMeta,
          });
        }

        const storeLocal = c.get('store');
        const candidates = [...storeLocal.memories.values()]
          .filter((m) => m.workspaceId === workspaceId)
          .filter((m) => m.projectId === projectId)
          .map((m) => ({
            id: m.id,
            title: m.title,
            content: m.content,
            status: m.status,
            recordedAt: m.recordedAt,
            validTo: m.validTo ?? null,
            projectId: m.projectId,
            metadata: m.metadata,
          }));
        const plan = await planProactiveConsolidation(candidates, {
          scanLimit,
          maxMerges: body.max_merges,
          maxConflicts: body.max_conflicts,
          maxTimeMs: body.max_time_ms,
        });
        const proposals = collectConsolidationProposals({
          candidates,
          mergeCandidates: plan.mergeCandidates,
          detectedConflicts: plan.detectedConflicts,
          proposalOnly,
        });
        const persistedConflictIds: string[] = [];
        for (const conflict of proposals) {
          const persisted = storeLocal.upsertMemoryConflict({
            workspaceId,
            projectId,
            conflictKey: conflict.key,
            title: conflict.title,
            reason: conflict.reason,
            memoryIds: conflict.memoryIds,
            evidence: conflict.evidence,
            detectorVersion: PROACTIVE_CONSOLIDATION_RULES_VERSION,
            actorSubjectId: CONSOLIDATION_PROPOSAL_DETECTOR_SUBJECT,
          });
          persistedConflictIds.push(persisted.id);
          storeLocal.createAuditEvent({
            workspaceId,
            actorSubjectId,
            action: 'memory_conflict.detected',
            objectType: 'memory_conflict',
            objectId: persisted.id,
            reason: conflict.reason,
            afterState: {
              runId,
              projectId,
              rulesVersion: PROACTIVE_CONSOLIDATION_RULES_VERSION,
              conflictKey: conflict.key,
              title: conflict.title,
              reason: conflict.reason,
              memoryIds: conflict.memoryIds,
              evidence: conflict.evidence,
              proposedKeeperId: conflict.proposedKeeperId ?? null,
              proposedDuplicateId: conflict.proposedDuplicateId ?? null,
              proposalOnly,
              detectedBySubject: CONSOLIDATION_PROPOSAL_DETECTOR_SUBJECT,
            },
          });
        }
        const applied = [];
        const failed = [];
        if (apply) {
          for (const pair of plan.mergeCandidates) {
            const reason = buildProactiveConsolidationReason({
              runId,
              pairReason: pair.reason,
            });
            try {
              storeLocal.supersedeMemory({
                duplicateId: pair.duplicateId,
                keeperId: pair.keeperId,
                reason,
                actorSubjectId,
              });
              applied.push(pair);
            } catch (err) {
              failed.push({
                pair,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          }
        }
        const audit = storeLocal.createAuditEvent({
          workspaceId,
          actorSubjectId,
          action: apply
            ? 'consolidation.proactive.completed'
            : 'consolidation.proactive.planned',
          objectType: 'consolidation_run',
          objectId: runId,
          reason: 'project-scoped proactive consolidation',
          afterState: {
            runId,
            projectId,
            rulesVersion: PROACTIVE_CONSOLIDATION_RULES_VERSION,
            apply,
            scanned: plan.scanned,
            inputMemoryIds: plan.inputMemoryIds,
            mergeCandidates: plan.mergeCandidates,
            mergeCandidatesTotal: plan.mergeCandidatesTotal,
            candidateConflicts: plan.candidateConflicts,
            candidateConflictsTotal: plan.candidateConflictsTotal,
            detectedConflicts: plan.detectedConflicts,
            detectedConflictsTotal: plan.detectedConflictsTotal,
            persistedConflictIds,
            appliedPairs: applied,
            failedPairs: failed,
            stopReason: plan.stopReason,
            exhausted: plan.exhausted,
            verifiedWrites: 0,
          },
        });
        return c.json({
          runId,
          projectId,
          rulesVersion: PROACTIVE_CONSOLIDATION_RULES_VERSION,
          scanned: plan.scanned,
          planned: plan.mergeCandidates.length,
          pairs: plan.mergeCandidates,
          mergeCandidatesTotal: plan.mergeCandidatesTotal,
          candidateConflicts: plan.candidateConflicts,
          candidateConflictsTotal: plan.candidateConflictsTotal,
          detectedConflicts: plan.detectedConflicts,
          detectedConflictsTotal: plan.detectedConflictsTotal,
          persistedConflictIds,
          applied,
          failed,
          proposalOnly,
          stopReason: plan.stopReason,
          exhausted: plan.exhausted,
          verifiedWrites: 0,
          auditEventId: audit.id,
          backend: 'memory-store',
        });
      }
      if (gw) {
        let jobMeta: {
          jobId: string;
          eventId: string;
          idempotencyKey: string;
        } | null = null;
        if (body.enqueue) {
          jobMeta = await gw.enqueueConsolidation({
            subjectId: actorSubjectId,
            workspaceId,
          });
        }
        const rows = await gw.listMemories({
          subjectId: actorSubjectId,
          workspaceId,
          status: 'candidate',
          limit: body.limit ?? 100,
        });
        const candidateRows = rows.map((row) => ({
          id: row.id,
          title: row.title,
          content: row.content,
          status: row.status,
          recordedAt: row.recordedAt,
          validTo: row.validTo ?? null,
          embedding: Array.isArray(row.embedding) ? row.embedding : null,
          projectId: row.projectId,
        }));
        const planned = await planCandidateConsolidations(candidateRows);
        const proposals = collectConsolidationProposals({
          candidates: candidateRows,
          mergeCandidates: planned,
          detectedConflicts: [],
          proposalOnly,
        });
        const persistedConflictIds: string[] = [];
        for (const conflict of proposals) {
          if (!conflict.projectId) continue;
          const persisted = await gw.upsertMemoryConflict({
            subjectId: actorSubjectId,
            workspaceId,
            projectId: conflict.projectId,
            conflictKey: conflict.key,
            title: conflict.title,
            reason: conflict.reason,
            memoryIds: conflict.memoryIds,
            evidence: conflict.evidence,
            detectorVersion: PROACTIVE_CONSOLIDATION_RULES_VERSION,
            detectedBySubject: CONSOLIDATION_PROPOSAL_DETECTOR_SUBJECT,
          });
          persistedConflictIds.push(persisted.id);
        }
        const applied = [];
        const failed = [];
        if (apply) {
          for (const pair of planned) {
            try {
              applied.push(
                await gw.supersedeMemory({
                  subjectId: actorSubjectId,
                  duplicateId: pair.duplicateId,
                  keeperId: pair.keeperId,
                  reason: `consolidation: ${pair.reason}`,
                }),
              );
            } catch (err) {
              failed.push({
                pair,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          }
        }
        if (jobMeta) {
          const status =
            failed.length > 0 && applied.length === 0 ? 'failed' : 'succeeded';
          await gw.completeConsolidation({
            subjectId: actorSubjectId,
            jobId: jobMeta.jobId,
            status,
            error:
              status === 'failed'
                ? failed
                    .map((f) =>
                      typeof f === 'object' && f && 'error' in f
                        ? String((f as { error: string }).error)
                        : 'failed',
                    )
                    .join('; ')
                    .slice(0, 500)
                : null,
          });
        }
        return c.json({
          scanned: rows.length,
          planned: planned.length,
          pairs: planned,
          applied,
          failed,
          proposalOnly,
          persistedConflictIds,
          backend: 'supabase',
          job: jobMeta,
        });
      }

      const storeLocal = c.get('store');
      const candidates = [...storeLocal.memories.values()]
        .filter((m) => m.status === 'candidate')
        .map((m) => ({
          id: m.id,
          title: m.title,
          content: m.content,
          status: m.status,
          recordedAt: m.recordedAt,
          validTo: m.validTo ?? null,
          projectId: m.projectId,
        }));
      const planned = await planCandidateConsolidations(candidates);
      const proposals = collectConsolidationProposals({
        candidates,
        mergeCandidates: planned,
        detectedConflicts: [],
        proposalOnly,
      });
      const persistedConflictIds: string[] = [];
      for (const conflict of proposals) {
        if (!conflict.projectId) continue;
        const persisted = storeLocal.upsertMemoryConflict({
          workspaceId,
          projectId: conflict.projectId,
          conflictKey: conflict.key,
          title: conflict.title,
          reason: conflict.reason,
          memoryIds: conflict.memoryIds,
          evidence: conflict.evidence,
          detectorVersion: PROACTIVE_CONSOLIDATION_RULES_VERSION,
          actorSubjectId: CONSOLIDATION_PROPOSAL_DETECTOR_SUBJECT,
        });
        persistedConflictIds.push(persisted.id);
      }
      const applied = [];
      if (apply) {
        for (const pair of planned) {
          applied.push(
            storeLocal.supersedeMemory({
              duplicateId: pair.duplicateId,
              keeperId: pair.keeperId,
              reason: `consolidation: ${pair.reason}`,
              actorSubjectId,
            }),
          );
        }
      }
      return c.json({
        scanned: candidates.length,
        planned: planned.length,
        pairs: planned,
        applied,
        failed: [],
        proposalOnly,
        persistedConflictIds,
        backend: 'memory-store',
      });
    } catch (err) {
      if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  app.post('/v1/consolidation/conflicts/:id/decide', async (c) => {
    const conflictId = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as {
      workspace_id?: string;
      actor_subject_id?: string;
      decision?: 'approve' | 'dismiss' | 'rollback';
      reason?: string;
      keeper_id?: string;
      duplicate_id?: string;
    };
    const authz = c.get('authz');
    if (!authz.isOwner) return c.json({ error: 'forbidden' }, 403);
    const workspaceId = body.workspace_id ?? seedWorkspace;
    const actorSubjectId = body.actor_subject_id ?? authz.subjectId;
    if (authz.subjectId !== actorSubjectId) {
      return c.json({ error: 'forbidden' }, 403);
    }
    if (
      body.decision !== 'approve' &&
      body.decision !== 'dismiss' &&
      body.decision !== 'rollback'
    ) {
      return c.json({ error: 'decision must be approve, dismiss, or rollback' }, 400);
    }
    const reason = body.reason?.trim() || 'consolidation proposal reviewed';
    const gw = c.get('gateway');
    try {
      if (gw) {
        const decided = await gw.decideMemoryConflict({
          subjectId: actorSubjectId,
          workspaceId,
          conflictId,
          decision: body.decision,
          reason,
          keeperId: body.keeper_id ?? null,
          duplicateId: body.duplicate_id ?? null,
        });
        return c.json({ ...decided, backend: 'supabase' });
      }
      const decided = c.get('store').decideMemoryConflict({
        conflictId,
        decision: body.decision,
        reason,
        actorSubjectId,
        keeperId: body.keeper_id,
        duplicateId: body.duplicate_id,
      });
      return c.json({
        id: decided.id,
        workspaceId: decided.workspaceId,
        projectId: decided.projectId,
        conflictKey: decided.conflictKey,
        status: decided.status,
        title: decided.title,
        reason: decided.reason,
        memoryIds: decided.memoryIds,
        resolution: decided.resolution ?? null,
        resolvedAt: decided.resolvedAt ?? null,
        resolvedBySubject: decided.resolvedBySubject ?? null,
        detectedBySubject: decided.createdBySubject,
        backend: 'memory-store',
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes('self-approve')) {
        return c.json({ error: message }, 403);
      }
      if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
      if (message.includes('not found')) {
        return c.json({ error: message }, 404);
      }
      return c.json({ error: message }, 400);
    }
  });

  app.post('/v1/memories/:id/status', async (c) => {
    const memoryId = c.req.param('id');
    const rawBody = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const authz = c.get('authz');
    if ('status' in rawBody) {
      const body = setMemoryStatusSchema.parse(rawBody);
      if (!authz.isOwner && body.status !== 'disputed') {
        return c.json({ error: 'forbidden' }, 403);
      }
      if (!authz.isOwner && authz.subjectId !== body.actor_subject_id) {
        return c.json({ error: 'forbidden' }, 403);
      }
      const gw = c.get('gateway');
      if (gw) {
        try {
          const result = await gw.setMemoryStatus({
            subjectId: body.actor_subject_id,
            memoryId,
            status: body.status,
            reason: body.reason,
          });
          return c.json(result);
        } catch (err) {
          if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
          return c.json({ error: (err as Error).message }, 500);
        }
      }
      try {
        const updated = c.get('store').setMemoryStatus({
          memoryId,
          status: body.status,
          reason: body.reason,
          actorSubjectId: body.actor_subject_id,
        });
        return c.json({
          id: updated.id,
          status: updated.status,
          projectId: updated.projectId,
          title: updated.title,
          reason: body.reason,
        });
      } catch (err) {
        return c.json({ error: (err as Error).message }, 404);
      }
    }

    if (
      !('project_id' in rawBody) ||
      typeof rawBody.project_id !== 'string' ||
      rawBody.project_id.trim() === ''
    ) {
      return missingPersonalizationProjectResponse(c);
    }
    const body = setMemoryPersonalizationSchema.parse(rawBody);
    if (authz.subjectId !== body.actor_subject_id) {
      return c.json({ error: 'forbidden' }, 403);
    }
    if (body.scope === 'project_default' && !authz.isOwner) {
      return c.json({ error: 'forbidden' }, 403);
    }

    const gw = c.get('gateway');
    if (gw) {
      try {
        const result = await gw.setMemoryPersonalization({
          subjectId: body.actor_subject_id,
          projectId: body.project_id,
          memoryId,
          scope: body.scope,
          reason: body.reason,
          pinned: body.pinned,
          importanceDelta: body.importance_delta ?? null,
        });
        return c.json(result);
      } catch (err) {
        if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
        if (isNotFoundError(err)) return c.json({ error: (err as Error).message }, 404);
        return c.json({ error: (err as Error).message }, 400);
      }
    }

    const storeLocal = c.get('store');
    const memory = storeLocal.memories.get(memoryId);
    if (!memory) {
      return c.json({ error: 'memory not found' }, 404);
    }
    if (!memory.projectId || memory.projectId !== body.project_id) {
      return c.json({ error: 'project mismatch' }, 400);
    }
    if (
      !authorize(authz, {
        resourceType: 'memory',
        action: 'read',
        projectId: memory.projectId,
        sensitivity: memory.sensitivity,
      })
    ) {
      return c.json({ error: 'forbidden' }, 403);
    }

    try {
      const result = storeLocal.setMemoryPersonalization({
        memoryId,
        projectId: body.project_id,
        scope: body.scope,
        reason: body.reason,
        actorSubjectId: body.actor_subject_id,
        pinned: body.pinned,
        importanceDelta: body.importance_delta ?? null,
        rankingVersion: PERSONALIZED_IMPORTANCE_VERSION,
      });
      return c.json({
        memoryId,
        projectId: body.project_id,
        scope: body.scope,
        actorSubjectId:
          body.scope === 'actor' ? body.actor_subject_id : null,
        pinned: result.personalization?.pinned ?? false,
        importanceDelta: result.personalization?.importanceDelta ?? null,
        rankingVersion: PERSONALIZED_IMPORTANCE_VERSION,
        version: result.personalization?.version ?? null,
        cleared: result.cleared,
      });
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  app.patch('/v1/memories/:id', async (c) => {
    const memoryId = c.req.param('id');
    const rawBody = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    if (typeof rawBody.reason !== 'string' || rawBody.reason.trim() === '') {
      return c.json({ error: 'reason required' }, 400);
    }
    const parsed = correctMemorySchema.safeParse(rawBody);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0]?.message ?? 'invalid request';
      return c.json({ error: firstIssue }, 400);
    }
    const body = parsed.data;
    const authz = c.get('authz');
    if (!authz.isOwner) {
      return c.json({ error: 'forbidden' }, 403);
    }
    if (authz.subjectId !== body.actor_subject_id) {
      return c.json({ error: 'forbidden' }, 403);
    }

    const gw = c.get('gateway');
    if (gw) {
      try {
        const result = await gw.correctMemory({
          subjectId: body.actor_subject_id,
          memoryId,
          reason: body.reason,
          title: body.title,
          content: body.content,
          replacementMemoryId: body.replacement_memory_id,
        });
        return c.json(result);
      } catch (err) {
        if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
        if (isNotFoundError(err)) return c.json({ error: (err as Error).message }, 404);
        return c.json({ error: (err as Error).message }, 400);
      }
    }

    try {
      const result = c.get('store').correctMemory({
        memoryId,
        reason: body.reason,
        actorSubjectId: body.actor_subject_id,
        title: body.title,
        content: body.content,
        replacementMemoryId: body.replacement_memory_id,
      });
      return c.json({
        supersededId: result.superseded.id,
        authoritativeId: result.authoritative.id,
        supersededStatus: result.superseded.status,
        authoritativeStatus: result.authoritative.status,
        reason: body.reason,
        projectId: result.authoritative.projectId,
        title: result.authoritative.title,
      });
    } catch (err) {
      if (isNotFoundError(err)) return c.json({ error: (err as Error).message }, 404);
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  app.post('/v1/memories/embed-missing', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      workspace_id?: string;
      actor_subject_id?: string;
      status?: string | null;
      limit?: number;
    };
    const authz = c.get('authz');
    if (!authz.isOwner) return c.json({ error: 'forbidden' }, 403);
    const actorSubjectId = body.actor_subject_id ?? authz.subjectId;
    if (authz.subjectId !== actorSubjectId) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const gw = c.get('gateway');
    if (!gw) {
      return c.json({ error: 'supabase gateway required for embed persist' }, 501);
    }
    const limit = Math.min(Math.max(Number(body.limit ?? 25) || 25, 1), 100);
    try {
      const rows = await gw.listMemories({
        subjectId: actorSubjectId,
        workspaceId: body.workspace_id ?? seedWorkspace,
        status: body.status ?? null,
        limit: 200,
      });
      const missing = rows.filter(
        (row) => !Array.isArray(row.embedding) || row.embedding.length === 0,
      );
      const batch = missing.slice(0, limit);
      const embedded: Array<{
        memoryId: string;
        dims: number;
        engine: string;
      }> = [];
      const failed: Array<{ memoryId: string; error: string }> = [];
      for (const row of batch) {
        try {
          // list_memories truncates content — fetch full text for quality embed
          const full = await gw.getMemory({
            subjectId: actorSubjectId,
            memoryId: row.id,
          });
          const vec = await embedMemoryText(full.title, full.content);
          if (vec.vector.length === 0) {
            failed.push({ memoryId: row.id, error: 'empty embedding vector' });
            continue;
          }
          const saved = await gw.setMemoryEmbedding({
            subjectId: actorSubjectId,
            memoryId: row.id,
            embedding: vec.vector,
            engine: vec.engine,
          });
          embedded.push({
            memoryId: row.id,
            dims: saved.dims,
            engine: saved.engine ?? vec.engine,
          });
        } catch (err) {
          failed.push({
            memoryId: row.id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      return c.json({
        scanned: rows.length,
        missing: missing.length,
        embedded: embedded.length,
        failed,
        results: embedded,
        backend: 'supabase',
      });
    } catch (err) {
      if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  app.post('/v1/memories/:id/embed', async (c) => {
    const memoryId = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as {
      workspace_id?: string;
      actor_subject_id?: string;
      title?: string;
      text?: string;
    };
    const authz = c.get('authz');
    if (!authz.isOwner) return c.json({ error: 'forbidden' }, 403);
    const actorSubjectId = body.actor_subject_id ?? authz.subjectId;
    if (authz.subjectId !== actorSubjectId) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const gw = c.get('gateway');
    if (!gw) {
      return c.json({ error: 'supabase gateway required for embed persist' }, 501);
    }
    try {
      let title = body.title?.trim() || '';
      let text = body.text?.trim() || '';
      if (!title || !text) {
        const hit = await gw.getMemory({
          subjectId: actorSubjectId,
          memoryId,
        });
        title = title || hit.title;
        text = text || hit.content;
      }
      const embedded = await embedMemoryText(title, text);
      if (embedded.vector.length === 0) {
        return c.json({ error: 'empty embedding vector', engine: embedded.engine }, 422);
      }
      const result = await gw.setMemoryEmbedding({
        subjectId: actorSubjectId,
        memoryId,
        embedding: embedded.vector,
        engine: embedded.engine,
      });
      return c.json({ ...result, backend: 'supabase' });
    } catch (err) {
      if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  app.get('/v1/projects', async (c) => {
    const authz = c.get('authz');
    const workspaceId = c.req.query('workspace_id') ?? seedWorkspace;
    const gw = c.get('gateway');
    if (!gw) {
      return c.json({
        projects: [
          {
            id: memoryOsProject,
            slug: 'sasha-memory-os',
            name: 'Sasha Memory OS',
            status: 'active',
            url: 'https://github.com/2qjckdknjf-ctrl/sasha-memory-os',
          },
          {
            id: aistroykaProject,
            slug: 'aistroyka',
            name: 'AISTROYKA',
            status: 'active',
            url: 'https://github.com/aistroyka/core',
          },
        ],
        backend: 'memory-store',
      });
    }
    try {
      const projects = await gw.listProjects(authz.subjectId, workspaceId);
      return c.json({ projects });
    } catch (err) {
      if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  app.get('/v1/projects/:id/context', async (c) => {
    const projectId = c.req.param('id');
    const authz = c.get('authz');
    if (
      !authorize(authz, {
        resourceType: 'memory',
        action: 'read',
        projectId,
        sensitivity: 'internal',
      })
    ) {
      return c.json({ error: 'forbidden' }, 403);
    }

    const gw = c.get('gateway');
    if (gw) {
      try {
        const ctx = await gw.projectContext(authz.subjectId, projectId);
        return c.json(ctx);
      } catch (err) {
        if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
        return c.json({ error: (err as Error).message }, 500);
      }
    }

    const readable = [...c.get('store').memories.values()].filter((memory) =>
      authorize(authz, {
        resourceType: 'memory',
        action: 'read',
        projectId: memory.projectId,
        sensitivity: memory.sensitivity,
      }),
    );
    return c.json(projectContext(readable, projectId));
  });

  app.get('/v1/projects/:id/context-pack', async (c) => {
    const projectId = c.req.param('id');
    const authz = c.get('authz');
    if (
      !authorize(authz, {
        resourceType: 'memory',
        action: 'read',
        projectId,
        sensitivity: 'internal',
      })
    ) {
      return c.json({ error: 'forbidden' }, 403);
    }

    let maxTokens: number;
    try {
      maxTokens = resolveProjectContextMaxTokens(c.req.query('max_tokens'));
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }

    const gw = c.get('gateway');
    try {
      const canReadState = authorize(authz, {
        resourceType: 'project_state',
        action: 'read',
        projectId,
      });
      const canReadHandoff = authorize(authz, {
        resourceType: 'handoff',
        action: 'read',
        projectId,
      });
      const rawContextValue = gw
        ? await gw.projectContext(authz.subjectId, projectId)
        : {
            ...projectContext(
              [...c.get('store').memories.values()].filter((memory) =>
                authorize(authz, {
                  resourceType: 'memory',
                  action: 'read',
                  projectId: memory.projectId,
                  sensitivity: memory.sensitivity,
                }),
              ),
              projectId,
            ),
            state: canReadState
              ? c.get('store').getProjectState(projectId)
              : null,
            latest_handoff: canReadHandoff
              ? c.get('store').latestHandoff(projectId)
              : null,
          };
      const rawContext = isRecord(rawContextValue)
        ? {
            ...rawContextValue,
            ...(!canReadState ? { state: null } : {}),
            ...(!canReadHandoff
              ? { latestHandoff: null, latest_handoff: null }
              : {}),
          }
        : rawContextValue;
      return c.json(
        buildProjectContextPack(rawContext, {
          projectId,
          maxTokens,
        }),
      );
    } catch (err) {
      if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
      const message = (err as Error).message;
      const status = /project context .*mismatch/i.test(message) ? 409 : 500;
      return c.json({ error: message }, status);
    }
  });

  app.get('/v1/projects/:id/state', async (c) => {
    const projectId = c.req.param('id');
    const authz = c.get('authz');
    if (
      !authorize(authz, {
        resourceType: 'project_state',
        action: 'read',
        projectId,
      })
    ) {
      return c.json({ error: 'forbidden' }, 403);
    }

    const gw = c.get('gateway');
    if (gw) {
      try {
        const ctx = (await gw.projectContext(authz.subjectId, projectId)) as {
          state?: unknown;
        };
        return c.json(ctx.state ?? null);
      } catch (err) {
        if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
        return c.json({ error: (err as Error).message }, 500);
      }
    }

    return c.json(c.get('store').getProjectState(projectId));
  });

  app.patch('/v1/projects/:id/state', async (c) => {
    const projectId = c.req.param('id');
    const body = upsertProjectStateSchema.parse(await c.req.json());
    const authz = c.get('authz');
    if (
      !authorize(authz, {
        resourceType: 'project_state',
        action: 'write',
        projectId,
      })
    ) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const gw = c.get('gateway');
    if (gw) {
      try {
        const state = await gw.upsertProjectState({
          subjectId: body.actor_subject_id,
          workspaceId: body.workspace_id,
          projectId,
          expectedVersion: body.expected_version,
          state: body.state,
          summary: body.summary,
        });
        return c.json(state);
      } catch (err) {
        const message = (err as Error).message;
        if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
        if (/conflict|40001/i.test(message)) {
          return c.json({ error: message }, 409);
        }
        return c.json({ error: message }, 500);
      }
    }

    try {
      const state = c.get('store').upsertProjectState({
        workspaceId: body.workspace_id,
        projectId,
        expectedVersion: body.expected_version,
        state: body.state,
        summary: body.summary,
        actorSubjectId: body.actor_subject_id,
      });
      return c.json(state);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 409);
    }
  });

  app.get('/v1/handoffs', async (c) => {
    const authz = c.get('authz');
    const workspaceId = c.req.query('workspace_id') ?? seedWorkspace;
    const projectId = c.req.query('project_id') ?? null;
    const limit = Number(c.req.query('limit') ?? '50');
    const gw = c.get('gateway');
    if (gw) {
      try {
        const handoffs = await gw.listHandoffs({
          subjectId: authz.subjectId,
          workspaceId,
          projectId,
          limit: Number.isFinite(limit) ? limit : 50,
        });
        return c.json(handoffs);
      } catch (err) {
        if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
        return c.json({ error: (err as Error).message }, 500);
      }
    }
    const handoffs = c
      .get('store')
      .listHandoffs(projectId, Number.isFinite(limit) ? limit : 50)
      .filter(
        (handoff) =>
          handoff.workspaceId === workspaceId &&
          authorize(authz, {
            resourceType: 'handoff',
            action: 'read',
            projectId: handoff.projectId,
          }),
      );
    return c.json({ handoffs, backend: 'memory-store' });
  });

  app.post('/v1/handoffs', async (c) => {
    const body = createHandoffSchema.parse(await c.req.json());
    if (!body.project_id) return missingProjectResponse(c);
    const authz = c.get('authz');
    if (
      !authorize(authz, {
        resourceType: 'handoff',
        action: 'write',
        projectId: body.project_id,
      })
    ) {
      return c.json({ error: 'forbidden' }, 403);
    }

    const gw = c.get('gateway');
    if (gw) {
      try {
        const handoff = await gw.createHandoff({
          subjectId: body.from_subject_id,
          workspaceId: body.workspace_id,
          projectId: body.project_id,
          toSubjectId: body.to_subject_id,
          payload: body.payload,
        });
        return c.json(handoff, 201);
      } catch (err) {
        if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
        return c.json({ error: (err as Error).message }, 500);
      }
    }

    const handoff = c.get('store').createHandoff({
      workspaceId: body.workspace_id,
      projectId: body.project_id,
      fromSubjectId: body.from_subject_id,
      toSubjectId: body.to_subject_id,
      sessionId: body.session_id,
      payload: body.payload,
    });
    return c.json(handoff, 201);
  });

  app.post('/v1/extraction/preview', async (c) => {
    const authz = c.get('authz');
    const body = (await c.req.json().catch(() => ({}))) as {
      title?: string;
      text?: string;
    };
    const text = String(body.text ?? '').trim();
    if (!text) return c.json({ error: 'text is required' }, 400);
    try {
      const result = await createExtractionAdapter().extract({
        title: body.title ? String(body.title) : undefined,
        text,
      });
      return c.json({
        ...result,
        subjectId: authz.subjectId,
        preview: true,
      });
    } catch (err) {
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  app.post('/v1/extraction/run', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      title?: string;
      text?: string;
      workspace_id?: string;
      project_id?: string;
      actor_subject_id?: string;
      apply?: boolean;
      idempotency_prefix?: string;
      sensitivity?: string;
    };
    const text = String(body.text ?? '').trim();
    if (!text) return c.json({ error: 'text is required' }, 400);
    try {
      const preview = await createExtractionAdapter().extract({
        title: body.title ? String(body.title) : undefined,
        text,
      });
      if (!body.apply) {
        return c.json({
          ...preview,
          preview: true,
          applied: false,
        });
      }
      if (!body.project_id) {
        return c.json({ error: 'project_id is required for this write' }, 400);
      }
      // Re-enter apply path via internal request shape.
      const applyBody = applyExtractionSchema.parse({
        workspace_id: body.workspace_id ?? seedWorkspace,
        project_id: body.project_id,
        actor_subject_id: body.actor_subject_id ?? c.get('authz').subjectId,
        sensitivity: body.sensitivity,
        idempotency_prefix:
          body.idempotency_prefix ?? `extract-run-${Date.now()}`,
        candidates: preview.candidates,
      });
      const applyRes = await app.request('/v1/extraction/apply', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-subject-id': applyBody.actor_subject_id,
        },
        body: JSON.stringify(applyBody),
      });
      const applyJson = await applyRes.json();
      if (!applyRes.ok) {
        return c.json(applyJson, applyRes.status as 400 | 403 | 500);
      }
      return c.json({
        ...preview,
        preview: false,
        applied: true,
        apply: applyJson,
      });
    } catch (err) {
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  app.post('/v1/extraction/apply', async (c) => {
    const body = applyExtractionSchema.parse(await c.req.json());
    if (!body.project_id) return missingProjectResponse(c);
    const authz = c.get('authz');
    if (
      !authorize(authz, {
        resourceType: 'memory',
        action: 'write',
        projectId: body.project_id,
        sensitivity: body.sensitivity,
      })
    ) {
      return c.json({ error: 'forbidden' }, 403);
    }

    const gw = c.get('gateway');
    const created: Array<{
      index: number;
      memoryType: string;
      memoryId?: string;
      mode: 'decision' | 'capture';
      error?: string;
    }> = [];

    for (let i = 0; i < body.candidates.length; i += 1) {
      const candidate = body.candidates[i]!;
      const idempotencyKey = `${body.idempotency_prefix}:${i}`;
      try {
        if (candidate.memoryType === 'decision') {
          if (gw) {
            const memory = await gw.createDecision({
              subjectId: body.actor_subject_id,
              workspaceId: body.workspace_id,
              projectId: body.project_id,
              title: candidate.title,
              content: candidate.content,
              idempotencyKey,
              confidence: candidate.confidence,
              sensitivity: body.sensitivity,
            });
            created.push({
              index: i,
              memoryType: candidate.memoryType,
              memoryId: String((memory as { id?: string }).id ?? ''),
              mode: 'decision',
            });
          } else {
            const memory = c.get('store').createDecision({
              workspaceId: body.workspace_id,
              projectId: body.project_id,
              title: candidate.title,
              content: candidate.content,
              actorSubjectId: body.actor_subject_id,
              idempotencyKey,
              confidence: candidate.confidence,
              sensitivity: body.sensitivity,
            });
            created.push({
              index: i,
              memoryType: candidate.memoryType,
              memoryId: memory.id,
              mode: 'decision',
            });
          }
        } else if (gw) {
          const result = await gw.captureText({
            subjectId: body.actor_subject_id,
            workspaceId: body.workspace_id,
            projectId: body.project_id,
            title: candidate.title,
            text: candidate.content,
            idempotencyKey,
            sensitivity: body.sensitivity,
            processNow: true,
          });
          await maybeEmbedCapturedMemory(gw, {
            subjectId: body.actor_subject_id,
            title: candidate.title,
            text: candidate.content,
            captureResult: result as {
              process?: { memoryId?: string | null } | null;
            },
          });
          const memoryId =
            (result as { process?: { memoryId?: string }; memoryId?: string })
              .process?.memoryId ??
            (result as { memoryId?: string }).memoryId;
          created.push({
            index: i,
            memoryType: candidate.memoryType,
            memoryId: memoryId ? String(memoryId) : undefined,
            mode: 'capture',
          });
        } else {
          const result = c.get('store').captureText({
            workspaceId: body.workspace_id,
            projectId: body.project_id,
            title: candidate.title,
            text: candidate.content,
            actorSubjectId: body.actor_subject_id,
            idempotencyKey,
            sensitivity: body.sensitivity,
          });
          created.push({
            index: i,
            memoryType: candidate.memoryType,
            memoryId: result.memoryId,
            mode: 'capture',
          });
        }
      } catch (err) {
        created.push({
          index: i,
          memoryType: candidate.memoryType,
          mode: candidate.memoryType === 'decision' ? 'decision' : 'capture',
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const ok = created.filter((row) => !row.error).length;
    return c.json(
      {
        applied: ok,
        failed: created.length - ok,
        items: created,
        backend: gw ? 'supabase' : 'memory-store',
      },
      201,
    );
  });

  app.post('/v1/search', async (c) => {
    const body = await c.req.json<{
      query: string;
      project_id?: string;
      include_history?: boolean;
      recorded_after?: string;
      recorded_before?: string;
      pack_context?: boolean;
      max_context_chars?: number;
      retrieval_mode?: 'hybrid' | 'agentic' | 'graph';
      agentic?: {
        max_steps?: number;
        max_time_ms?: number;
        max_tokens?: number;
        max_cost_usd?: number;
        min_evidence_hits?: number;
      };
    }>();
    const authz = c.get('authz');
    const gw = c.get('gateway');
    const pack = Boolean(body.pack_context);
    if (
      body.retrieval_mode &&
      !['hybrid', 'agentic', 'graph'].includes(body.retrieval_mode)
    ) {
      return c.json({ error: 'retrieval_mode must be hybrid, agentic or graph' }, 400);
    }
    const retrievalMode = body.agentic
      ? 'agentic'
      : (body.retrieval_mode ?? 'hybrid');
    const searchStartedAt = Date.now();
    const requestId = c.get('requestId');
    const storeLocal = c.get('store');
    const allowed = gw
      ? null
      : [...storeLocal.memories.values()].filter((m) =>
          authorize(authz, {
            resourceType: 'memory',
            action: 'read',
            projectId: m.projectId,
            sensitivity: m.sensitivity,
          }),
        );

    const searchOnce: (input: {
      query: string;
      projectId?: string;
      includeHistory: boolean;
    }) => Promise<HybridHitLike[]> = async (input) => {
      const projectId =
        typeof input.projectId === 'string' && input.projectId.trim()
          ? input.projectId.trim()
          : undefined;
      if (gw) {
        let queryEmbedding: number[] | null = null;
        try {
          const adapter = createEmbeddingAdapter();
          const embedded = await adapter.embed({ texts: [input.query] });
          if ((embedded.vectors[0]?.length ?? 0) === 32) {
            queryEmbedding = embedded.vectors[0] ?? null;
          }
        } catch {
          queryEmbedding = null;
        }
        const raw = await gw.search({
          subjectId: authz.subjectId,
          query: input.query,
          projectId,
          includeHistory: input.includeHistory,
          queryEmbedding,
          recordedAfter: body.recorded_after,
          recordedBefore: body.recorded_before,
        });
        const list = (Array.isArray(raw) ? raw : []) as Array<{
          memory: {
            id?: string | null;
            title?: string | null;
            content?: string | null;
            status?: string | null;
            recordedAt?: string | null;
            recorded_at?: string | null;
            embedding?: number[] | null;
            projectId?: string | null;
            project_id?: string | null;
          };
          score: number;
          reason?: string;
        }>;
        return rerankHitsHybrid(list, input.query, {
          reason: 'hybrid:rpc+rrf',
          recordedAfter: body.recorded_after,
          recordedBefore: body.recorded_before,
        });
      }
      const personalizationByMemoryId = storeLocal.listEffectiveMemoryPersonalizations({
        actorSubjectId: authz.subjectId,
        projectId: projectId ?? null,
      });
      return searchMemoriesHybrid(allowed ?? [], input.query, {
        projectId,
        includeHistory: input.includeHistory,
        recordedAfter: body.recorded_after,
        recordedBefore: body.recorded_before,
        personalizationByMemoryId,
      });
    };

    if (retrievalMode === 'agentic') {
      const projectId = body.project_id?.trim();
      if (!projectId) {
        return missingAgenticProjectResponse(c);
      }
      try {
        const result = await runBoundedAgenticRetrieval({
          query: body.query ?? '',
          projectId,
          search: searchOnce,
          budget: {
            maxSteps: body.agentic?.max_steps,
            maxTimeMs: body.agentic?.max_time_ms,
            maxTokens: body.agentic?.max_tokens,
            maxCostUsd: body.agentic?.max_cost_usd,
            minEvidenceHits: body.agentic?.min_evidence_hits,
          },
          recordedAfter: body.recorded_after,
          recordedBefore: body.recorded_before,
          maxContextChars: pack ? body.max_context_chars : undefined,
        });
        const auditState = {
          mode: 'agentic',
          query: body.query ?? '',
          projectId,
          includeHistory: Boolean(body.include_history),
          recordedAfter: body.recorded_after ?? null,
          recordedBefore: body.recorded_before ?? null,
          rankingVersion: result.rankingVersion,
          rankingWeightsVersion: result.rankingWeightsVersion,
          outcome: result.outcome,
          stopReason: result.stopReason,
          writeActionsAttempted: result.writeActionsAttempted,
          toolAllowlist: [...result.toolAllowlist],
          budget: result.budget,
          trace: result.trace,
          conflicts: result.conflicts,
          topResults: result.hits.slice(0, 5).map((hit) => ({
            memoryId: hit.memory.id ? String(hit.memory.id) : null,
            title: String(hit.memory.title ?? 'untitled'),
            status: typeof hit.memory.status === 'string' ? hit.memory.status : null,
            projectId:
              'projectId' in hit.memory && typeof hit.memory.projectId === 'string'
                ? hit.memory.projectId
                : 'project_id' in hit.memory && typeof hit.memory.project_id === 'string'
                  ? hit.memory.project_id
                  : null,
            score: Number(hit.score),
          })),
        };
        if (gw) {
          await gw.appendAuditEvent({
            subjectId: authz.subjectId,
            workspaceId: authz.workspaceId,
            action: 'retrieval.agentic_search.completed',
            objectType: 'agentic_retrieval',
            objectId: requestId,
            reason: result.stopReason,
            afterState: auditState,
          });
        } else {
          storeLocal.createAuditEvent({
            workspaceId: authz.workspaceId,
            actorSubjectId: authz.subjectId,
            action: 'retrieval.agentic_search.completed',
            objectType: 'agentic_retrieval',
            objectId: requestId,
            reason: result.stopReason,
            afterState: auditState,
          });
        }
        recordSloObservation({
          targetId: 'search.agentic',
          durationMs: Date.now() - searchStartedAt,
        });
        return c.json({
          hits: result.hits,
          ranking: result.ranking,
          rankingVersion: result.rankingVersion,
          rankingWeightsVersion: result.rankingWeightsVersion,
          backend: gw ? 'supabase' : 'memory-store',
          ...(pack ? { context: result.context } : {}),
          agentic: {
            rankingVersion: result.rankingVersion,
            rankingWeightsVersion: result.rankingWeightsVersion,
            outcome: result.outcome,
            stopReason: result.stopReason,
            writeActionsAttempted: result.writeActionsAttempted,
            toolAllowlist: result.toolAllowlist,
            budget: result.budget,
            trace: result.trace,
            conflicts: result.conflicts,
          },
        });
      } catch (err) {
        recordSloObservation({
          targetId: 'search.agentic',
          durationMs: Date.now() - searchStartedAt,
          outcome: isForbiddenError(err) ? 'ok' : 'error',
        });
        if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
        return c.json({ error: (err as Error).message }, 500);
      }
    }

    if (retrievalMode === 'graph') {
      const projectId = body.project_id?.trim();
      if (!projectId) return missingGraphProjectResponse(c);
      if (!gw) {
        return c.json(
          {
            error: 'not_implemented',
            note: 'Graph/hybrid fusion requires the Supabase backend.',
            available: false,
            backend: 'memory-store',
          },
          501,
        );
      }

      try {
        const hybridHits = await searchOnce({
          query: body.query ?? '',
          projectId,
          includeHistory: Boolean(body.include_history),
        });
        const entitySearch = await gw.searchEntities({
          subjectId: authz.subjectId,
          projectId,
          query: body.query ?? '',
          limit: 8,
        });
        if (!sameProjectId(entitySearch.projectId, projectId)) {
          throw new Error('entity search project mismatch');
        }
        const seeds = entitySearch.entities
          .filter((entity) => sameProjectId(entity.projectId, projectId))
          .slice(0, 8);
        const plan = planGraphRetrieval({
          projectId,
          query: body.query ?? '',
          seeds: seeds.map((entity) => ({ stableId: entity.stableId })),
          hybridHitCount: hybridHits.length,
        });

        if (!plan.enabled) {
          recordSloObservation({
            targetId: 'search.hybrid',
            durationMs: Date.now() - searchStartedAt,
          });
          return c.json({
            hits: hybridHits,
            backend: 'supabase',
            ranking: 'hybrid-rrf',
            rankingVersion: SEARCH_RANKING_VERSION,
            rankingWeightsVersion: SEARCH_RANKING_WEIGHTS_VERSION,
            graph: {
              enabled: false,
              reason: plan.reason,
              packVersion: OFFICIAL_M17_GRAPH_HYBRID_FUSION_PACK_VERSION,
              seedEntities: seeds,
              budget: plan.budget,
              evidenceRefs: [],
            },
            ...(pack
              ? {
                  context: packSearchContext(hybridHits, {
                    maxChars: body.max_context_chars,
                  }),
                }
              : {}),
          });
        }

        const graph = await gw.graphRetrieve({
          subjectId: authz.subjectId,
          projectId,
          seedEntityIds: seeds.map((entity) => entity.id),
          maxHops: plan.budget.maxHops,
          maxNodes: plan.budget.maxNodes,
          maxEdges: plan.budget.maxEdges,
          minConfidence: plan.budget.minEdgeEvidenceConfidence,
        });
        const hits = fuseLiveGraphSearch({
          projectId,
          hybridHits,
          graph,
          recordedAfter: body.recorded_after,
          recordedBefore: body.recorded_before,
        });
        const edgeEvidence = graph.edges.flatMap((rawEdge) => {
          const edge = isRecord(rawEdge) ? rawEdge : {};
          return typeof edge.sourceRef === 'string' && edge.sourceRef.trim()
            ? [edge.sourceRef]
            : [];
        });
        const evidenceRefs = [
          ...new Set([
            ...edgeEvidence,
            ...hits.flatMap((hit) => hit.evidenceRefs),
          ]),
        ];

        recordSloObservation({
          targetId: 'search.hybrid',
          durationMs: Date.now() - searchStartedAt,
        });
        return c.json({
          hits,
          backend: 'supabase',
          ranking: 'hybrid-rrf+graph-evidence',
          rankingVersion: `${SEARCH_RANKING_VERSION}+${OFFICIAL_M17_GRAPH_HYBRID_FUSION_PACK_VERSION}`,
          rankingWeightsVersion: SEARCH_RANKING_WEIGHTS_VERSION,
          graph: {
            enabled: true,
            reason: plan.reason,
            packVersion: OFFICIAL_M17_GRAPH_HYBRID_FUSION_PACK_VERSION,
            seedEntities: seeds,
            budget: graph.budget,
            trace: graph.trace,
            evidenceRefs,
            graphHitCount: graph.memories.length,
            fusedHitCount: hits.length,
          },
          ...(pack
            ? {
                context: packSearchContext(hits, {
                  maxChars: body.max_context_chars,
                }),
              }
            : {}),
        });
      } catch (err) {
        recordSloObservation({
          targetId: 'search.hybrid',
          durationMs: Date.now() - searchStartedAt,
          outcome: isForbiddenError(err) ? 'ok' : 'error',
        });
        if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
        if (isNotFoundError(err)) {
          return c.json({ error: 'entity_or_project_not_found' }, 404);
        }
        return c.json({ error: (err as Error).message }, 500);
      }
    }

    if (gw) {
      try {
        const hits = await searchOnce({
          query: body.query ?? '',
          projectId: body.project_id ?? '',
          includeHistory: Boolean(body.include_history),
        });
        recordSloObservation({
          targetId: 'search.hybrid',
          durationMs: Date.now() - searchStartedAt,
        });
        return c.json({
          hits,
          backend: 'supabase',
          ranking: 'hybrid-rrf',
          rankingVersion: SEARCH_RANKING_VERSION,
          rankingWeightsVersion: SEARCH_RANKING_WEIGHTS_VERSION,
          ...(pack
            ? {
                context: packSearchContext(hits, {
                  maxChars: body.max_context_chars,
                }),
              }
            : {}),
        });
      } catch (err) {
        recordSloObservation({
          targetId: 'search.hybrid',
          durationMs: Date.now() - searchStartedAt,
          outcome: isForbiddenError(err) ? 'ok' : 'error',
        });
        if (isForbiddenError(err)) return c.json({ error: 'forbidden' }, 403);
        return c.json({ error: (err as Error).message }, 500);
      }
    }

    const hits = await searchOnce({
      query: body.query ?? '',
      projectId: body.project_id ?? '',
      includeHistory: Boolean(body.include_history),
    });
    recordSloObservation({
      targetId: 'search.hybrid',
      durationMs: Date.now() - searchStartedAt,
    });
    return c.json({
      hits,
      ranking: 'hybrid-rrf',
      rankingVersion: SEARCH_RANKING_VERSION,
      rankingWeightsVersion: SEARCH_RANKING_WEIGHTS_VERSION,
      ...(pack
        ? {
            context: packSearchContext(hits, {
              maxChars: body.max_context_chars,
            }),
          }
        : {}),
    });
  });

  app.post('/v1/learning/revisions', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const authz = c.get('authz');
    const actorSubjectId = String(body.actor_subject_id ?? authz.subjectId);
    if (authz.subjectId !== actorSubjectId) return c.json({ error: 'forbidden' }, 403);
    const workspaceId = String(body.workspace_id ?? seedWorkspace);
    const projectId = String(body.project_id ?? '');
    if (!projectId) return c.json({ error: 'project_id required' }, 400);
    if (
      !authorize(authz, {
        resourceType: 'memory',
        action: 'write',
        projectId,
        sensitivity: 'internal',
      })
    ) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const gw = c.get('gateway');
    try {
      if (gw) {
        const created = await gw.proposeLearningRevision({
          subjectId: actorSubjectId,
          workspaceId,
          projectId,
          kind: String(body.kind ?? ''),
          key: String(body.key ?? ''),
          content: String(body.content ?? ''),
          contentDigest: typeof body.content_digest === 'string' ? body.content_digest : null,
          testedSha: typeof body.tested_sha === 'string' ? body.tested_sha : null,
          sourceSha: typeof body.source_sha === 'string' ? body.source_sha : null,
          artifactDigest: typeof body.artifact_digest === 'string' ? body.artifact_digest : null,
          failureEvidence: typeof body.failure_evidence === 'string' ? body.failure_evidence : null,
          passAfterEvidence:
            typeof body.pass_after_evidence === 'string' ? body.pass_after_evidence : null,
          testsPassed: body.tests_passed === true,
          sourceStatus: typeof body.source_status === 'string' ? body.source_status : 'candidate',
          scope: String(body.scope ?? ''),
          allowedPrincipalIds: Array.isArray(body.allowed_principal_ids)
            ? body.allowed_principal_ids.map(String)
            : [],
          expiresAt: typeof body.expires_at === 'string' ? body.expires_at : null,
          rollbackParentId:
            typeof body.rollback_parent_id === 'string' ? body.rollback_parent_id : null,
          labels: Array.isArray(body.labels) ? body.labels.map(String) : [],
          idempotencyKey: String(body.idempotency_key ?? ''),
          sanitized: body.sanitized === true,
        });
        return c.json({ revision: created, backend: 'supabase' });
      }
      const revision = c.get('store').learning.propose({
        workspaceId,
        projectId,
        kind: String(body.kind ?? '') as 'skill' | 'master_prompt' | 'lesson',
        key: String(body.key ?? ''),
        content: String(body.content ?? ''),
        contentDigest: typeof body.content_digest === 'string' ? body.content_digest : undefined,
        testedSha: typeof body.tested_sha === 'string' ? body.tested_sha : null,
        sourceSha: typeof body.source_sha === 'string' ? body.source_sha : null,
        artifactDigest: typeof body.artifact_digest === 'string' ? body.artifact_digest : null,
        failureEvidence: typeof body.failure_evidence === 'string' ? body.failure_evidence : null,
        passAfterEvidence:
          typeof body.pass_after_evidence === 'string' ? body.pass_after_evidence : null,
        testsPassed: body.tests_passed === true,
        sourceStatus:
          typeof body.source_status === 'string'
            ? (body.source_status as 'verified' | 'candidate' | 'disputed' | 'retracted')
            : 'candidate',
        authorSubjectId: actorSubjectId,
        scope: String(body.scope ?? ''),
        allowedPrincipalIds: Array.isArray(body.allowed_principal_ids)
          ? body.allowed_principal_ids.map(String)
          : [],
        expiresAt: typeof body.expires_at === 'string' ? body.expires_at : null,
        rollbackParentId:
          typeof body.rollback_parent_id === 'string' ? body.rollback_parent_id : null,
        labels: Array.isArray(body.labels) ? body.labels.map(String) : [],
        idempotencyKey: String(body.idempotency_key ?? ''),
        sanitized: body.sanitized === true,
      });
      return c.json({ revision, backend: 'memory-store' });
    } catch (err) {
      return learningError(c, err);
    }
  });

  app.post('/v1/learning/revisions/:id/review', async (c) => {
    return mutateLearning(c, 'review');
  });
  app.post('/v1/learning/revisions/:id/promote', async (c) => {
    return mutateLearning(c, 'promote');
  });
  app.post('/v1/learning/revisions/:id/revoke', async (c) => {
    return mutateLearning(c, 'revoke');
  });
  app.post('/v1/learning/revisions/:id/rollback', async (c) => {
    return mutateLearning(c, 'rollback');
  });

  app.post('/v1/learning/resolve', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const authz = c.get('authz');
    const actorSubjectId = String(body.actor_subject_id ?? authz.subjectId);
    if (authz.subjectId !== actorSubjectId) return c.json({ error: 'forbidden' }, 403);
    const workspaceId = String(body.workspace_id ?? seedWorkspace);
    const projectId = String(body.project_id ?? '');
    if (!projectId) return c.json({ error: 'project_id required' }, 400);
    if (
      !authorize(authz, {
        resourceType: 'memory',
        action: 'read',
        projectId,
        sensitivity: 'internal',
      })
    ) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const gw = c.get('gateway');
    try {
      if (gw) {
        const revision = await gw.resolveLearningRevision({
          subjectId: actorSubjectId,
          workspaceId,
          projectId,
          kind: String(body.kind ?? ''),
          key: String(body.key ?? ''),
          requestedLabel: typeof body.label === 'string' ? body.label : null,
        });
        return c.json({ revision: revision ?? null, backend: 'supabase' });
      }
      const revision = c.get('store').learning.resolve({
        workspaceId,
        projectId,
        kind: String(body.kind ?? '') as 'skill' | 'master_prompt' | 'lesson',
        key: String(body.key ?? ''),
        principalSubjectId: actorSubjectId,
        requestedLabel: typeof body.label === 'string' ? body.label : null,
      });
      return c.json({ revision, backend: 'memory-store' });
    } catch (err) {
      return learningError(c, err);
    }
  });

  app.post('/v1/workstreams/receipts', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const authz = c.get('authz');
    const actorSubjectId = String(body.actor_subject_id ?? authz.subjectId);
    if (authz.subjectId !== actorSubjectId) return c.json({ error: 'forbidden' }, 403);
    const agentPrincipalId = String(body.agent_principal_id ?? actorSubjectId);
    if (!authz.isOwner && actorSubjectId !== agentPrincipalId) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const workspaceId = String(body.workspace_id ?? seedWorkspace);
    const projectId = String(body.project_id ?? '');
    if (!projectId) return c.json({ error: 'project_id required' }, 400);
    if (
      !authorize(authz, {
        resourceType: 'memory',
        action: 'write',
        projectId,
        sensitivity: 'internal',
      })
    ) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const metrics =
      body.metrics && typeof body.metrics === 'object' && !Array.isArray(body.metrics)
        ? (body.metrics as Record<string, number>)
        : {};
    const gw = c.get('gateway');
    try {
      if (gw) {
        const receipt = await gw.proposeWorkstreamReceipt({
          subjectId: actorSubjectId,
          workspaceId,
          projectId,
          workstreamId: String(body.workstream_id ?? ''),
          taskId: String(body.task_id ?? ''),
          agentPrincipalId,
          branch: String(body.branch ?? ''),
          runId: String(body.run_id ?? ''),
          sourceSnapshotDigest: String(body.source_snapshot_digest ?? ''),
          artifactDigest: String(body.artifact_digest ?? ''),
          verdict: String(body.verdict ?? ''),
          metrics,
          sourceMemoryId: typeof body.source_memory_id === 'string' ? body.source_memory_id : null,
          idempotencyKey: String(body.idempotency_key ?? ''),
          snapshotText: typeof body.snapshot_text === 'string' ? body.snapshot_text : null,
        });
        return c.json({ receipt, backend: 'supabase' });
      }
      const receipt = c.get('store').workstreams.propose({
        workspaceId,
        projectId,
        workstreamId: String(body.workstream_id ?? ''),
        taskId: String(body.task_id ?? ''),
        agentPrincipalId,
        branch: String(body.branch ?? ''),
        runId: String(body.run_id ?? ''),
        sourceSnapshotDigest: String(body.source_snapshot_digest ?? ''),
        artifactDigest: String(body.artifact_digest ?? ''),
        verdict: String(body.verdict ?? '') as 'pass' | 'fail' | 'unknown' | 'not_run',
        metrics,
        sourceMemoryId: typeof body.source_memory_id === 'string' ? body.source_memory_id : null,
        authorSubjectId: actorSubjectId,
        idempotencyKey: String(body.idempotency_key ?? ''),
        snapshotText: typeof body.snapshot_text === 'string' ? body.snapshot_text : null,
      });
      return c.json({ receipt, backend: 'memory-store' });
    } catch (err) {
      return learningError(c, err);
    }
  });

  app.post('/v1/workstreams/receipts/:id/get', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const authz = c.get('authz');
    const actorSubjectId = String(body.actor_subject_id ?? authz.subjectId);
    if (authz.subjectId !== actorSubjectId) return c.json({ error: 'forbidden' }, 403);
    const workspaceId = String(body.workspace_id ?? seedWorkspace);
    const projectId = String(body.project_id ?? '');
    if (!projectId) return c.json({ error: 'project_id required' }, 400);
    if (
      !authorize(authz, {
        resourceType: 'memory',
        action: 'read',
        projectId,
        sensitivity: 'internal',
      })
    ) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const gw = c.get('gateway');
    try {
      if (gw) {
        const receipt = await gw.getWorkstreamReceipt({
          subjectId: actorSubjectId,
          workspaceId,
          projectId,
          receiptId: c.req.param('id'),
        });
        return c.json({ receipt, backend: 'supabase' });
      }
      const receipt = c.get('store').workstreams.get({
        receiptId: c.req.param('id'),
        workspaceId,
        projectId,
        principalSubjectId: actorSubjectId,
      });
      return c.json({ receipt, backend: 'memory-store' });
    } catch (err) {
      return learningError(c, err);
    }
  });

  app.post('/v1/workstreams/receipts/:id/accept', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const authz = c.get('authz');
    if (!authz.isOwner) return c.json({ error: 'forbidden' }, 403);
    const actorSubjectId = String(body.actor_subject_id ?? authz.subjectId);
    if (authz.subjectId !== actorSubjectId) return c.json({ error: 'forbidden' }, 403);
    const workspaceId = String(body.workspace_id ?? seedWorkspace);
    const projectId = String(body.project_id ?? '');
    if (!projectId) return c.json({ error: 'project_id required' }, 400);
    if (
      !authorize(authz, {
        resourceType: 'memory',
        action: 'write',
        projectId,
        sensitivity: 'internal',
      })
    ) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const gw = c.get('gateway');
    try {
      if (gw) {
        const receipt = await gw.acceptWorkstreamReceipt({
          subjectId: actorSubjectId,
          workspaceId,
          projectId,
          receiptId: c.req.param('id'),
          expectedArtifactDigest: String(body.expected_artifact_digest ?? ''),
        });
        return c.json({ receipt, backend: 'supabase' });
      }
      const receipt = c.get('store').workstreams.accept({
        receiptId: c.req.param('id'),
        workspaceId,
        projectId,
        reviewerSubjectId: actorSubjectId,
        expectedArtifactDigest: String(body.expected_artifact_digest ?? ''),
      });
      return c.json({ receipt, backend: 'memory-store' });
    } catch (err) {
      return learningError(c, err);
    }
  });

  app.post('/v1/workstreams/receipts/:id/revoke', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const authz = c.get('authz');
    const actorSubjectId = String(body.actor_subject_id ?? authz.subjectId);
    if (authz.subjectId !== actorSubjectId) return c.json({ error: 'forbidden' }, 403);
    const workspaceId = String(body.workspace_id ?? seedWorkspace);
    const projectId = String(body.project_id ?? '');
    if (!projectId) return c.json({ error: 'project_id required' }, 400);
    if (
      !authorize(authz, {
        resourceType: 'memory',
        action: 'write',
        projectId,
        sensitivity: 'internal',
      })
    ) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const gw = c.get('gateway');
    try {
      if (gw) {
        const receipt = await gw.revokeWorkstreamReceipt({
          subjectId: actorSubjectId,
          workspaceId,
          projectId,
          receiptId: c.req.param('id'),
        });
        return c.json({ receipt, backend: 'supabase' });
      }
      const receipt = c.get('store').workstreams.revoke({
        receiptId: c.req.param('id'),
        workspaceId,
        projectId,
        actorSubjectId,
      });
      return c.json({ receipt, backend: 'memory-store' });
    } catch (err) {
      return learningError(c, err);
    }
  });

  return app;
}

function learningError(
  c: { json: (body: { error: string }, status: 400 | 403 | 404) => Response },
  err: unknown,
): Response {
  const message = err instanceof Error ? err.message : String(err);
  if (message.includes('forbidden') || message.includes('self-approval')) {
    return c.json({ error: message }, 403);
  }
  if (message.includes('not found')) return c.json({ error: message }, 404);
  return c.json({ error: message }, 400);
}

async function mutateLearning(
  c: {
    req: {
      param: (name: string) => string;
      json: () => Promise<unknown>;
    };
    get: (key: 'authz' | 'gateway' | 'store') => unknown;
    json: (body: unknown, status?: 400 | 403 | 404) => Response;
  },
  action: 'review' | 'promote' | 'revoke' | 'rollback',
): Promise<Response> {
  const body = ((await c.req.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
  const authz = c.get('authz') as AuthzContext;
  if (!authz.isOwner) return c.json({ error: 'forbidden' }, 403);
  const actorSubjectId = String(body.actor_subject_id ?? authz.subjectId);
  if (authz.subjectId !== actorSubjectId) return c.json({ error: 'forbidden' }, 403);
  const workspaceId = String(body.workspace_id ?? seedWorkspace);
  const projectId = String(body.project_id ?? '');
  if (!projectId) return c.json({ error: 'project_id required' }, 400);
  if (
    !authorize(authz, {
      resourceType: 'memory',
      action: 'write',
      projectId,
      sensitivity: 'internal',
    })
  ) {
    return c.json({ error: 'forbidden' }, 403);
  }
  const revisionId = c.req.param('id');
  const gw = c.get('gateway') as SupabaseMemoryGateway | null;
  const store = c.get('store') as MemoryStore;
  try {
    if (gw) {
      const revision =
        action === 'review'
          ? await gw.reviewLearningRevision({
              subjectId: actorSubjectId,
              workspaceId,
              projectId,
              revisionId,
              decision: body.decision === 'reject' ? 'reject' : 'approve',
              expectedDigest: String(body.expected_digest ?? ''),
              expectedArtifactDigest:
                typeof body.expected_artifact_digest === 'string'
                  ? body.expected_artifact_digest
                  : null,
            })
          : action === 'promote'
            ? await gw.promoteLearningRevision({
                subjectId: actorSubjectId,
                workspaceId,
                projectId,
                revisionId,
                expectedDigest: String(body.expected_digest ?? ''),
                expectedSha: typeof body.expected_sha === 'string' ? body.expected_sha : null,
                expectedArtifactDigest:
                  typeof body.expected_artifact_digest === 'string'
                    ? body.expected_artifact_digest
                    : null,
              })
            : action === 'revoke'
              ? await gw.revokeLearningRevision({
                  subjectId: actorSubjectId,
                  workspaceId,
                  projectId,
                  revisionId,
                })
              : await gw.rollbackLearningRevision({
                  subjectId: actorSubjectId,
                  workspaceId,
                  projectId,
                  revisionId,
                });
      return c.json({ revision, backend: 'supabase' });
    }
    const revision =
      action === 'review'
        ? store.learning.review({
            revisionId,
            workspaceId,
            projectId,
            reviewerSubjectId: actorSubjectId,
            decision: body.decision === 'reject' ? 'reject' : 'approve',
            expectedDigest: String(body.expected_digest ?? ''),
            expectedArtifactDigest:
              typeof body.expected_artifact_digest === 'string'
                ? body.expected_artifact_digest
                : null,
          })
        : action === 'promote'
          ? store.learning.promote({
              revisionId,
              workspaceId,
              projectId,
              actorSubjectId,
              expectedDigest: String(body.expected_digest ?? ''),
              expectedSha: typeof body.expected_sha === 'string' ? body.expected_sha : null,
              expectedArtifactDigest:
                typeof body.expected_artifact_digest === 'string'
                  ? body.expected_artifact_digest
                  : null,
            })
          : action === 'revoke'
            ? store.learning.revoke({
                revisionId,
                workspaceId,
                projectId,
                actorSubjectId,
              })
            : store.learning.rollback({
                revisionId,
                workspaceId,
                projectId,
                actorSubjectId,
              });
    return c.json({ revision, backend: 'memory-store' });
  } catch (err) {
    return learningError(c, err);
  }
}
