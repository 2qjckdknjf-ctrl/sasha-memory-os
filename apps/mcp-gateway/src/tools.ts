import {
  createSeededStore,
  type MemoryStore,
} from '@memory-os/domain';
import {
  createConfiguredVaultStore,
  type SupabaseMemoryGateway,
} from '@memory-os/db';
import { githubConnector } from '@memory-os/connector-github';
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
  runConnectorSync,
  type ConnectorCollection,
  type RegisteredConnector,
  type SyncCursor,
} from '@memory-os/connector-sdk';
import {
  createEmbeddingAdapter,
  createExtractionAdapter,
  buildProactiveConsolidationReason,
  collectConsolidationProposals,
  CONSOLIDATION_PROPOSAL_DETECTOR_SUBJECT,
  embedMemoryText,
  type HybridHitLike,
  isProposalOnlyApplyFlag,
  packSearchContext,
  planCandidateConsolidations,
  planProactiveConsolidation,
  projectContext,
  PROACTIVE_CONSOLIDATION_RULES_VERSION,
  rerankHitsHybrid,
  runBoundedAgenticRetrieval,
  SEARCH_RANKING_VERSION,
  SEARCH_RANKING_WEIGHTS_VERSION,
  searchMemoriesHybrid,
} from '@memory-os/retrieval';
import {
  decodeBase64Document,
  extractTextFromBytes,
  fetchPublicLink,
} from '@memory-os/ingestion';
import {
  applyExtractionSchema,
  buildProjectContextPack,
  captureDocumentSchema,
  captureLinkSchema,
  captureTextSchema,
  connectionCollectionExclusionSet,
  connectionCollectionItems,
  createDecisionSchema,
  createHandoffSchema,
  normalizeConnectionMetadata,
  oauthCompleteSchema,
  oauthStartSchema,
  selectedConnectionCollections,
  setConnectionStatusSchema,
  setMemoryStatusSchema,
  upsertConnectionSchema,
  AISTROYKA_PROJECT_ID,
  type ApplyExtractionInput,
} from '@memory-os/schemas';
import {
  authorize,
  buildProductionAgentAclEntries,
  resolveLocalSubject,
  type AuthzContext,
} from '@memory-os/authz';
import {
  recordSloObservation,
  type SloObservationOutcome,
} from '@memory-os/observability';
import { randomUUID } from 'node:crypto';
import {
  adaptToolSchemaForProfile,
  applyProfileDefaults,
  DEFAULT_PROJECT_ID,
  DEFAULT_WORKSPACE_ID,
  getMcpProfile,
  isToolAllowed,
  toolAnnotations,
  type McpProfileName,
} from './profile.js';

const defaultSdkConnectorRegistry = createConnectorRegistry([
  githubConnector,
  gmailConnector,
  googleDriveConnector,
  googleCalendarConnector,
]);

const OWNER_SUBJECT_ID = '33333333-3333-4333-8333-333333333301';
const ROMA_SUBJECT_ID = '33333333-3333-4333-8333-333333333304';
const PROACTIVE_CONSOLIDATION_PROJECT_ERROR =
  'project_id is required for proactive consolidation; never default to AISTROYKA';
const WRITE_RECEIPT_TOOL_NAMES = new Set<string>([
  'memory.store_decision',
  'handoff.create',
  'capture.text',
  'capture.document',
  'capture.link',
  'memory.set_status',
  'extraction.apply',
  'extraction.run',
]);

function mcpOutcomeForError(err: unknown): SloObservationOutcome {
  const message = err instanceof Error ? err.message : String(err);
  return /forbidden|not available|project|ambiguous|not found|workspace_id is required|text is required/i.test(
    message,
  )
    ? 'ok'
    : 'error';
}

function recordToolSlo(
  name: string,
  args: Record<string, unknown>,
  durationMs: number,
  outcome: SloObservationOutcome,
): void {
  if (name === 'memory.search') {
    recordSloObservation({
      targetId:
        args.retrieval_mode === 'agentic' ||
        (typeof args.agentic === 'object' && args.agentic !== null)
          ? 'search.agentic'
          : 'search.hybrid',
      durationMs,
      outcome,
    });
    return;
  }
  if (name === 'context.project') {
    recordSloObservation({
      targetId: 'project.state',
      durationMs,
      outcome,
    });
    return;
  }
  if (WRITE_RECEIPT_TOOL_NAMES.has(name)) {
    recordSloObservation({
      targetId: 'write.receipt',
      durationMs,
      outcome,
    });
  }
}

function localAuthzForSubject(
  subjectId: string,
  workspaceId: string = DEFAULT_WORKSPACE_ID,
): AuthzContext {
  const resolved = resolveLocalSubject({ subjectId, workspaceId });
  const effectiveSubjectId = resolved?.id ?? subjectId;
  const isOwner = effectiveSubjectId === OWNER_SUBJECT_ID;
  return {
    subjectId: effectiveSubjectId,
    workspaceId,
    isOwner,
    entries: [
      ...buildProductionAgentAclEntries(),
      {
        subjectId: ROMA_SUBJECT_ID,
        effect: 'allow',
        resourceType: 'memory',
        projectId: AISTROYKA_PROJECT_ID,
        actions: ['read', 'write'],
        sensitivityMax: 'internal',
      },
      {
        subjectId: ROMA_SUBJECT_ID,
        effect: 'allow',
        resourceType: 'project',
        projectId: AISTROYKA_PROJECT_ID,
        actions: ['read'],
        sensitivityMax: 'internal',
      },
      {
        subjectId: ROMA_SUBJECT_ID,
        effect: 'allow',
        resourceType: 'project_state',
        projectId: AISTROYKA_PROJECT_ID,
        actions: ['read'],
        sensitivityMax: 'internal',
      },
      {
        subjectId: ROMA_SUBJECT_ID,
        effect: 'allow',
        resourceType: 'handoff',
        projectId: AISTROYKA_PROJECT_ID,
        actions: ['read', 'write'],
        sensitivityMax: 'internal',
      },
    ],
  };
}

function canReadOfflineMemory(
  authz: AuthzContext,
  memory: {
    projectId: string | null;
    sensitivity: 'public' | 'internal' | 'personal' | 'confidential' | 'restricted';
  },
): boolean {
  return authorize(authz, {
    resourceType: 'memory',
    action: 'read',
    projectId: memory.projectId,
    sensitivity: memory.sensitivity,
  });
}

function filterReadableOfflineMemories(
  authz: AuthzContext,
  store: MemoryStore,
) {
  return [...store.memories.values()].filter((memory) =>
    canReadOfflineMemory(authz, memory),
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

function collectionDisplayName(collection: ConnectorCollection): string {
  const fullName = collection.metadata?.full_name;
  return typeof fullName === 'string' && fullName.trim().length > 0
    ? fullName
    : (collection.title ?? collection.name);
}

type ProjectCandidate = {
  id: string;
  slug: string;
  name: string;
  url?: string | null;
};

type ProjectResolution = {
  projectId: string | null;
  matchCount: number;
  candidates: ProjectCandidate[];
};

type LocalProjectCandidate = ProjectCandidate & {
  aliases?: string[];
};

const MIN_INFERRED_PROJECT_TOKEN_LENGTH = 5;

const LOCAL_PROJECT_CATALOG: LocalProjectCandidate[] = [
  {
    id: DEFAULT_PROJECT_ID,
    slug: 'sasha-memory-os',
    name: 'Sasha Memory OS',
    url: 'https://github.com/2qjckdknjf-ctrl/sasha-memory-os',
    aliases: ['sasha-memory-os', 'memory-os', 'memory_os', 'mamoruos'],
  },
  {
    id: AISTROYKA_PROJECT_ID,
    slug: 'aistroyka',
    name: 'AISTROYKA',
    url: 'https://github.com/aistroyka/core',
    aliases: ['aistroyka', 'ais'],
  },
];

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasBoundedProjectToken(text: string, token: string): boolean {
  const normalizedToken = token.trim().toLowerCase();
  if (normalizedToken.length < MIN_INFERRED_PROJECT_TOKEN_LENGTH) {
    return false;
  }
  const pattern = new RegExp(
    `(^|[^a-z0-9_-])${escapeRegExp(normalizedToken)}([^a-z0-9_-]|$)`,
    'i',
  );
  return pattern.test(text);
}

function extractOwnerRepoFromUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const pathname = new URL(url).pathname.replace(/^\/+|\/+$/g, '');
    return pathname || null;
  } catch {
    return null;
  }
}

function isKnownOwnerRepoRef(projectRef: string, projectHints: ProjectCandidate[]): boolean {
  const normalizedRef = projectRef.trim().toLowerCase();
  return projectHints.some((project) => {
    const ownerRepo = extractOwnerRepoFromUrl(project.url)?.toLowerCase();
    return (
      ownerRepo === normalizedRef ||
      project.slug.trim().toLowerCase() === normalizedRef ||
      project.name.trim().toLowerCase() === normalizedRef ||
      project.id.trim().toLowerCase() === normalizedRef
    );
  });
}

function localResolveProjectRef(projectRef: string | null | undefined): ProjectResolution {
  const normalizedRef = String(projectRef ?? '').trim().toLowerCase();
  if (!normalizedRef) {
    return { projectId: null, matchCount: 0, candidates: [] };
  }
  const candidates = LOCAL_PROJECT_CATALOG.filter((project) => {
    return (
      project.id.toLowerCase() === normalizedRef ||
      project.slug.toLowerCase() === normalizedRef ||
      project.name.toLowerCase() === normalizedRef ||
      (project.url?.toLowerCase() ?? '') === normalizedRef ||
      (project.aliases ?? []).some((alias) => alias.toLowerCase() === normalizedRef)
    );
  }).map(({ aliases: _aliases, ...project }) => project);
  return {
    projectId: candidates.length === 1 ? candidates[0]?.id ?? null : null,
    matchCount: candidates.length,
    candidates,
  };
}

function resolveActorSubjectId(args: Record<string, unknown>): string {
  const actorSubjectId = args.actor_subject_id ?? args.from_subject_id;
  return String(actorSubjectId ?? '');
}

function resolveWorkspaceId(args: Record<string, unknown>): string {
  return String(args.workspace_id ?? DEFAULT_WORKSPACE_ID);
}

async function loadProjectHints(
  gateway: SupabaseMemoryGateway | undefined,
  subjectId: string,
  workspaceId: string,
): Promise<ProjectCandidate[]> {
  if (!gateway) {
    return LOCAL_PROJECT_CATALOG.map(({ aliases: _aliases, ...project }) => project);
  }
  return gateway.listProjectHints(subjectId, workspaceId);
}

function extractProjectRefsFromArgs(
  args: Record<string, unknown>,
  projectHints: ProjectCandidate[],
): string[] {
  const refs = new Set<string>();
  const explicitRef = typeof args.project_id === 'string' ? args.project_id.trim() : '';
  if (explicitRef) {
    refs.add(explicitRef);
    return [...refs];
  }

  const textBits = [
    typeof args.title === 'string' ? args.title : null,
    typeof args.text === 'string' ? args.text : null,
    typeof args.content === 'string' ? args.content : null,
    typeof args.query === 'string' ? args.query : null,
    args.payload ? JSON.stringify(args.payload) : null,
  ]
    .filter((value): value is string => Boolean(value))
    .join('\n');

  if (!textBits.trim()) {
    return [...refs];
  }

  for (const match of textBits.matchAll(/https?:\/\/[^\s)]+/g)) {
    refs.add(match[0]);
  }
  for (const match of textBits.matchAll(/\b[\w.-]+\/[\w.-]+\b/g)) {
    if (isKnownOwnerRepoRef(match[0], projectHints)) {
      refs.add(match[0]);
    }
  }

  const lowered = textBits.toLowerCase();
  for (const project of projectHints) {
    if (hasBoundedProjectToken(lowered, project.slug)) {
      refs.add(project.slug);
    }
    const projectName = project.name.trim().toLowerCase();
    if (projectName && hasBoundedProjectToken(lowered, projectName)) {
      refs.add(project.name);
    }
  }

  return [...refs];
}

function formatProjectCandidates(candidates: ProjectCandidate[]): string {
  return candidates.map((candidate) => `${candidate.slug} (${candidate.name})`).join(', ');
}

async function resolveProjectForArgs(input: {
  gateway?: SupabaseMemoryGateway;
  args: Record<string, unknown>;
  requireProject: boolean;
}): Promise<string | null> {
  const subjectId = resolveActorSubjectId(input.args);
  const workspaceId = resolveWorkspaceId(input.args);
  const projectHints = await loadProjectHints(input.gateway, subjectId, workspaceId);
  const refs = extractProjectRefsFromArgs(input.args, projectHints);
  if (refs.length === 0) {
    if (input.requireProject) {
      throw new Error('project reference is required; pass project UUID or slug');
    }
    return null;
  }

  const matchedProjectIds = new Set<string>();
  const candidateMap = new Map<string, ProjectCandidate>();
  for (const ref of refs) {
    const resolution = input.gateway
      ? await input.gateway.resolveProjectRef({
          subjectId,
          workspaceId,
          projectRef: ref,
        })
      : localResolveProjectRef(ref);
    for (const candidate of resolution.candidates) {
      candidateMap.set(candidate.id, candidate);
    }
    if (resolution.matchCount > 1) {
      throw new Error(
        `project reference "${ref}" is ambiguous. Candidates: ${formatProjectCandidates(
          resolution.candidates,
        )}`,
      );
    }
    if (resolution.projectId) {
      matchedProjectIds.add(resolution.projectId);
    }
  }

  if (matchedProjectIds.size > 1) {
    throw new Error(
      `project reference is ambiguous. Candidates: ${formatProjectCandidates(
        [...candidateMap.values()],
      )}`,
    );
  }
  if (matchedProjectIds.size === 1) {
    return [...matchedProjectIds][0] ?? null;
  }
  if (input.requireProject) {
    throw new Error('project not found; pass a valid project UUID or slug from /projects');
  }
  return null;
}

async function resolveRequiredProjectId(
  gateway: SupabaseMemoryGateway | null,
  args: Record<string, unknown>,
): Promise<string> {
  const resolvedProjectId = await resolveProjectForArgs({
    gateway: gateway ?? undefined,
    args,
    requireProject: true,
  });
  if (!resolvedProjectId) {
    throw new Error('project reference is required; pass project UUID or slug');
  }
  return resolvedProjectId;
}

async function resolveExplicitProjectId(
  gateway: SupabaseMemoryGateway | null,
  args: Record<string, unknown>,
): Promise<string> {
  const explicitRef =
    typeof args.project_id === 'string' ? args.project_id.trim() : '';
  if (!explicitRef) {
    throw new Error(
      'project_id is required for bounded agentic retrieval; never default to AISTROYKA',
    );
  }
  const subjectId = resolveActorSubjectId(args);
  const workspaceId = resolveWorkspaceId(args);
  const resolution = gateway
    ? await gateway.resolveProjectRef({
        subjectId,
        workspaceId,
        projectRef: explicitRef,
      })
    : localResolveProjectRef(explicitRef);
  if (resolution.matchCount > 1) {
    throw new Error(
      `project reference "${explicitRef}" is ambiguous. Candidates: ${formatProjectCandidates(
        resolution.candidates,
      )}`,
    );
  }
  if (!resolution.projectId) {
    throw new Error('project not found; pass a valid project UUID or slug from /projects');
  }
  return resolution.projectId;
}

async function resolveExplicitConsolidationProjectId(
  gateway: SupabaseMemoryGateway | null,
  args: Record<string, unknown>,
): Promise<string> {
  const explicitRef =
    typeof args.project_id === 'string' ? args.project_id.trim() : '';
  if (!explicitRef) {
    throw new Error(PROACTIVE_CONSOLIDATION_PROJECT_ERROR);
  }
  const subjectId = resolveActorSubjectId(args);
  const workspaceId = resolveWorkspaceId(args);
  const resolution = gateway
    ? await gateway.resolveProjectRef({
        subjectId,
        workspaceId,
        projectRef: explicitRef,
      })
    : localResolveProjectRef(explicitRef);
  if (resolution.matchCount > 1) {
    throw new Error(
      `project reference "${explicitRef}" is ambiguous. Candidates: ${formatProjectCandidates(
        resolution.candidates,
      )}`,
    );
  }
  if (!resolution.projectId) {
    throw new Error('project not found; pass a valid project UUID or slug from /projects');
  }
  return resolution.projectId;
}

function resolveCollectionProjectId(
  metadata: Record<string, unknown> | undefined,
  collectionId: string | undefined,
): string | null {
  const normalized = normalizeConnectionMetadata(metadata);
  if (!collectionId) return null;
  return normalized.collections?.project_bindings?.[collectionId] ?? null;
}

async function discoverAndSeedConnectionProjects(
  gateway: SupabaseMemoryGateway,
  item: {
    id: string;
    connectorId: string;
    displayName?: string;
    vaultRef?: string | null;
    scopes?: string[];
    metadata?: Record<string, unknown>;
  },
  subjectId: string,
  workspaceId: string,
  connector: RegisteredConnector<any>,
) {
  if (typeof connector.lifecycle.discover !== 'function') {
    return item;
  }

  const vault = createConfiguredVaultStore({ gateway });
  const discovered = await runConnectorDiscover({
    connector,
    context: {
      account: {
        connectionId: item.id,
        connectorId: item.connectorId,
        displayName: item.displayName ?? item.connectorId,
        vaultRef: item.vaultRef ?? undefined,
        scopes: item.scopes ?? [],
        metadata: item.metadata,
      },
      workspaceId,
      vault,
    },
  });

  if (!discovered) return item;

  const refreshed = await gateway.refreshConnectionCollections({
    subjectId,
    connectionId: item.id,
    items: discovered.collections,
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
    return gateway.getConnection(subjectId, item.id);
  }

  await gateway.mergeConnectionProjectBindings({
    subjectId,
    connectionId: item.id,
    projectBindings,
  });
  return gateway.getConnection(subjectId, item.id);
}

async function ingestSdkConnectorDelta(
  gateway: SupabaseMemoryGateway,
  item: {
    connectorId: string;
    connectionId: string;
    displayName?: string;
    vaultRef?: string | null;
  },
  subjectId: string,
  workspaceId: string,
  projectId: string | null,
  connector: RegisteredConnector<any>,
) {
  const connection = await gateway.getConnection(subjectId, item.connectionId);
  const syncedConnection = await discoverAndSeedConnectionProjects(
    gateway,
    {
      id: connection.id,
      connectorId: connection.connectorId,
      displayName: connection.displayName,
      vaultRef: connection.vaultRef ?? undefined,
      scopes: connection.scopes ?? [],
      metadata: connection.metadata,
    },
    subjectId,
    workspaceId,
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
  for (const record of syncRun.records) {
    const resolvedProjectId =
      resolveCollectionProjectId(
        syncedConnection.metadata,
        record.externalObject.collectionId,
      ) ?? projectId;
    const captureResult = await gateway.captureText({
      subjectId,
      workspaceId,
      projectId: resolvedProjectId,
      title: record.capture.title,
      text: record.capture.text,
      idempotencyKey: record.capture.idempotencyKey,
      processNow: true,
      filename: record.capture.filename,
      mimeType: record.capture.mimeType,
    });
    await maybeEmbedMcpCapture(gateway, {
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
    note: syncRun.page.note ?? `${syncRun.manifest.id} connector sync completed`,
  };
}

async function maybeEmbedMcpCapture(
  gateway: SupabaseMemoryGateway,
  input: {
    subjectId: string;
    title: string;
    text: string;
    captureResult: { process?: { memoryId?: string | null } | null };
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
    return null;
  }
}

export const packageName = 'mcp-gateway' as const;

export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    openWorldHint?: boolean;
  };
}

export const mcpTools: McpTool[] = [
  {
    name: 'memory.search',
    description:
      'Hybrid RRF search over allowed memories with optional bounded agentic retrieval',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        project_id: { type: 'string' },
        include_history: { type: 'boolean' },
        recorded_after: { type: 'string' },
        recorded_before: { type: 'string' },
        retrieval_mode: { type: 'string', enum: ['hybrid', 'agentic'] },
        agentic: {
          type: 'object',
          properties: {
            max_steps: { type: 'number' },
            max_time_ms: { type: 'number' },
            max_tokens: { type: 'number' },
            max_cost_usd: { type: 'number' },
            min_evidence_hits: { type: 'number' },
          },
        },
        pack_context: { type: 'boolean' },
        max_context_chars: { type: 'number' },
        actor_subject_id: { type: 'string' },
      },
      required: ['query', 'actor_subject_id'],
    },
  },
  {
    name: 'context.project',
    description:
      'Compact project context pack with current goal, milestone, blockers, next work, freshness and citations',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
        max_tokens: { type: 'number' },
        actor_subject_id: { type: 'string' },
      },
      required: ['project_id', 'actor_subject_id'],
    },
  },
  {
    name: 'memory.store_decision',
    description: 'Store a verified decision with idempotency',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_id: { type: 'string' },
        project_id: { type: 'string' },
        title: { type: 'string' },
        content: { type: 'string' },
        actor_subject_id: { type: 'string' },
        idempotency_key: { type: 'string' },
        writeback: {
          type: 'object',
          properties: {
            kind: {
              type: 'string',
              enum: ['approved_decision', 'completed_milestone'],
            },
            approval: {
              type: 'object',
              properties: {
                source: {
                  type: 'string',
                  enum: ['explicit_user', 'verified_workflow'],
                },
                reference: { type: 'string' },
              },
              required: ['source', 'reference'],
            },
            evidence_refs: {
              type: 'array',
              items: { type: 'string' },
              minItems: 1,
              maxItems: 12,
            },
          },
          required: ['kind', 'approval', 'evidence_refs'],
        },
      },
      required: [
        'workspace_id',
        'project_id',
        'title',
        'content',
        'actor_subject_id',
        'idempotency_key',
      ],
    },
  },
  {
    name: 'handoff.create',
    description: 'Create agent handoff for a project',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_id: { type: 'string' },
        project_id: { type: 'string' },
        from_subject_id: { type: 'string' },
        to_subject_id: { type: 'string' },
        idempotency_key: { type: 'string' },
        payload: { type: 'object' },
      },
      required: [
        'workspace_id',
        'project_id',
        'from_subject_id',
        'idempotency_key',
        'payload',
      ],
    },
  },
  {
    name: 'connections.list',
    description: 'List connector accounts and health for a workspace',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_id: { type: 'string' },
        actor_subject_id: { type: 'string' },
      },
      required: ['workspace_id', 'actor_subject_id'],
    },
  },
  {
    name: 'connections.upsert',
    description: 'Connect or refresh a connector account',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_id: { type: 'string' },
        connector_id: { type: 'string' },
        display_name: { type: 'string' },
        scopes: { type: 'array', items: { type: 'string' } },
        status: { type: 'string' },
        actor_subject_id: { type: 'string' },
      },
      required: [
        'workspace_id',
        'connector_id',
        'display_name',
        'actor_subject_id',
      ],
    },
  },
  {
    name: 'connections.set_status',
    description: 'Revoke, reauth, or mark a connection degraded',
    inputSchema: {
      type: 'object',
      properties: {
        connection_id: { type: 'string' },
        status: { type: 'string' },
        last_error: { type: 'string' },
        actor_subject_id: { type: 'string' },
      },
      required: ['connection_id', 'status', 'actor_subject_id'],
    },
  },
  {
    name: 'capture.text',
    description: 'Capture plain text into quarantine → candidate memory',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_id: { type: 'string' },
        project_id: { type: 'string' },
        title: { type: 'string' },
        text: { type: 'string' },
        actor_subject_id: { type: 'string' },
        idempotency_key: { type: 'string' },
        process_now: { type: 'boolean' },
      },
      required: [
        'workspace_id',
        'project_id',
        'title',
        'text',
        'actor_subject_id',
        'idempotency_key',
      ],
    },
  },
  {
    name: 'connections.sync',
    description:
      'Enqueue connector_sync jobs, ingest vault-backed or stub deltas, mark jobs done',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_id: { type: 'string' },
        connection_id: { type: 'string' },
        actor_subject_id: { type: 'string' },
        project_id: { type: 'string' },
        complete_now: { type: 'boolean' },
      },
      required: ['workspace_id', 'actor_subject_id'],
    },
  },
  {
    name: 'oauth.start',
    description:
      'Start OAuth broker for a connector (returns authorizeUrl + state)',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_id: { type: 'string' },
        connector_id: { type: 'string' },
        display_name: { type: 'string' },
        scopes: { type: 'array', items: { type: 'string' } },
        redirect_uri: { type: 'string' },
        actor_subject_id: { type: 'string' },
      },
      required: [
        'workspace_id',
        'connector_id',
        'display_name',
        'actor_subject_id',
      ],
    },
  },
  {
    name: 'oauth.callback',
    description:
      'Complete OAuth: peek state → HTTP token exchange into vault → vault ref only in DB',
    inputSchema: {
      type: 'object',
      properties: {
        state: { type: 'string' },
        code: { type: 'string' },
        actor_subject_id: { type: 'string' },
      },
      required: ['state', 'actor_subject_id'],
    },
  },
  {
    name: 'consolidation.run',
    description: 'Plan/apply near-duplicate candidate consolidation (owner)',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_id: { type: 'string' },
        actor_subject_id: { type: 'string' },
        project_id: { type: 'string' },
        apply: { type: 'boolean' },
        limit: { type: 'number' },
        proactive: {
          type: 'boolean',
          description:
            'Run the bounded proactive project-scoped consolidation pass; requires project_id',
        },
        scan_limit: { type: 'number' },
        max_merges: { type: 'number' },
        max_conflicts: { type: 'number' },
        max_time_ms: { type: 'number' },
        reason: { type: 'string' },
        enqueue: {
          type: 'boolean',
          description: 'Also enqueue consolidate job + outbox event',
        },
      },
      required: ['workspace_id', 'actor_subject_id'],
    },
  },
  {
    name: 'outbox.list_pending',
    description: 'List unpublished outbox events for a workspace (owner ops)',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_id: { type: 'string' },
        actor_subject_id: { type: 'string' },
        event_type: { type: 'string' },
        limit: { type: 'number' },
      },
      required: ['workspace_id', 'actor_subject_id'],
    },
  },
  {
    name: 'jobs.dead_letter_stale',
    description: 'Mark queued/running jobs older than N minutes as dead_letter',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_id: { type: 'string' },
        actor_subject_id: { type: 'string' },
        older_than_minutes: { type: 'number' },
      },
      required: ['workspace_id', 'actor_subject_id'],
    },
  },
  {
    name: 'outbox.publish',
    description: 'Mark one outbox event as published (ops recovery)',
    inputSchema: {
      type: 'object',
      properties: {
        event_id: { type: 'string' },
        actor_subject_id: { type: 'string' },
        error: { type: 'string' },
      },
      required: ['event_id', 'actor_subject_id'],
    },
  },
  {
    name: 'memory.set_status',
    description: 'Approve/reject/retract/dispute a memory (owner or dispute)',
    inputSchema: {
      type: 'object',
      properties: {
        memory_id: { type: 'string' },
        status: { type: 'string' },
        reason: { type: 'string' },
        actor_subject_id: { type: 'string' },
      },
      required: ['memory_id', 'status', 'reason', 'actor_subject_id'],
    },
  },
  {
    name: 'memory.get',
    description: 'Fetch a single memory with full content (ACL-aware)',
    inputSchema: {
      type: 'object',
      properties: {
        memory_id: { type: 'string' },
        actor_subject_id: { type: 'string' },
      },
      required: ['memory_id', 'actor_subject_id'],
    },
  },
  {
    name: 'memory.embed',
    description: 'Recompute and persist embedding for a memory (owner)',
    inputSchema: {
      type: 'object',
      properties: {
        memory_id: { type: 'string' },
        workspace_id: { type: 'string' },
        actor_subject_id: { type: 'string' },
        title: { type: 'string' },
        text: { type: 'string' },
      },
      required: ['memory_id', 'workspace_id', 'actor_subject_id'],
    },
  },
  {
    name: 'memory.embed_missing',
    description:
      'Embed memories that lack a vector (owner; batch catch-up, default limit 25)',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_id: { type: 'string' },
        actor_subject_id: { type: 'string' },
        status: { type: 'string' },
        limit: { type: 'number' },
      },
      required: ['workspace_id', 'actor_subject_id'],
    },
  },
  {
    name: 'memory.export',
    description:
      'Owner portable dump of memories (full content; optional recorded_at window)',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_id: { type: 'string' },
        actor_subject_id: { type: 'string' },
        project_id: { type: 'string' },
        status: { type: 'string' },
        limit: { type: 'number' },
        recorded_after: { type: 'string' },
        recorded_before: { type: 'string' },
      },
      required: ['workspace_id', 'project_id', 'actor_subject_id'],
    },
  },
  {
    name: 'jobs.get',
    description: 'Fetch ingestion/processing job status by id',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string' },
        actor_subject_id: { type: 'string' },
      },
      required: ['job_id', 'actor_subject_id'],
    },
  },
  {
    name: 'extraction.preview',
    description:
      'Preview memory extraction candidates from text (does not persist)',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        text: { type: 'string' },
        actor_subject_id: { type: 'string' },
      },
      required: ['text', 'actor_subject_id'],
    },
  },
  {
    name: 'extraction.apply',
    description:
      'Persist extraction candidates as decisions or capture→candidate memories',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_id: { type: 'string' },
        project_id: { type: 'string' },
        actor_subject_id: { type: 'string' },
        sensitivity: { type: 'string' },
        idempotency_prefix: { type: 'string' },
        candidates: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              content: { type: 'string' },
              memoryType: { type: 'string' },
              confidence: { type: 'number' },
            },
          },
        },
      },
      required: [
        'workspace_id',
        'project_id',
        'actor_subject_id',
        'idempotency_prefix',
        'candidates',
      ],
    },
  },
  {
    name: 'extraction.run',
    description:
      'Extract candidates from text; optionally apply them (apply=true)',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        text: { type: 'string' },
        workspace_id: { type: 'string' },
        project_id: { type: 'string' },
        actor_subject_id: { type: 'string' },
        apply: { type: 'boolean' },
        idempotency_prefix: { type: 'string' },
        sensitivity: { type: 'string' },
      },
      required: ['text', 'actor_subject_id'],
    },
  },
  {
    name: 'capture.document',
    description:
      'Capture TXT/PDF/DOCX/image (OCR) / audio (STT) into candidate memory',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_id: { type: 'string' },
        project_id: { type: 'string' },
        title: { type: 'string' },
        filename: { type: 'string' },
        mime_type: { type: 'string' },
        content_base64: { type: 'string' },
        actor_subject_id: { type: 'string' },
        idempotency_key: { type: 'string' },
        process_now: { type: 'boolean' },
      },
      required: [
        'workspace_id',
        'project_id',
        'title',
        'filename',
        'content_base64',
        'actor_subject_id',
        'idempotency_key',
      ],
    },
  },
  {
    name: 'capture.link',
    description: 'Capture a public URL via SSRF-safe fetch into candidate memory',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_id: { type: 'string' },
        project_id: { type: 'string' },
        url: { type: 'string' },
        title: { type: 'string' },
        actor_subject_id: { type: 'string' },
        idempotency_key: { type: 'string' },
        process_now: { type: 'boolean' },
      },
      required: [
        'workspace_id',
        'project_id',
        'url',
        'actor_subject_id',
        'idempotency_key',
      ],
    },
  },
  {
    name: 'learning.propose',
    description:
      'Propose a sanitized skill, canonical master prompt, or verified-lesson revision (owner)',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_id: { type: 'string' },
        project_id: { type: 'string' },
        actor_subject_id: { type: 'string' },
        kind: { type: 'string', enum: ['skill', 'master_prompt', 'lesson'] },
        key: { type: 'string' },
        content: { type: 'string' },
        content_digest: { type: 'string' },
        tested_sha: { type: 'string' },
        source_sha: { type: 'string' },
        artifact_digest: { type: 'string' },
        failure_evidence: { type: 'string' },
        pass_after_evidence: { type: 'string' },
        tests_passed: { type: 'boolean' },
        source_status: { type: 'string' },
        scope: { type: 'string' },
        allowed_principal_ids: { type: 'array', items: { type: 'string' } },
        expires_at: { type: 'string' },
        rollback_parent_id: { type: 'string' },
        labels: { type: 'array', items: { type: 'string' } },
        idempotency_key: { type: 'string' },
        sanitized: { type: 'boolean' },
      },
      required: [
        'workspace_id',
        'project_id',
        'actor_subject_id',
        'kind',
        'content',
        'scope',
        'idempotency_key',
        'sanitized',
      ],
    },
  },
  {
    name: 'learning.review',
    description: 'Independently approve or reject a learning revision (owner)',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_id: { type: 'string' },
        project_id: { type: 'string' },
        actor_subject_id: { type: 'string' },
        revision_id: { type: 'string' },
        decision: { type: 'string', enum: ['approve', 'reject'] },
        expected_digest: { type: 'string' },
        expected_artifact_digest: { type: 'string' },
      },
      required: [
        'workspace_id',
        'project_id',
        'actor_subject_id',
        'revision_id',
        'decision',
        'expected_digest',
      ],
    },
  },
  {
    name: 'learning.promote',
    description:
      'Promote an independently approved learning revision; replay returns the same artifact',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_id: { type: 'string' },
        project_id: { type: 'string' },
        actor_subject_id: { type: 'string' },
        revision_id: { type: 'string' },
        expected_digest: { type: 'string' },
        expected_sha: { type: 'string' },
        expected_artifact_digest: { type: 'string' },
      },
      required: [
        'workspace_id',
        'project_id',
        'actor_subject_id',
        'revision_id',
        'expected_digest',
      ],
    },
  },
  {
    name: 'learning.resolve',
    description:
      'Return the principal-allowed promoted learning revision; latest/trusted labels do not raise rights',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_id: { type: 'string' },
        project_id: { type: 'string' },
        actor_subject_id: { type: 'string' },
        kind: { type: 'string', enum: ['skill', 'master_prompt', 'lesson'] },
        key: { type: 'string' },
        label: { type: 'string' },
      },
      required: ['workspace_id', 'project_id', 'actor_subject_id', 'kind', 'key'],
    },
  },
  {
    name: 'learning.revoke',
    description: 'Revoke a learning revision so consumers stop resolving it (owner)',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_id: { type: 'string' },
        project_id: { type: 'string' },
        actor_subject_id: { type: 'string' },
        revision_id: { type: 'string' },
      },
      required: ['workspace_id', 'project_id', 'actor_subject_id', 'revision_id'],
    },
  },
  {
    name: 'learning.rollback',
    description:
      'Roll back to the parent revision without restoring a revoked grant (owner)',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_id: { type: 'string' },
        project_id: { type: 'string' },
        actor_subject_id: { type: 'string' },
        revision_id: { type: 'string' },
      },
      required: ['workspace_id', 'project_id', 'actor_subject_id', 'revision_id'],
    },
  },
  {
    name: 'workstream.propose',
    description:
      'Propose an isolated experimental workstream receipt; snapshot text and secrets are rejected',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_id: { type: 'string' },
        project_id: { type: 'string' },
        actor_subject_id: { type: 'string' },
        workstream_id: { type: 'string' },
        task_id: { type: 'string' },
        agent_principal_id: { type: 'string' },
        branch: { type: 'string' },
        run_id: { type: 'string' },
        source_snapshot_digest: { type: 'string' },
        artifact_digest: { type: 'string' },
        verdict: { type: 'string', enum: ['pass', 'fail', 'unknown', 'not_run'] },
        metrics: { type: 'object' },
        source_memory_id: { type: 'string' },
        idempotency_key: { type: 'string' },
        snapshot_text: { type: 'string' },
      },
      required: [
        'workspace_id',
        'project_id',
        'actor_subject_id',
        'workstream_id',
        'task_id',
        'branch',
        'run_id',
        'source_snapshot_digest',
        'artifact_digest',
        'verdict',
        'idempotency_key',
      ],
    },
  },
  {
    name: 'workstream.get',
    description:
      'Read one workstream receipt as the workspace owner or the receipt principal',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_id: { type: 'string' },
        project_id: { type: 'string' },
        actor_subject_id: { type: 'string' },
        receipt_id: { type: 'string' },
      },
      required: ['workspace_id', 'project_id', 'actor_subject_id', 'receipt_id'],
    },
  },
  {
    name: 'workstream.accept',
    description:
      'Independently accept a passing experimental receipt; the author cannot accept it',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_id: { type: 'string' },
        project_id: { type: 'string' },
        actor_subject_id: { type: 'string' },
        receipt_id: { type: 'string' },
        expected_artifact_digest: { type: 'string' },
      },
      required: [
        'workspace_id',
        'project_id',
        'actor_subject_id',
        'receipt_id',
        'expected_artifact_digest',
      ],
    },
  },
  {
    name: 'workstream.revoke',
    description: 'Revoke a workstream receipt so the next read fails',
    inputSchema: {
      type: 'object',
      properties: {
        workspace_id: { type: 'string' },
        project_id: { type: 'string' },
        actor_subject_id: { type: 'string' },
        receipt_id: { type: 'string' },
      },
      required: ['workspace_id', 'project_id', 'actor_subject_id', 'receipt_id'],
    },
  },
];

export function createMcpHandlers(options?: {
  store?: MemoryStore;
  gateway?: SupabaseMemoryGateway | null;
  profile?: McpProfileName | string | null;
  connectorRegistry?: ConnectorRegistry;
}) {
  const store = options?.store ?? createSeededStore();
  const gateway = options?.gateway ?? null;
  const profile = getMcpProfile(options?.profile);
  const connectorRegistry = options?.connectorRegistry ?? defaultSdkConnectorRegistry;
  const tools: McpTool[] = mcpTools
    .filter((tool) => isToolAllowed(profile, tool.name))
    .map((tool) => ({
      ...tool,
      inputSchema: adaptToolSchemaForProfile(profile, tool.inputSchema),
      annotations: toolAnnotations(tool.name),
    }));


  async function applyExtraction(input: ApplyExtractionInput) {
    const created: Array<{
      index: number;
      memoryType: string;
      memoryId?: string;
      mode: 'decision' | 'capture';
      error?: string;
    }> = [];
    for (let i = 0; i < input.candidates.length; i += 1) {
      const candidate = input.candidates[i]!;
      const idempotencyKey = `${input.idempotency_prefix}:${i}`;
      try {
        if (candidate.memoryType === 'decision') {
          if (gateway) {
            const memory = await gateway.createDecision({
              subjectId: input.actor_subject_id,
              workspaceId: input.workspace_id,
              projectId: input.project_id,
              title: candidate.title,
              content: candidate.content,
              idempotencyKey,
              confidence: candidate.confidence,
              sensitivity: input.sensitivity,
            });
            created.push({
              index: i,
              memoryType: candidate.memoryType,
              memoryId: String((memory as { id?: string }).id ?? ''),
              mode: 'decision',
            });
          } else {
            const memory = store.createDecision({
              workspaceId: input.workspace_id,
              projectId: input.project_id,
              title: candidate.title,
              content: candidate.content,
              actorSubjectId: input.actor_subject_id,
              idempotencyKey,
              confidence: candidate.confidence,
              sensitivity: input.sensitivity,
            });
            created.push({
              index: i,
              memoryType: candidate.memoryType,
              memoryId: memory.id,
              mode: 'decision',
            });
          }
        } else if (gateway) {
          const captureResult = await gateway.captureText({
            subjectId: input.actor_subject_id,
            workspaceId: input.workspace_id,
            projectId: input.project_id,
            title: candidate.title,
            text: candidate.content,
            idempotencyKey,
            sensitivity: input.sensitivity,
            processNow: true,
          });
          await maybeEmbedMcpCapture(gateway, {
            subjectId: input.actor_subject_id,
            title: candidate.title,
            text: candidate.content,
            captureResult,
          });
          const memoryId =
            captureResult.process?.memoryId ??
            (captureResult as { memoryId?: string }).memoryId;
          created.push({
            index: i,
            memoryType: candidate.memoryType,
            memoryId: memoryId ? String(memoryId) : undefined,
            mode: 'capture',
          });
        } else {
          const result = store.captureText({
            workspaceId: input.workspace_id,
            projectId: input.project_id,
            title: candidate.title,
            text: candidate.content,
            actorSubjectId: input.actor_subject_id,
            idempotencyKey,
            sensitivity: input.sensitivity,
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
    return {
      applied: ok,
      failed: created.length - ok,
      items: created,
      backend: gateway ? ('supabase' as const) : ('memory-store' as const),
    };
  }

  return {
    tools,
    profile: profile.name,
    instructions: profile.instructions,
    backend: gateway ? ('supabase' as const) : ('memory-store' as const),
    async call(name: string, rawArgs: Record<string, unknown>) {
      const startedAt = Date.now();
      const execute = async () => {
        if (!isToolAllowed(profile, name)) {
          throw new Error(
            `Tool ${name} is not available on MCP profile '${profile.name}'`,
          );
        }
        const args = applyProfileDefaults(profile, rawArgs, name);
        switch (name) {
        case 'memory.search': {
          const query = String(args.query ?? '');
          const subjectId = String(args.actor_subject_id);
          const workspaceId = String(args.workspace_id ?? DEFAULT_WORKSPACE_ID);
          const authz = localAuthzForSubject(subjectId, workspaceId);
          const recordedAfter = args.recorded_after
            ? String(args.recorded_after)
            : undefined;
          const recordedBefore = args.recorded_before
            ? String(args.recorded_before)
            : undefined;
          const pack = Boolean(args.pack_context);
          const maxContextChars =
            typeof args.max_context_chars === 'number'
              ? args.max_context_chars
              : undefined;
          const retrievalMode =
            args.retrieval_mode === 'agentic' ||
            (typeof args.agentic === 'object' && args.agentic !== null)
              ? 'agentic'
              : 'hybrid';
          const searchOnce: (input: {
            query: string;
            projectId?: string;
            includeHistory: boolean;
          }) => Promise<HybridHitLike[]> = async (input) => {
            const projectId =
              typeof input.projectId === 'string' && input.projectId.trim()
                ? input.projectId.trim()
                : undefined;
            if (gateway) {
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
              const raw = await gateway.search({
                subjectId,
                query: input.query,
                projectId,
                includeHistory: input.includeHistory,
                queryEmbedding,
                recordedAfter,
                recordedBefore,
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
                recordedAfter,
                recordedBefore,
              });
            }
            const personalizationByMemoryId =
              store.listEffectiveMemoryPersonalizations({
                actorSubjectId: subjectId,
                projectId: projectId ?? null,
              });
            return searchMemoriesHybrid(
              filterReadableOfflineMemories(authz, store),
              input.query,
              {
                projectId,
                includeHistory: input.includeHistory,
                recordedAfter,
                recordedBefore,
                personalizationByMemoryId,
              },
            );
          };
          if (retrievalMode === 'agentic') {
            const resolvedProjectId = await resolveExplicitProjectId(
              gateway,
              args,
            );
            const agenticArgs =
              typeof args.agentic === 'object' && args.agentic !== null
                ? (args.agentic as Record<string, unknown>)
                : {};
            const result = await runBoundedAgenticRetrieval({
              query,
              projectId: resolvedProjectId,
              search: searchOnce,
              budget: {
                maxSteps:
                  typeof agenticArgs.max_steps === 'number'
                    ? agenticArgs.max_steps
                    : undefined,
                maxTimeMs:
                  typeof agenticArgs.max_time_ms === 'number'
                    ? agenticArgs.max_time_ms
                    : undefined,
                maxTokens:
                  typeof agenticArgs.max_tokens === 'number'
                    ? agenticArgs.max_tokens
                    : undefined,
                maxCostUsd:
                  typeof agenticArgs.max_cost_usd === 'number'
                    ? agenticArgs.max_cost_usd
                    : undefined,
                minEvidenceHits:
                  typeof agenticArgs.min_evidence_hits === 'number'
                    ? agenticArgs.min_evidence_hits
                    : undefined,
              },
              recordedAfter,
              recordedBefore,
              maxContextChars: pack ? maxContextChars : undefined,
            });
            const auditState = {
              mode: 'agentic',
              query,
              projectId: resolvedProjectId,
              includeHistory: Boolean(args.include_history),
              recordedAfter: recordedAfter ?? null,
              recordedBefore: recordedBefore ?? null,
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
                status:
                  typeof hit.memory.status === 'string' ? hit.memory.status : null,
                projectId:
                  'projectId' in hit.memory &&
                  typeof hit.memory.projectId === 'string'
                    ? hit.memory.projectId
                    : 'project_id' in hit.memory &&
                        typeof hit.memory.project_id === 'string'
                      ? hit.memory.project_id
                      : null,
                score: Number(hit.score),
              })),
            };
            if (gateway) {
              await gateway.appendAuditEvent({
                subjectId,
                workspaceId,
                action: 'retrieval.agentic_search.completed',
                objectType: 'agentic_retrieval',
                objectId: randomUUID(),
                reason: result.stopReason,
                afterState: auditState,
              });
            } else {
              store.createAuditEvent({
                workspaceId,
                actorSubjectId: subjectId,
                action: 'retrieval.agentic_search.completed',
                objectType: 'agentic_retrieval',
                objectId: randomUUID(),
                reason: result.stopReason,
                afterState: auditState,
              });
            }
            return {
              hits: result.hits,
              ranking: result.ranking,
              rankingVersion: result.rankingVersion,
              rankingWeightsVersion: result.rankingWeightsVersion,
              ...(pack
                ? { context: result.context }
                : {}),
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
            };
          }
          const resolvedProjectId = await resolveProjectForArgs({
            gateway: gateway ?? undefined,
            args,
            requireProject: false,
          });
          const hits = await searchOnce({
            query,
            projectId: resolvedProjectId ?? undefined,
            includeHistory: Boolean(args.include_history),
          });
          return {
            hits,
            ranking: 'hybrid-rrf',
            rankingVersion: SEARCH_RANKING_VERSION,
            rankingWeightsVersion: SEARCH_RANKING_WEIGHTS_VERSION,
            ...(pack
              ? { context: packSearchContext(hits, { maxChars: maxContextChars }) }
              : {}),
          };
        }
        case 'context.project': {
          const projectId = await resolveProjectForArgs({
            gateway: gateway ?? undefined,
            args,
            requireProject: true,
          });
          if (!projectId) {
            throw new Error('project reference is required; pass project UUID or slug');
          }
          const maxTokens = args.max_tokens === undefined
            ? undefined
            : Number(args.max_tokens);
          if (gateway) {
            const raw = await gateway.projectContext(
              String(args.actor_subject_id),
              projectId,
            );
            return buildProjectContextPack(raw, { projectId, maxTokens });
          }
          const authz = localAuthzForSubject(
            String(args.actor_subject_id),
            String(args.workspace_id ?? DEFAULT_WORKSPACE_ID),
          );
          if (
            !authorize(authz, {
              resourceType: 'memory',
              action: 'read',
              projectId,
              sensitivity: 'internal',
            })
          ) {
            throw new Error('forbidden');
          }
          const raw = {
            ...projectContext(filterReadableOfflineMemories(authz, store), projectId),
            state: authorize(authz, {
              resourceType: 'project_state',
              action: 'read',
              projectId,
            })
              ? store.getProjectState(projectId)
              : null,
            latest_handoff: authorize(authz, {
              resourceType: 'handoff',
              action: 'read',
              projectId,
            })
              ? store.latestHandoff(projectId)
              : null,
          };
          return buildProjectContextPack(raw, { projectId, maxTokens });
        }
        case 'memory.store_decision': {
          const resolvedProjectId = await resolveProjectForArgs({
            gateway: gateway ?? undefined,
            args,
            requireProject: true,
          });
          if (!resolvedProjectId) {
            throw new Error('project reference is required; pass project UUID or slug');
          }
          const input = createDecisionSchema.parse({
            ...args,
            project_id: resolvedProjectId,
          });
          if (input.writeback) {
            if (!gateway) {
              throw new Error(
                'automatic ChatGPT writeback requires the Supabase gateway',
              );
            }
            return gateway.chatgptWritebackDecision({
              subjectId: input.actor_subject_id,
              workspaceId: input.workspace_id,
              projectId: resolvedProjectId,
              title: input.title,
              content: input.content,
              idempotencyKey: input.idempotency_key,
              writeback: input.writeback,
              importance: input.importance,
              confidence: input.confidence,
              sensitivity: input.sensitivity,
              rationale: input.rationale,
            });
          }
          if (gateway) {
            return gateway.createDecision({
              subjectId: input.actor_subject_id,
              workspaceId: input.workspace_id,
              projectId: input.project_id,
              title: input.title,
              content: input.content,
              idempotencyKey: input.idempotency_key,
              importance: input.importance,
              confidence: input.confidence,
              sensitivity: input.sensitivity,
            });
          }
          return store.createDecision({
            workspaceId: input.workspace_id,
            projectId: input.project_id,
            title: input.title,
            content: input.content,
            actorSubjectId: input.actor_subject_id,
            idempotencyKey: input.idempotency_key,
            importance: input.importance,
            confidence: input.confidence,
            sensitivity: input.sensitivity,
          });
        }
        case 'handoff.create': {
          const resolvedProjectId = await resolveProjectForArgs({
            gateway: gateway ?? undefined,
            args,
            requireProject: true,
          });
          if (!resolvedProjectId) {
            throw new Error('project reference is required; pass project UUID or slug');
          }
          const input = createHandoffSchema.parse({
            ...args,
            project_id: resolvedProjectId,
          });
          if (gateway) {
            return gateway.createHandoff({
              subjectId: input.from_subject_id,
              workspaceId: input.workspace_id,
              projectId: input.project_id,
              toSubjectId: input.to_subject_id,
              payload: input.payload,
            });
          }
          return store.createHandoff({
            workspaceId: input.workspace_id,
            projectId: input.project_id,
            fromSubjectId: input.from_subject_id,
            toSubjectId: input.to_subject_id,
            sessionId: input.session_id,
            payload: input.payload,
          });
        }
        case 'connections.list': {
          if (!gateway) {
            return {
              connections: [
                {
                  connectorId: 'github',
                  displayName: 'AISTROYKA repos',
                  status: 'connected',
                },
              ],
            };
          }
          return {
            connections: await gateway.listConnections(
              String(args.actor_subject_id),
              String(args.workspace_id),
            ),
          };
        }
        case 'connections.upsert': {
          const input = upsertConnectionSchema.parse(args);
          if (!gateway) {
            return {
              id: crypto.randomUUID(),
              connectorId: input.connector_id,
              displayName: input.display_name,
              status: input.status,
              scopes: input.scopes,
            };
          }
          return gateway.upsertConnection({
            subjectId: input.actor_subject_id,
            workspaceId: input.workspace_id,
            connectorId: input.connector_id,
            displayName: input.display_name,
            scopes: input.scopes,
            status: input.status,
            metadata: input.metadata,
          });
        }
        case 'connections.set_status': {
          const input = setConnectionStatusSchema.parse({
            status: args.status,
            last_error: args.last_error,
            actor_subject_id: args.actor_subject_id,
          });
          if (!gateway) {
            return {
              id: String(args.connection_id),
              status: input.status,
              lastError: input.last_error ?? null,
            };
          }
          return gateway.setConnectionStatus({
            subjectId: input.actor_subject_id,
            connectionId: String(args.connection_id),
            status: input.status,
            lastError: input.last_error,
          });
        }
        case 'capture.text': {
          const resolvedProjectId = await resolveProjectForArgs({
            gateway: gateway ?? undefined,
            args,
            requireProject: true,
          });
          if (!resolvedProjectId) {
            throw new Error('project reference is required; pass project UUID or slug');
          }
          const input = captureTextSchema.parse({
            ...args,
            project_id: resolvedProjectId,
          });
          if (gateway) {
            const result = await gateway.captureText({
              subjectId: input.actor_subject_id,
              workspaceId: input.workspace_id,
              projectId: input.project_id,
              title: input.title,
              text: input.text,
              idempotencyKey: input.idempotency_key,
              sensitivity: input.sensitivity,
              processNow: input.process_now,
            });
            const embedding = await maybeEmbedMcpCapture(gateway, {
              subjectId: input.actor_subject_id,
              title: input.title,
              text: input.text,
              captureResult: result,
            });
            return { ...result, embedding };
          }
          return store.captureText({
            workspaceId: input.workspace_id,
            projectId: input.project_id,
            title: input.title,
            text: input.text,
            actorSubjectId: input.actor_subject_id,
            idempotencyKey: input.idempotency_key,
            sensitivity: input.sensitivity,
          });
        }
        case 'oauth.start': {
          const input = oauthStartSchema.parse(args);
          const authorizeBase = resolveAuthorizeBase(input.connector_id);
          if (!gateway) {
            const state = randomUUID().replace(/-/g, '');
            return {
              state,
              connectionId: randomUUID(),
              authorizeUrl: `stub://oauth/${input.connector_id}?state=${state}`,
              backend: 'memory-store',
            };
          }
          return {
            ...(await gateway.oauthStart({
              subjectId: input.actor_subject_id,
              workspaceId: input.workspace_id,
              connectorId: input.connector_id,
              displayName: input.display_name,
              scopes: input.scopes,
              redirectUri: input.redirect_uri,
              authorizeBase,
            })),
            backend: 'supabase',
          };
        }
        case 'oauth.callback': {
          const input = oauthCompleteSchema.parse(args);
          const code = input.code ?? '';
          const codeFingerprint = fingerprintAuthorizationCode(code);
          if (!gateway) {
            return {
              status: 'connected',
              tokenPersisted: false,
              vaultRef: `vault:local/connectors/stub/${input.state}`,
              exchangeMode: 'stub',
              codeFingerprint,
              backend: 'memory-store',
            };
          }
          const peeked = await gateway.oauthPeekState({
            subjectId: input.actor_subject_id,
            state: input.state,
          });
          const vault = createConfiguredVaultStore({ gateway });
          const exchange = await exchangeAuthorizationCode({
            connectorId: peeked.connectorId,
            connectionId: peeked.connectionId,
            code,
            redirectUri: peeked.redirectUri,
            vault,
          });
          const result = await gateway.oauthCompleteStub({
            subjectId: input.actor_subject_id,
            state: input.state,
            codeFingerprint: exchange.codeFingerprint ?? codeFingerprint,
            exchangeMode: exchange.exchangeMode,
          });
          return {
            ...result,
            vaultRef: exchange.vaultRef,
            tokenPersisted: false,
            exchangeMode: exchange.exchangeMode,
            codeFingerprint: exchange.codeFingerprint,
            clientIdConfigured: exchange.clientIdConfigured,
            clientSecretConfigured: exchange.clientSecretConfigured,
            backend: 'supabase',
          };
        }
        case 'connections.sync': {
          if (!gateway) {
            return {
              count: 0,
              enqueued: [],
              completed: [],
              captured: 0,
              backend: 'memory-store',
              note: 'connector sync requires supabase backend',
            };
          }
          const subjectId = String(args.actor_subject_id);
          const workspaceId = String(args.workspace_id);
          const projectId = args.project_id
            ? String(args.project_id)
            : null;
          const completeNow = args.complete_now !== false;
          const result = await gateway.enqueueConnectorSync({
            subjectId,
            workspaceId,
            connectionId: args.connection_id
              ? String(args.connection_id)
              : null,
          });
          const completed: Array<Record<string, unknown>> = [];
          let captured = 0;
          if (completeNow) {
            for (const item of result.enqueued ?? []) {
              if (!item.jobId) continue;
              try {
                const sdkConnector = connectorRegistry.get(item.connectorId);
                let pullMode = 'none';
                let note = 'unsupported connector';
                if (sdkConnector) {
                  const ingested = await ingestSdkConnectorDelta(
                    gateway,
                    item,
                    subjectId,
                    workspaceId,
                    projectId,
                    sdkConnector,
                  );
                  captured += ingested.captured;
                  pullMode = ingested.pullMode;
                  note = ingested.note;
                }
                const outcome = resolveConnectorSyncOutcome({ pullMode, note });
                completed.push({
                  ...(await gateway.completeConnectorSync({
                    subjectId,
                    jobId: item.jobId,
                    status: outcome.status,
                    error: outcome.error,
                  })),
                  pullMode,
                  note,
                });
              } catch (err) {
                completed.push(
                  await gateway.completeConnectorSync({
                    subjectId,
                    jobId: item.jobId,
                    status: 'failed',
                    error: err instanceof Error ? err.message : String(err),
                  }),
                );
              }
            }
          }
          return { ...result, completed, captured };
        }
        case 'consolidation.run': {
          const subjectId = String(args.actor_subject_id);
          const workspaceId = String(args.workspace_id);
          const apply = args.apply === true;
          const proposalOnly = isProposalOnlyApplyFlag(
            typeof args.apply === 'boolean' ? args.apply : undefined,
          );
          const proactive = args.proactive === true;
          if (proactive) {
            const resolvedProjectId = await resolveExplicitConsolidationProjectId(
              gateway,
              args,
            );
            const runId = randomUUID();
            const scanLimit =
              typeof args.scan_limit === 'number'
                ? args.scan_limit
                : typeof args.limit === 'number'
                  ? args.limit
                  : 100;
            if (!gateway) {
              const candidates = [...store.memories.values()]
                .filter((m) => m.workspaceId === workspaceId)
                .filter((m) => m.projectId === resolvedProjectId)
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
                maxMerges:
                  typeof args.max_merges === 'number' ? args.max_merges : undefined,
                maxConflicts:
                  typeof args.max_conflicts === 'number'
                    ? args.max_conflicts
                    : undefined,
                maxTimeMs:
                  typeof args.max_time_ms === 'number' ? args.max_time_ms : undefined,
              });
              const proposals = collectConsolidationProposals({
                candidates,
                mergeCandidates: plan.mergeCandidates,
                detectedConflicts: plan.detectedConflicts,
                proposalOnly,
              });
              const persistedConflictIds: string[] = [];
              for (const conflict of proposals) {
                const persisted = store.upsertMemoryConflict({
                  workspaceId,
                  projectId: resolvedProjectId,
                  conflictKey: conflict.key,
                  title: conflict.title,
                  reason: conflict.reason,
                  memoryIds: conflict.memoryIds,
                  evidence: conflict.evidence,
                  detectorVersion: PROACTIVE_CONSOLIDATION_RULES_VERSION,
                  actorSubjectId: CONSOLIDATION_PROPOSAL_DETECTOR_SUBJECT,
                });
                persistedConflictIds.push(persisted.id);
                store.createAuditEvent({
                  workspaceId,
                  actorSubjectId: subjectId,
                  action: 'memory_conflict.detected',
                  objectType: 'memory_conflict',
                  objectId: persisted.id,
                  reason: conflict.reason,
                  afterState: {
                    runId,
                    projectId: resolvedProjectId,
                    rulesVersion: PROACTIVE_CONSOLIDATION_RULES_VERSION,
                    conflictKey: conflict.key,
                    title: conflict.title,
                    reason: conflict.reason,
                    memoryIds: conflict.memoryIds,
                    evidence: conflict.evidence,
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
                    store.supersedeMemory({
                      duplicateId: pair.duplicateId,
                      keeperId: pair.keeperId,
                      reason,
                      actorSubjectId: subjectId,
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
              const audit = store.createAuditEvent({
                workspaceId,
                actorSubjectId: subjectId,
                action: apply
                  ? 'consolidation.proactive.completed'
                  : 'consolidation.proactive.planned',
                objectType: 'consolidation_run',
                objectId: runId,
                reason: 'project-scoped proactive consolidation',
                afterState: {
                  runId,
                  projectId: resolvedProjectId,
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
              return {
                runId,
                projectId: resolvedProjectId,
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
                stopReason: plan.stopReason,
                exhausted: plan.exhausted,
                verifiedWrites: 0,
                auditEventId: audit.id,
                backend: 'memory-store',
              };
            }
            let jobMeta: {
              jobId: string;
              eventId: string;
              idempotencyKey: string;
              projectId?: string | null;
              mode?: string | null;
            } | null = null;
            if (args.enqueue) {
              jobMeta = await gateway.enqueueConsolidation({
                subjectId,
                workspaceId,
                projectId: resolvedProjectId,
                proactive: true,
                reason: args.reason ? String(args.reason) : null,
              });
            }
            const rows = await gateway.listMemories({
              subjectId,
              workspaceId,
              projectId: resolvedProjectId,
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
              maxMerges:
                typeof args.max_merges === 'number' ? args.max_merges : undefined,
              maxConflicts:
                typeof args.max_conflicts === 'number'
                  ? args.max_conflicts
                  : undefined,
              maxTimeMs:
                typeof args.max_time_ms === 'number' ? args.max_time_ms : undefined,
            });
            const proposals = collectConsolidationProposals({
              candidates: candidateRows,
              mergeCandidates: plan.mergeCandidates,
              detectedConflicts: plan.detectedConflicts,
              proposalOnly,
            });
            const persistedConflictIds: string[] = [];
            for (const conflict of proposals) {
              const persisted = await gateway.upsertMemoryConflict({
                subjectId,
                workspaceId,
                projectId: resolvedProjectId,
                conflictKey: conflict.key,
                title: conflict.title,
                reason: conflict.reason,
                memoryIds: conflict.memoryIds,
                evidence: conflict.evidence,
                detectorVersion: PROACTIVE_CONSOLIDATION_RULES_VERSION,
                detectedBySubject: CONSOLIDATION_PROPOSAL_DETECTOR_SUBJECT,
              });
              persistedConflictIds.push(persisted.id);
              await gateway.appendAuditEvent({
                subjectId,
                workspaceId,
                action: 'memory_conflict.detected',
                objectType: 'memory_conflict',
                objectId: persisted.id,
                reason: conflict.reason,
                afterState: {
                  runId,
                  projectId: resolvedProjectId,
                  rulesVersion: PROACTIVE_CONSOLIDATION_RULES_VERSION,
                  conflictKey: conflict.key,
                  title: conflict.title,
                  reason: conflict.reason,
                  memoryIds: conflict.memoryIds,
                  evidence: conflict.evidence,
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
                  await gateway.supersedeMemory({
                    subjectId,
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
              await gateway.completeConsolidation({
                subjectId,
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
            const audit = await gateway.appendAuditEvent({
              subjectId,
              workspaceId,
              action: apply
                ? 'consolidation.proactive.completed'
                : 'consolidation.proactive.planned',
              objectType: 'consolidation_run',
              objectId: runId,
              reason: 'project-scoped proactive consolidation',
              afterState: {
                runId,
                projectId: resolvedProjectId,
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
            return {
              runId,
              projectId: resolvedProjectId,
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
              stopReason: plan.stopReason,
              exhausted: plan.exhausted,
              verifiedWrites: 0,
              auditEventId: audit.id,
              backend: 'supabase',
              job: jobMeta,
            };
          }
          if (!gateway) {
            const candidates = [...store.memories.values()]
              .filter((m) => m.status === 'candidate')
              .map((m) => ({
                id: m.id,
                title: m.title,
                content: m.content,
                status: m.status,
                recordedAt: m.recordedAt,
                projectId: m.projectId,
              }));
            const planned = await planCandidateConsolidations(candidates);
            const applied = [];
            if (apply) {
              for (const pair of planned) {
                applied.push(
                  store.supersedeMemory({
                    duplicateId: pair.duplicateId,
                    keeperId: pair.keeperId,
                    reason: `consolidation: ${pair.reason}`,
                    actorSubjectId: subjectId,
                  }),
                );
              }
            }
            return {
              scanned: candidates.length,
              planned: planned.length,
              pairs: planned,
              applied,
              backend: 'memory-store',
            };
          }
          let jobMeta: {
            jobId: string;
            eventId: string;
            idempotencyKey: string;
          } | null = null;
          if (args.enqueue) {
            jobMeta = await gateway.enqueueConsolidation({
              subjectId,
              workspaceId,
            });
          }
          const rows = await gateway.listMemories({
            subjectId,
            workspaceId,
            status: 'candidate',
            limit: typeof args.limit === 'number' ? args.limit : 100,
          });
          const planned = await planCandidateConsolidations(
            rows.map((row) => ({
              id: row.id,
              title: row.title,
              content: row.content,
              status: row.status,
              recordedAt: row.recordedAt,
              embedding: Array.isArray(row.embedding) ? row.embedding : null,
                projectId: row.projectId,
            })),
          );
          const applied = [];
          const failed = [];
          if (apply) {
            for (const pair of planned) {
              try {
                applied.push(
                  await gateway.supersedeMemory({
                    subjectId,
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
            await gateway.completeConsolidation({
              subjectId,
              jobId: jobMeta.jobId,
              status,
              error:
                status === 'failed'
                  ? failed
                      .map((f) => String(f.error))
                      .join('; ')
                      .slice(0, 500)
                  : null,
            });
          }
          return {
            scanned: rows.length,
            planned: planned.length,
            pairs: planned,
            applied,
            failed,
            backend: 'supabase',
            job: jobMeta,
          };
        }
        case 'outbox.list_pending': {
          if (!gateway) {
            return { count: 0, events: [], backend: 'memory-store' };
          }
          return {
            ...(await gateway.listOutboxPending({
              subjectId: String(args.actor_subject_id),
              workspaceId: String(args.workspace_id),
              eventType: args.event_type ? String(args.event_type) : null,
              limit: typeof args.limit === 'number' ? args.limit : 50,
            })),
            backend: 'supabase',
          };
        }
        case 'jobs.dead_letter_stale': {
          if (!gateway) {
            return {
              deadLettered: 0,
              backend: 'memory-store',
              note: 'dead-letter requires supabase backend',
            };
          }
          return {
            ...(await gateway.deadLetterStaleJobs({
              subjectId: String(args.actor_subject_id),
              workspaceId: String(args.workspace_id),
              olderThanMinutes:
                typeof args.older_than_minutes === 'number'
                  ? args.older_than_minutes
                  : 60,
            })),
            backend: 'supabase',
          };
        }
        case 'outbox.publish': {
          if (!gateway) {
            return {
              id: String(args.event_id),
              publishedAt: new Date().toISOString(),
              backend: 'memory-store',
            };
          }
          return {
            ...(await gateway.publishOutboxEvent({
              subjectId: String(args.actor_subject_id),
              eventId: String(args.event_id),
              error: args.error ? String(args.error) : null,
            })),
            backend: 'supabase',
          };
        }
        case 'memory.get': {
          const memoryId = String(args.memory_id);
          const subjectId = String(args.actor_subject_id);
          if (gateway) {
            return {
              memory: await gateway.getMemory({ subjectId, memoryId }),
              backend: 'supabase',
            };
          }
          const memory = store.memories.get(memoryId);
          if (!memory) throw new Error('memory not found');
          const authz = localAuthzForSubject(
            subjectId,
            String(args.workspace_id ?? DEFAULT_WORKSPACE_ID),
          );
          if (!canReadOfflineMemory(authz, memory)) {
            throw new Error('forbidden');
          }
          return {
            memory: {
              id: memory.id,
              title: memory.title,
              content: memory.content,
              status: memory.status,
              sensitivity: memory.sensitivity,
              memoryType: memory.memoryType,
              projectId: memory.projectId,
              recordedAt: memory.recordedAt,
              metadata: memory.metadata,
            },
            backend: 'memory-store',
          };
        }
        case 'memory.embed': {
          if (!gateway) {
            return {
              error: 'supabase gateway required for embed persist',
              backend: 'memory-store',
            };
          }
          const memoryId = String(args.memory_id);
          const subjectId = String(args.actor_subject_id);
          if (!args.workspace_id) {
            throw new Error('workspace_id is required');
          }
          let title = args.title ? String(args.title) : '';
          let text = args.text ? String(args.text) : '';
          if (!title || !text) {
            const hit = await gateway.getMemory({ subjectId, memoryId });
            title = title || hit.title;
            text = text || hit.content;
          }
          const embedded = await embedMemoryText(title, text);
          if (embedded.vector.length === 0) {
            throw new Error('empty embedding vector');
          }
          return {
            ...(await gateway.setMemoryEmbedding({
              subjectId,
              memoryId,
              embedding: embedded.vector,
              engine: embedded.engine,
            })),
            backend: 'supabase',
          };
        }
        case 'memory.export': {
          const subjectId = String(args.actor_subject_id);
          const workspaceId = String(args.workspace_id);
          const projectId = await resolveExplicitProjectId(gateway, args);
          const ownerId = '33333333-3333-4333-8333-333333333301';
          if (subjectId !== ownerId) {
            throw new Error('memory.export requires owner actor');
          }
          const limit = Math.min(
            Math.max(Number(args.limit ?? 200) || 200, 1),
            500,
          );
          const recordedAfter = args.recorded_after
            ? String(args.recorded_after)
            : null;
          const recordedBefore = args.recorded_before
            ? String(args.recorded_before)
            : null;
          const exportedAt = new Date().toISOString();
          if (gateway) {
            const listed = await gateway.listMemories({
              subjectId,
              workspaceId,
              projectId,
              status: args.status ? String(args.status) : null,
              limit,
              recordedAfter,
              recordedBefore,
            });
            const memories = [];
            for (const row of listed) {
              memories.push(
                await gateway.getMemory({ subjectId, memoryId: row.id }),
              );
            }
            return {
              format: 'memory-os.export.memories.v1',
              exportedAt,
              workspaceId,
              subjectId,
              count: memories.length,
              memories,
              recordedAfter,
              recordedBefore,
              backend: 'supabase',
            };
          }
          const memories = [...store.memories.values()]
            .filter((m) => {
              if (m.projectId !== projectId) {
                return false;
              }
              if (args.status && m.status !== String(args.status)) return false;
              if (recordedAfter && m.recordedAt < recordedAfter) return false;
              if (recordedBefore && m.recordedAt > recordedBefore) return false;
              return true;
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
          return {
            format: 'memory-os.export.memories.v1',
            exportedAt,
            workspaceId,
            subjectId,
            count: memories.length,
            memories,
            recordedAfter,
            recordedBefore,
            backend: 'memory-store',
          };
        }
        case 'jobs.get': {
          const jobId = String(args.job_id);
          const subjectId = String(args.actor_subject_id);
          if (!gateway) {
            return { id: jobId, status: 'succeeded', backend: 'memory-store' };
          }
          const job = await gateway.getJob(subjectId, jobId);
          if (!job) throw new Error('job not found');
          return { job, backend: 'supabase' };
        }
        case 'extraction.preview': {
          const text = String(args.text ?? '').trim();
          if (!text) throw new Error('text is required');
          const result = await createExtractionAdapter().extract({
            title: args.title ? String(args.title) : undefined,
            text,
          });
          return {
            ...result,
            actor_subject_id: String(args.actor_subject_id),
            preview: true,
          };
        }
        case 'extraction.apply': {
          const resolvedProjectId = await resolveRequiredProjectId(gateway, args);
          return applyExtraction(
            applyExtractionSchema.parse({
              ...args,
              project_id: resolvedProjectId,
            }),
          );
        }
        case 'extraction.run': {
          const text = String(args.text ?? '').trim();
          if (!text) throw new Error('text is required');
          const preview = await createExtractionAdapter().extract({
            title: args.title ? String(args.title) : undefined,
            text,
          });
          const apply = Boolean(args.apply);
          if (!apply) {
            return {
              ...preview,
              actor_subject_id: String(args.actor_subject_id),
              preview: true,
              applied: false,
            };
          }
          const resolvedProjectId = await resolveRequiredProjectId(gateway, args);
          const applied = await applyExtraction(
            applyExtractionSchema.parse({
              workspace_id: args.workspace_id,
              project_id: resolvedProjectId,
              actor_subject_id: args.actor_subject_id,
              sensitivity: args.sensitivity,
              idempotency_prefix:
                args.idempotency_prefix ?? `extract-run-${Date.now()}`,
              candidates: preview.candidates,
            }),
          );
          return {
            ...preview,
            preview: false,
            applied: true,
            apply: applied,
          };
        }
        case 'memory.embed_missing': {
          if (!gateway) {
            return {
              error: 'supabase gateway required for embed persist',
              backend: 'memory-store',
            };
          }
          const subjectId = String(args.actor_subject_id);
          const workspaceId = String(args.workspace_id);
          const limit = Math.min(
            Math.max(Number(args.limit ?? 25) || 25, 1),
            100,
          );
          const rows = await gateway.listMemories({
            subjectId,
            workspaceId,
            status: args.status ? String(args.status) : null,
            limit: 200,
          });
          const missing = rows.filter(
            (row) => !Array.isArray(row.embedding) || row.embedding.length === 0,
          );
          const batch = missing.slice(0, limit);
          const results: Array<{
            memoryId: string;
            dims: number;
            engine: string;
          }> = [];
          const failed: Array<{ memoryId: string; error: string }> = [];
          for (const row of batch) {
            try {
              const full = await gateway.getMemory({
                subjectId,
                memoryId: row.id,
              });
              const vec = await embedMemoryText(full.title, full.content);
              if (vec.vector.length === 0) {
                failed.push({
                  memoryId: row.id,
                  error: 'empty embedding vector',
                });
                continue;
              }
              const saved = await gateway.setMemoryEmbedding({
                subjectId,
                memoryId: row.id,
                embedding: vec.vector,
                engine: vec.engine,
              });
              results.push({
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
          return {
            scanned: rows.length,
            missing: missing.length,
            embedded: results.length,
            failed,
            results,
            backend: 'supabase',
          };
        }
        case 'memory.set_status': {
          const input = setMemoryStatusSchema.parse({
            status: args.status,
            reason: args.reason,
            actor_subject_id: args.actor_subject_id,
          });
          if (gateway) {
            return gateway.setMemoryStatus({
              subjectId: input.actor_subject_id,
              memoryId: String(args.memory_id),
              status: input.status,
              reason: input.reason,
            });
          }
          const updated = store.setMemoryStatus({
            memoryId: String(args.memory_id),
            status: input.status,
            reason: input.reason,
            actorSubjectId: input.actor_subject_id,
          });
          return {
            id: updated.id,
            status: updated.status,
            title: updated.title,
            reason: input.reason,
          };
        }
        case 'capture.document': {
          const resolvedProjectId = await resolveRequiredProjectId(gateway, args);
          const input = captureDocumentSchema.parse({
            ...args,
            project_id: resolvedProjectId,
          });
          const parsed = await extractTextFromBytes({
            filename: input.filename,
            mimeType: input.mime_type,
            bytes: decodeBase64Document(input.content_base64),
          });
          const text = [
            `Source file: ${parsed.filename} (${parsed.mimeType})`,
            parsed.engine !== 'native' ? `OCR engine: ${parsed.engine}` : null,
            '',
            parsed.text,
          ]
            .filter((line) => line !== null)
            .join('\n');
          if (gateway) {
            const captureResult = await gateway.captureText({
              subjectId: input.actor_subject_id,
              workspaceId: input.workspace_id,
              projectId: input.project_id,
              title: input.title,
              text,
              idempotencyKey: input.idempotency_key,
              sensitivity: input.sensitivity,
              processNow: input.process_now,
              filename: parsed.filename,
              mimeType: parsed.mimeType,
            });
            const embedding = await maybeEmbedMcpCapture(gateway, {
              subjectId: input.actor_subject_id,
              title: input.title,
              text,
              captureResult,
            });
            return {
              ...captureResult,
              extractedChars: parsed.text.length,
              engine: parsed.engine,
              embedding,
            };
          }
          return {
            ...store.captureText({
              workspaceId: input.workspace_id,
              projectId: input.project_id,
              title: input.title,
              text,
              actorSubjectId: input.actor_subject_id,
              idempotencyKey: input.idempotency_key,
              sensitivity: input.sensitivity,
            }),
            extractedChars: parsed.text.length,
            engine: parsed.engine,
          };
        }
        case 'capture.link': {
          const resolvedProjectId = await resolveRequiredProjectId(gateway, args);
          const input = captureLinkSchema.parse({
            ...args,
            project_id: resolvedProjectId,
          });
          const fetched = await fetchPublicLink(input.url);
          const title = input.title ?? fetched.title;
          const text = [
            `Source URL: ${fetched.finalUrl}`,
            fetched.contentType ? `Content-Type: ${fetched.contentType}` : null,
            '',
            fetched.text,
          ]
            .filter((line) => line !== null)
            .join('\n');
          if (gateway) {
            const captureResult = await gateway.captureText({
              subjectId: input.actor_subject_id,
              workspaceId: input.workspace_id,
              projectId: input.project_id,
              title,
              text,
              idempotencyKey: input.idempotency_key,
              sensitivity: input.sensitivity,
              processNow: input.process_now,
              filename: fetched.finalUrl,
              mimeType: 'text/html',
            });
            const embedding = await maybeEmbedMcpCapture(gateway, {
              subjectId: input.actor_subject_id,
              title,
              text,
              captureResult,
            });
            return { ...captureResult, embedding };
          }
          return store.captureText({
            workspaceId: input.workspace_id,
            projectId: input.project_id,
            title,
            text,
            actorSubjectId: input.actor_subject_id,
            idempotencyKey: input.idempotency_key,
            sensitivity: input.sensitivity,
          });
        }
        case 'learning.propose':
        case 'learning.review':
        case 'learning.promote':
        case 'learning.resolve':
        case 'learning.revoke':
        case 'learning.rollback': {
          return callLearningTool(name, args, store, gateway);
        }
        case 'workstream.propose':
        case 'workstream.get':
        case 'workstream.accept':
        case 'workstream.revoke': {
          return callWorkstreamTool(name, args, store, gateway);
        }
        default: {
          const _exhaustive: never = name as never;
          throw new Error(`Unknown tool: ${_exhaustive}`);
        }
      }
      };
      try {
        const result = await execute();
        const durationMs = Date.now() - startedAt;
        recordSloObservation({
          targetId: 'mcp.availability',
          durationMs,
        });
        recordToolSlo(name, rawArgs, durationMs, 'ok');
        return result;
      } catch (err) {
        const durationMs = Date.now() - startedAt;
        const outcome = mcpOutcomeForError(err);
        recordSloObservation({
          targetId: 'mcp.availability',
          durationMs,
          outcome,
        });
        recordToolSlo(name, rawArgs, durationMs, outcome);
        throw err;
      }
    },
  };
}

async function callLearningTool(
  name:
    | 'learning.propose'
    | 'learning.review'
    | 'learning.promote'
    | 'learning.resolve'
    | 'learning.revoke'
    | 'learning.rollback',
  args: Record<string, unknown>,
  store: MemoryStore,
  gateway: SupabaseMemoryGateway | null,
) {
  const subjectId = String(args.actor_subject_id);
  const workspaceId = String(args.workspace_id ?? DEFAULT_WORKSPACE_ID);
  const projectId = String(args.project_id ?? '');
  const authz = localAuthzForSubject(subjectId, workspaceId);
  if (name !== 'learning.resolve' && name !== 'learning.propose' && !authz.isOwner) {
    throw new Error('forbidden');
  }
  if (!projectId) throw new Error('project_id required');
  if (
    name === 'learning.resolve' &&
    !authorize(authz, {
      resourceType: 'memory',
      action: 'read',
      projectId,
      sensitivity: 'internal',
    })
  ) {
    throw new Error('forbidden');
  }
  if (
    name === 'learning.propose' &&
    !authorize(authz, {
      resourceType: 'memory',
      action: 'write',
      projectId,
      sensitivity: 'internal',
    })
  ) {
    throw new Error('forbidden');
  }
  if (
    (name === 'learning.review' ||
      name === 'learning.promote' ||
      name === 'learning.revoke' ||
      name === 'learning.rollback') &&
    !authorize(authz, {
      resourceType: 'memory',
      action: 'write',
      projectId,
      sensitivity: 'internal',
    })
  ) {
    throw new Error('forbidden');
  }

  switch (name) {
    case 'learning.propose': {
      if (gateway) {
        return gateway.proposeLearningRevision({
          subjectId,
          workspaceId,
          projectId,
          kind: String(args.kind ?? ''),
          key: String(args.key ?? ''),
          content: String(args.content ?? ''),
          contentDigest: typeof args.content_digest === 'string' ? args.content_digest : null,
          testedSha: typeof args.tested_sha === 'string' ? args.tested_sha : null,
          sourceSha: typeof args.source_sha === 'string' ? args.source_sha : null,
          artifactDigest: typeof args.artifact_digest === 'string' ? args.artifact_digest : null,
          failureEvidence:
            typeof args.failure_evidence === 'string' ? args.failure_evidence : null,
          passAfterEvidence:
            typeof args.pass_after_evidence === 'string' ? args.pass_after_evidence : null,
          testsPassed: args.tests_passed === true,
          sourceStatus: typeof args.source_status === 'string' ? args.source_status : 'candidate',
          scope: String(args.scope ?? ''),
          allowedPrincipalIds: Array.isArray(args.allowed_principal_ids)
            ? args.allowed_principal_ids.map(String)
            : [],
          expiresAt: typeof args.expires_at === 'string' ? args.expires_at : null,
          rollbackParentId:
            typeof args.rollback_parent_id === 'string' ? args.rollback_parent_id : null,
          labels: Array.isArray(args.labels) ? args.labels.map(String) : [],
          idempotencyKey: String(args.idempotency_key ?? ''),
          sanitized: args.sanitized === true,
        });
      }
      return store.learning.propose({
        workspaceId,
        projectId,
        kind: String(args.kind ?? '') as 'skill' | 'master_prompt' | 'lesson',
        key: String(args.key ?? ''),
        content: String(args.content ?? ''),
        contentDigest: typeof args.content_digest === 'string' ? args.content_digest : undefined,
        testedSha: typeof args.tested_sha === 'string' ? args.tested_sha : null,
        sourceSha: typeof args.source_sha === 'string' ? args.source_sha : null,
        artifactDigest: typeof args.artifact_digest === 'string' ? args.artifact_digest : null,
        failureEvidence: typeof args.failure_evidence === 'string' ? args.failure_evidence : null,
        passAfterEvidence:
          typeof args.pass_after_evidence === 'string' ? args.pass_after_evidence : null,
        testsPassed: args.tests_passed === true,
        sourceStatus:
          typeof args.source_status === 'string'
            ? (args.source_status as 'verified' | 'candidate' | 'disputed' | 'retracted')
            : 'candidate',
        authorSubjectId: subjectId,
        scope: String(args.scope ?? ''),
        allowedPrincipalIds: Array.isArray(args.allowed_principal_ids)
          ? args.allowed_principal_ids.map(String)
          : [],
        expiresAt: typeof args.expires_at === 'string' ? args.expires_at : null,
        rollbackParentId:
          typeof args.rollback_parent_id === 'string' ? args.rollback_parent_id : null,
        labels: Array.isArray(args.labels) ? args.labels.map(String) : [],
        idempotencyKey: String(args.idempotency_key ?? ''),
        sanitized: args.sanitized === true,
      });
    }
    case 'learning.review': {
      const revisionId = String(args.revision_id ?? '');
      const decision = args.decision === 'reject' ? 'reject' : 'approve';
      const expectedDigest = String(args.expected_digest ?? '');
      if (gateway) {
        return gateway.reviewLearningRevision({
          subjectId,
          workspaceId,
          projectId,
          revisionId,
          decision,
          expectedDigest,
          expectedArtifactDigest:
            typeof args.expected_artifact_digest === 'string'
              ? args.expected_artifact_digest
              : null,
        });
      }
      return store.learning.review({
        revisionId,
        workspaceId,
        projectId,
        reviewerSubjectId: subjectId,
        decision,
        expectedDigest,
        expectedArtifactDigest:
          typeof args.expected_artifact_digest === 'string'
            ? args.expected_artifact_digest
            : null,
      });
    }
    case 'learning.promote': {
      const revisionId = String(args.revision_id ?? '');
      const expectedDigest = String(args.expected_digest ?? '');
      const expectedSha = typeof args.expected_sha === 'string' ? args.expected_sha : null;
      if (gateway) {
        return gateway.promoteLearningRevision({
          subjectId,
          workspaceId,
          projectId,
          revisionId,
          expectedDigest,
          expectedSha,
          expectedArtifactDigest:
            typeof args.expected_artifact_digest === 'string'
              ? args.expected_artifact_digest
              : null,
        });
      }
      return store.learning.promote({
        revisionId,
        workspaceId,
        projectId,
        actorSubjectId: subjectId,
        expectedDigest,
        expectedSha,
        expectedArtifactDigest:
          typeof args.expected_artifact_digest === 'string'
            ? args.expected_artifact_digest
            : null,
      });
    }
    case 'learning.resolve': {
      if (gateway) {
        return gateway.resolveLearningRevision({
          subjectId,
          workspaceId,
          projectId,
          kind: String(args.kind ?? ''),
          key: String(args.key ?? ''),
          requestedLabel: typeof args.label === 'string' ? args.label : null,
        });
      }
      return store.learning.resolve({
        workspaceId,
        projectId,
        kind: String(args.kind ?? '') as 'skill' | 'master_prompt' | 'lesson',
        key: String(args.key ?? ''),
        principalSubjectId: subjectId,
        requestedLabel: typeof args.label === 'string' ? args.label : null,
      });
    }
    case 'learning.revoke': {
      const revisionId = String(args.revision_id ?? '');
      if (gateway) {
        return gateway.revokeLearningRevision({
          subjectId,
          workspaceId,
          projectId,
          revisionId,
        });
      }
      return store.learning.revoke({
        revisionId,
        workspaceId,
        projectId,
        actorSubjectId: subjectId,
      });
    }
    case 'learning.rollback': {
      const revisionId = String(args.revision_id ?? '');
      if (gateway) {
        return gateway.rollbackLearningRevision({
          subjectId,
          workspaceId,
          projectId,
          revisionId,
        });
      }
      return store.learning.rollback({
        revisionId,
        workspaceId,
        projectId,
        actorSubjectId: subjectId,
      });
    }
    default: {
      const _exhaustive: never = name;
      throw new Error(`Unknown tool: ${_exhaustive}`);
    }
  }
}

function boundedWorkstreamMetrics(value: unknown): Record<string, number> {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('workstream metrics must be finite numbers');
  }
  const metrics: Record<string, number> = {};
  for (const [key, metric] of Object.entries(value as Record<string, unknown>)) {
    if (typeof metric !== 'number' || !Number.isFinite(metric)) {
      throw new Error('workstream metrics must be finite numbers');
    }
    metrics[key] = metric;
  }
  return metrics;
}

async function callWorkstreamTool(
  name: 'workstream.propose' | 'workstream.get' | 'workstream.accept' | 'workstream.revoke',
  args: Record<string, unknown>,
  store: MemoryStore,
  gateway: SupabaseMemoryGateway | null,
) {
  const subjectId = String(args.actor_subject_id);
  const workspaceId = String(args.workspace_id ?? DEFAULT_WORKSPACE_ID);
  const projectId = String(args.project_id ?? '');
  const authz = localAuthzForSubject(subjectId, workspaceId);
  if (!projectId) throw new Error('project_id required');

  switch (name) {
    case 'workstream.propose': {
      if (
        !authorize(authz, {
          resourceType: 'memory',
          action: 'write',
          projectId,
          sensitivity: 'internal',
        })
      ) {
        throw new Error('forbidden');
      }
      const agentPrincipalId =
        typeof args.agent_principal_id === 'string' && args.agent_principal_id.trim()
          ? args.agent_principal_id
          : subjectId;
      if (!authz.isOwner && subjectId !== agentPrincipalId) {
        throw new Error('forbidden');
      }
      const input = {
        subjectId,
        workspaceId,
        projectId,
        workstreamId: String(args.workstream_id ?? ''),
        taskId: String(args.task_id ?? ''),
        agentPrincipalId,
        branch: String(args.branch ?? ''),
        runId: String(args.run_id ?? ''),
        sourceSnapshotDigest: String(args.source_snapshot_digest ?? ''),
        artifactDigest: String(args.artifact_digest ?? ''),
        verdict: String(args.verdict ?? ''),
        metrics: boundedWorkstreamMetrics(args.metrics),
        sourceMemoryId: typeof args.source_memory_id === 'string' ? args.source_memory_id : null,
        idempotencyKey: String(args.idempotency_key ?? ''),
        snapshotText: typeof args.snapshot_text === 'string' ? args.snapshot_text : null,
      };
      if (gateway) return gateway.proposeWorkstreamReceipt(input);
      return store.workstreams.propose({
        workspaceId,
        projectId,
        workstreamId: input.workstreamId,
        taskId: input.taskId,
        agentPrincipalId,
        branch: input.branch,
        runId: input.runId,
        sourceSnapshotDigest: input.sourceSnapshotDigest,
        artifactDigest: input.artifactDigest,
        verdict: input.verdict as 'pass' | 'fail' | 'unknown' | 'not_run',
        metrics: input.metrics,
        sourceMemoryId: input.sourceMemoryId,
        authorSubjectId: subjectId,
        idempotencyKey: input.idempotencyKey,
        snapshotText: input.snapshotText,
      });
    }
    case 'workstream.get': {
      if (
        !authorize(authz, {
          resourceType: 'memory',
          action: 'read',
          projectId,
          sensitivity: 'internal',
        })
      ) {
        throw new Error('forbidden');
      }
      const receiptId = String(args.receipt_id ?? '');
      if (gateway) {
        return gateway.getWorkstreamReceipt({
          subjectId,
          workspaceId,
          projectId,
          receiptId,
        });
      }
      return store.workstreams.get({
        receiptId,
        workspaceId,
        projectId,
        principalSubjectId: subjectId,
      });
    }
    case 'workstream.accept': {
      if (!authz.isOwner) throw new Error('forbidden');
      if (
        !authorize(authz, {
          resourceType: 'memory',
          action: 'write',
          projectId,
          sensitivity: 'internal',
        })
      ) {
        throw new Error('forbidden');
      }
      const receiptId = String(args.receipt_id ?? '');
      const expectedArtifactDigest = String(args.expected_artifact_digest ?? '');
      if (gateway) {
        return gateway.acceptWorkstreamReceipt({
          subjectId,
          workspaceId,
          projectId,
          receiptId,
          expectedArtifactDigest,
        });
      }
      return store.workstreams.accept({
        receiptId,
        workspaceId,
        projectId,
        reviewerSubjectId: subjectId,
        expectedArtifactDigest,
      });
    }
    case 'workstream.revoke': {
      if (
        !authorize(authz, {
          resourceType: 'memory',
          action: 'write',
          projectId,
          sensitivity: 'internal',
        })
      ) {
        throw new Error('forbidden');
      }
      const receiptId = String(args.receipt_id ?? '');
      if (gateway) {
        return gateway.revokeWorkstreamReceipt({
          subjectId,
          workspaceId,
          projectId,
          receiptId,
        });
      }
      return store.workstreams.revoke({
        receiptId,
        workspaceId,
        projectId,
        actorSubjectId: subjectId,
      });
    }
    default: {
      const _exhaustive: never = name;
      throw new Error(`Unknown tool: ${_exhaustive}`);
    }
  }
}
