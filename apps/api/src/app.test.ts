import { describe, expect, it, vi } from 'vitest';
import { createConnectorRegistry } from '@memory-os/connector-sdk';
import { createSeededStore, MemoryStore, type MemoryRecord } from '@memory-os/domain';
import {
  getSloBudgetSnapshot,
  resetSloObservations,
} from '@memory-os/observability';
import {
  SEARCH_RANKING_VERSION,
  SEARCH_RANKING_WEIGHTS_VERSION,
} from '@memory-os/retrieval';
import { buildProjectContextPack } from '@memory-os/schemas';
import { createApp } from './app.js';

const projectId = '44444444-4444-4444-8444-444444444401';
const memoryOsProjectId = '44444444-4444-4444-8444-444444444402';
const otherProjectId = '44444444-4444-4444-8444-444444444420';
const workspaceId = '11111111-1111-4111-8111-111111111111';
const owner = '33333333-3333-4333-8333-333333333301';
const cursor = '33333333-3333-4333-8333-333333333303';
const chatgpt = '33333333-3333-4333-8333-333333333302';
const roma = '33333333-3333-4333-8333-333333333304';

function seedAppleTransferredMemory(
  store: MemoryStore,
  input: {
    memoryId: string;
    title: string;
    source: 'companion_app' | 'share_extension' | 'document_picker' | 'photo_library';
    kind: 'text' | 'file' | 'photo' | 'video' | 'url';
    itemId: string;
    filename?: string;
    text?: string;
    sensitivity?: MemoryRecord['sensitivity'];
    status?: MemoryRecord['status'];
  },
) {
  const observedAt = '2026-08-19T23:15:00.000Z';
  const idempotencyKey = `apple-share/${input.itemId}`;
  const sourceEvent = store.ingestEvent({
    workspaceId,
    projectId,
    provider: 'apple',
    eventType: `apple.${input.kind}.captured`,
    idempotencyKey,
    observedAt,
    sensitivity: input.sensitivity ?? 'internal',
    payload: {
      schema_version: '1.0',
      title: input.title,
      filename: input.filename ?? null,
      source: {
        provider: 'apple',
        account_id: 'device:iphone-15-pro',
        external_id: input.itemId,
        external_version: observedAt,
      },
      event_type: `apple.${input.kind}.captured`,
      observed_at: observedAt,
      idempotency_key: idempotencyKey,
      scope: {
        project_id: projectId,
        sensitivity: input.sensitivity ?? 'internal',
        storage_mode: 'indexed',
      },
      provenance: {
        provider: 'apple',
        device_id: 'iphone-15-pro',
        source: input.source,
        local_identifier: `${input.itemId}-LOCAL`,
        cloud_identifier: `${input.itemId}-CLOUD`,
        provider_item_identifier:
          input.source === 'document_picker' ? `/Projects/A/${input.filename ?? input.itemId}` : null,
        canonical_reference: `apple://${input.kind}/${input.itemId}`,
        delete_local_after_ack: true,
      },
      metadata: {
        source: input.source,
        connectionId: '88888888-8888-4888-8888-888888888810',
        itemId: input.itemId,
        deleteLocalAfterAck: true,
        identifiers: {
          local_identifier: `${input.itemId}-LOCAL`,
          cloud_identifier: `${input.itemId}-CLOUD`,
          provider_item_identifier:
            input.source === 'document_picker' ? `/Projects/A/${input.filename ?? input.itemId}` : null,
        },
      },
    },
    createdBySubject: owner,
  });

  const memory: MemoryRecord = {
    id: input.memoryId,
    workspaceId,
    projectId,
    memoryType: 'fact',
    title: input.title,
    content: input.text ?? `${input.title} imported from Apple.`,
    status: input.status ?? 'candidate',
    importance: 0.55,
    confidence: 0.6,
    sensitivity: input.sensitivity ?? 'internal',
    validFrom: null,
    validTo: null,
    observedAt,
    recordedAt: '2026-08-19T23:16:00.000Z',
    supersededBy: null,
    sourceEventId: sourceEvent.id,
    createdBySubject: owner,
    schemaVersion: '1.0',
    metadata: {},
  };
  store.memories.set(memory.id, memory);
  return memory;
}

describe('memory api demo slice', () => {
  it('starts oauth stub offline', async () => {
    const app = createApp({});
    const ownerId = '33333333-3333-4333-8333-333333333301';
    const res = await app.request('/v1/oauth/start', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': ownerId,
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        connector_id: 'github',
        display_name: 'OAuth pilot',
        scopes: ['repositories.read'],
        actor_subject_id: ownerId,
      }),
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(String(body.authorizeUrl)).toContain('stub://oauth/github');
  });

  it('resolves actor via x-actor-key', async () => {
    const app = createApp({});
    const res = await app.request('/v1/me', {
      headers: { 'x-actor-key': 'cursor' },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.subjectId).toBe(cursor);
    expect(body.actor.externalKey).toBe('cursor');
  });

  it('lists candidate memories workspace-wide when project_id is omitted', async () => {
    const app = createApp({});
    for (const [index, targetProjectId] of [projectId, otherProjectId].entries()) {
      const captureRes = await app.request('/v1/capture/text', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-subject-id': owner,
        },
        body: JSON.stringify({
          workspace_id: workspaceId,
          project_id: targetProjectId,
          title: `Workspace candidate ${index + 1}`,
          text: `Candidate memory for ${targetProjectId}`,
          actor_subject_id: owner,
          idempotency_key: `workspace-candidate-${index + 1}`,
          process_now: true,
        }),
      });
      expect(captureRes.status).toBe(201);
    }

    const listRes = await app.request(
      `/v1/memories?workspace_id=${workspaceId}&status=candidate&limit=10`,
      {
        headers: { 'x-subject-id': owner },
      },
    );
    expect(listRes.status).toBe(200);
    const body = await listRes.json();
    expect(body.memories).toHaveLength(2);
    expect(body.memories.map((memory: { projectId?: string | null }) => memory.projectId)).toEqual(
      expect.arrayContaining([projectId, otherProjectId]),
    );
  });

  it('lists handoffs workspace-wide when project_id is omitted', async () => {
    const app = createApp({});
    for (const [index, targetProjectId] of [projectId, otherProjectId].entries()) {
      const handoffRes = await app.request('/v1/handoffs', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-subject-id': owner,
        },
        body: JSON.stringify({
          workspace_id: workspaceId,
          project_id: targetProjectId,
          from_subject_id: cursor,
          to_subject_id: chatgpt,
          idempotency_key: `workspace-handoff-${index + 1}`,
          payload: {
            completed: [`Done ${index + 1}`],
            artifacts: [],
            validation: [],
            open_items: [],
            blockers: [],
            recommended_next: [`Next ${index + 1}`],
          },
        }),
      });
      expect(handoffRes.status).toBe(201);
    }

    const listRes = await app.request(`/v1/handoffs?workspace_id=${workspaceId}&limit=10`, {
      headers: { 'x-subject-id': owner },
    });
    expect(listRes.status).toBe(200);
    const body = await listRes.json();
    expect(body.handoffs).toHaveLength(2);
    expect(
      body.handoffs.map((handoff: { projectId?: string | null }) => handoff.projectId),
    ).toEqual(expect.arrayContaining([projectId, otherProjectId]));
  });

  it('rejects decision writes without an explicit project id', async () => {
    const app = createApp({});
    const res = await app.request('/v1/memories', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': owner,
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        title: 'Missing project',
        content: 'Should fail instead of using AISTROYKA',
        actor_subject_id: owner,
        idempotency_key: 'missing-project-decision',
        importance: 0.7,
        confidence: 0.9,
        sensitivity: 'internal',
      }),
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'project_id is required for this write',
    });
  });

  it('upserts connection stub offline', async () => {
    const app = createApp({});
    const owner = '33333333-3333-4333-8333-333333333301';
    const res = await app.request('/v1/connections', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': owner,
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        connector_id: 'gmail',
        display_name: 'Pilot inbox',
        scopes: ['messages.metadata'],
        actor_subject_id: owner,
      }),
    });
    expect(res.status).toBe(201);
  });

  it('lists connector catalog offline', async () => {
    const app = createApp({});
    const res = await app.request('/v1/connectors', {
      headers: { 'x-subject-id': owner },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.connectors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'apple', authType: 'device' }),
        expect.objectContaining({ id: 'github', authType: 'oauth2' }),
        expect.objectContaining({ id: 'gmail' }),
        expect.objectContaining({ id: 'google-drive' }),
        expect.objectContaining({ id: 'google-calendar' }),
      ]),
    );
  });

  it('reports connector health offline', async () => {
    const app = createApp({});
    const res = await app.request('/v1/connections/88888888-8888-4888-8888-888888888801/health', {
      headers: { 'x-subject-id': owner },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.connectionId).toBe('88888888-8888-4888-8888-888888888801');
    expect(body.status).toBe('healthy');
  });

  it('discovers GitHub repositories offline', async () => {
    const app = createApp({});
    const res = await app.request('/v1/connections/88888888-8888-4888-8888-888888888801/discover', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': owner,
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        actor_subject_id: owner,
      }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.collections).toHaveLength(2);
    expect(body.collections[0].id).toBe('aistroyka/core');
  });

  it('replaces discovered collections so vanished repos are removed', async () => {
    const connectorRegistry = createConnectorRegistry([
      {
        manifest: {
          id: 'github',
          version: '1.0.0',
          sdk_version: '^1.0',
          default_stream: 'github:user-events',
          auth: 'oauth2',
          capabilities: ['repositories.read'],
          supports: {
            discover: true,
            validate_scope: false,
            initial_sync: true,
            incremental_sync: false,
            live_fetch: false,
            webhooks: true,
            write: false,
          },
          storage_modes: ['reference'],
          data_classes: ['internal'],
        },
        lifecycle: {
          async discover() {
            return {
              collections: [
                {
                  id: 'team/repo-a',
                  kind: 'repository' as const,
                  name: 'repo-a',
                  title: 'team/repo-a',
                  url: 'https://github.com/team/repo-a',
                  default_branch: 'main',
                  metadata: {},
                },
              ],
            };
          },
          async normalize() {
            throw new Error('not used in discover test');
          },
        },
      },
    ]);

    let metadataState: Record<string, unknown> = {
      collections: {
        selection_mode: 'all',
        excluded_ids: ['team/repo-b'],
        items: [
          {
            id: 'team/repo-a',
            kind: 'repository',
            name: 'repo-a',
            title: 'team/repo-a',
            url: 'https://github.com/team/repo-a',
            default_branch: 'main',
            metadata: {},
          },
          {
            id: 'team/repo-b',
            kind: 'repository',
            name: 'repo-b',
            title: 'team/repo-b',
            url: 'https://github.com/team/repo-b',
            default_branch: 'main',
            metadata: {},
          },
        ],
        project_bindings: {
          'team/repo-a': '44444444-4444-4444-8444-444444444420',
          'team/repo-b': '44444444-4444-4444-8444-444444444421',
        },
      },
    };
    const refreshConnectionCollections = vi.fn(async ({
      items,
      projectBindings,
    }: {
      items: unknown[];
      projectBindings?: Record<string, string>;
    }) => {
      const currentCollections = (metadataState.collections ?? {}) as Record<string, unknown>;
      metadataState = {
        ...metadataState,
        collections: {
          selection_mode: 'all',
          excluded_ids: currentCollections.excluded_ids ?? [],
          items,
          project_bindings: {
            ...((currentCollections.project_bindings ?? {}) as Record<string, string>),
            ...(projectBindings ?? {}),
          },
        },
      };
      return {
        id: 'conn-1',
        workspaceId: workspaceId,
        connectorId: 'github',
        displayName: 'Fixture GitHub',
        status: 'connected',
        scopes: ['repositories.read'],
        lastSyncAt: null,
        lastError: null,
        metadata: metadataState,
      };
    });
    const mergeConnectionProjectBindings = vi.fn(async ({
      projectBindings,
    }: {
      projectBindings: Record<string, string>;
    }) => {
      const currentCollections = (metadataState.collections ?? {}) as Record<string, unknown>;
      metadataState = {
        ...metadataState,
        collections: {
          selection_mode: 'all',
          excluded_ids: currentCollections.excluded_ids ?? [],
          items: currentCollections.items ?? [],
          project_bindings: {
            ...((currentCollections.project_bindings ?? {}) as Record<string, string>),
            ...(projectBindings ?? {}),
          },
        },
      };
      return {
        id: 'conn-1',
        workspaceId: workspaceId,
        connectorId: 'github',
        displayName: 'Fixture GitHub',
        status: 'connected',
        scopes: ['repositories.read'],
        lastSyncAt: null,
        lastError: null,
        metadata: metadataState,
      };
    });
    const gateway = {
      getConnection: vi.fn(async () => ({
        id: 'conn-1',
        workspaceId: workspaceId,
        connectorId: 'github',
        displayName: 'Fixture GitHub',
        status: 'connected',
        scopes: ['repositories.read'],
        lastSyncAt: null,
        lastError: null,
        metadata: metadataState,
      })),
      refreshConnectionCollections,
      mergeConnectionProjectBindings,
      upsertProjectFromConnector: vi.fn(async ({ collectionId }: { collectionId: string }) => ({
        projectId:
          collectionId === 'team/repo-a'
            ? '44444444-4444-4444-8444-444444444420'
            : '44444444-4444-4444-8444-444444444421',
        slug: collectionId.replace('/', '-'),
        name: collectionId,
        memoryId: `memory-${collectionId}`,
        collectionId,
      })),
    };

    const app = createApp({
      gateway: gateway as any,
      connectorRegistry,
    });
    const res = await app.request('/v1/connections/conn-1/discover', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': owner,
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        actor_subject_id: owner,
      }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.collections.map((collection: { id: string }) => collection.id)).toEqual([
      'team/repo-a',
    ]);
    expect(
      ((metadataState.collections as Record<string, unknown>).items as Array<{ id: string }>).map(
        (collection) => collection.id,
      ),
    ).toEqual(['team/repo-a']);
    expect(
      ((metadataState.collections as Record<string, unknown>).excluded_ids as string[]),
    ).toContain('team/repo-b');
  });

  it('keeps a webhook-added repo when discover later writes project bindings', async () => {
    const connectorRegistry = createConnectorRegistry([
      {
        manifest: {
          id: 'github',
          version: '1.0.0',
          sdk_version: '^1.0',
          default_stream: 'github:user-events',
          auth: 'oauth2',
          capabilities: ['repositories.read'],
          supports: {
            discover: true,
            validate_scope: false,
            initial_sync: true,
            incremental_sync: false,
            live_fetch: false,
            webhooks: true,
            write: false,
          },
          storage_modes: ['reference'],
          data_classes: ['internal'],
        },
        lifecycle: {
          async discover() {
            return {
              collections: [
                {
                  id: 'team/repo-a',
                  kind: 'repository' as const,
                  name: 'repo-a',
                  title: 'team/repo-a',
                  url: 'https://github.com/team/repo-a',
                  default_branch: 'main',
                  metadata: {},
                },
              ],
            };
          },
          async normalize() {
            throw new Error('not used in discover test');
          },
        },
      },
    ]);

    let metadataState: Record<string, unknown> = {
      collections: {
        selection_mode: 'all',
        excluded_ids: [],
        items: [
          {
            id: 'team/repo-a',
            kind: 'repository',
            name: 'repo-a',
            title: 'team/repo-a',
            url: 'https://github.com/team/repo-a',
            default_branch: 'main',
            metadata: {},
          },
        ],
        project_bindings: {
          'team/repo-a': '44444444-4444-4444-8444-444444444420',
        },
      },
    };
    const buildConnection = () => ({
      id: 'conn-1',
      workspaceId: workspaceId,
      connectorId: 'github',
      displayName: 'Fixture GitHub',
      status: 'connected',
      scopes: ['repositories.read'],
      lastSyncAt: null,
      lastError: null,
      metadata: metadataState,
    });
    const refreshConnectionCollections = vi.fn(async ({
      items,
      projectBindings,
    }: {
      items: unknown[];
      projectBindings?: Record<string, string>;
    }) => {
      const currentCollections = (metadataState.collections ?? {}) as Record<string, unknown>;
      metadataState = {
        ...metadataState,
        collections: {
          selection_mode: 'all',
          excluded_ids: currentCollections.excluded_ids ?? [],
          items,
          project_bindings: {
            ...((currentCollections.project_bindings ?? {}) as Record<string, string>),
            ...(projectBindings ?? {}),
          },
        },
      };
      return buildConnection();
    });
    const upsertConnectionCollectionItem = vi.fn(async ({
      item,
    }: {
      item: { id?: string };
    }) => {
      const currentCollections = (metadataState.collections ?? {}) as Record<string, unknown>;
      const currentItems = Array.isArray(currentCollections.items)
        ? (currentCollections.items as Array<Record<string, unknown>>)
        : [];
      const nextItems =
        typeof item.id === 'string'
          ? [
              ...currentItems.filter((existing) => existing.id !== item.id),
              item as Record<string, unknown>,
            ]
          : currentItems;
      metadataState = {
        ...metadataState,
        collections: {
          selection_mode: 'all',
          excluded_ids: currentCollections.excluded_ids ?? [],
          items: nextItems,
          project_bindings: currentCollections.project_bindings ?? {},
        },
      };
      return buildConnection();
    });
    const mergeConnectionProjectBindings = vi.fn(async ({
      projectBindings,
    }: {
      projectBindings: Record<string, string>;
    }) => {
      const currentCollections = (metadataState.collections ?? {}) as Record<string, unknown>;
      metadataState = {
        ...metadataState,
        collections: {
          selection_mode: 'all',
          excluded_ids: currentCollections.excluded_ids ?? [],
          items: currentCollections.items ?? [],
          project_bindings: {
            ...((currentCollections.project_bindings ?? {}) as Record<string, string>),
            ...projectBindings,
          },
        },
      };
      return buildConnection();
    });
    let gateway: any;
    let webhookInjected = false;
    gateway = {
      getConnection: vi.fn(async () => buildConnection()),
      refreshConnectionCollections,
      upsertConnectionCollectionItem,
      mergeConnectionProjectBindings,
      upsertProjectFromConnector: vi.fn(async ({ collectionId }: { collectionId: string }) => {
        if (!webhookInjected) {
          webhookInjected = true;
          await upsertConnectionCollectionItem({
            item: {
              id: 'team/repo-b',
              kind: 'repository',
              name: 'repo-b',
              title: 'team/repo-b',
              url: 'https://github.com/team/repo-b',
              default_branch: 'main',
              metadata: {},
            },
          });
        }
        return {
          projectId:
            collectionId === 'team/repo-a'
              ? '44444444-4444-4444-8444-444444444420'
              : '44444444-4444-4444-8444-444444444421',
          slug: collectionId.replace('/', '-'),
          name: collectionId,
          memoryId: `memory-${collectionId}`,
          collectionId,
        };
      }),
    };

    const app = createApp({
      gateway: gateway as any,
      connectorRegistry,
    });
    const res = await app.request('/v1/connections/conn-1/discover', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': owner,
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        actor_subject_id: owner,
      }),
    });

    expect(res.status).toBe(200);
    expect(refreshConnectionCollections).toHaveBeenCalledOnce();
    expect(upsertConnectionCollectionItem).toHaveBeenCalledTimes(1);
    expect(mergeConnectionProjectBindings).toHaveBeenCalledOnce();
    expect(
      ((metadataState.collections as Record<string, unknown>).items as Array<{ id: string }>).map(
        (collection) => collection.id,
      ),
    ).toEqual(expect.arrayContaining(['team/repo-a', 'team/repo-b']));
    expect(gateway.upsertProjectFromConnector).toHaveBeenCalledTimes(1);
    expect(
      gateway.upsertProjectFromConnector.mock.calls.map(
        ([input]: [{ collectionId: string }]) => input.collectionId,
      ),
    ).toEqual(['team/repo-a']);
  });

  it('retains a webhook-added repo across discover under the SQL lock and drops it on a later missing discover', async () => {
    let metadataState: Record<string, unknown> = {
      collections: {
        selection_mode: 'all',
        excluded_ids: [],
        discovered_at: '2026-08-19T18:00:00.000Z',
        items: [
          {
            id: 'team/repo-a',
            kind: 'repository',
            name: 'repo-a',
            title: 'team/repo-a',
            url: 'https://github.com/team/repo-a',
            default_branch: 'main',
            metadata: {},
          },
        ],
        project_bindings: {
          'team/repo-a': '44444444-4444-4444-8444-444444444420',
        },
      },
    };
    const buildConnection = () => ({
      id: 'conn-1',
      workspaceId: workspaceId,
      connectorId: 'github',
      displayName: 'Fixture GitHub',
      status: 'connected',
      scopes: ['repositories.read'],
      lastSyncAt: null,
      lastError: null,
      metadata: metadataState,
    });
    const repoA = {
      id: 'team/repo-a',
      kind: 'repository' as const,
      name: 'repo-a',
      title: 'team/repo-a',
      url: 'https://github.com/team/repo-a',
      default_branch: 'main',
      metadata: {},
    };
    const repoB = {
      id: 'team/repo-b',
      kind: 'repository' as const,
      name: 'repo-b',
      title: 'team/repo-b',
      url: 'https://github.com/team/repo-b',
      default_branch: 'main',
      metadata: {
        added_via: 'webhook',
        added_at: '2026-08-19T18:05:00.000Z',
      },
    };
    let gateway: any;
    let discoverCount = 0;
    const connectorRegistry = createConnectorRegistry([
      {
        manifest: {
          id: 'github',
          version: '1.0.0',
          sdk_version: '^1.0',
          default_stream: 'github:user-events',
          auth: 'oauth2',
          capabilities: ['repositories.read'],
          supports: {
            discover: true,
            validate_scope: false,
            initial_sync: true,
            incremental_sync: false,
            live_fetch: false,
            webhooks: true,
            write: false,
          },
          storage_modes: ['reference'],
          data_classes: ['internal'],
        },
        lifecycle: {
          async discover() {
            discoverCount += 1;
            if (discoverCount === 1) {
              await gateway.upsertConnectionCollectionItem({ item: repoB });
            }
            return {
              collections: [repoA],
            };
          },
          async normalize() {
            throw new Error('not used in discover test');
          },
        },
      },
    ]);
    const refreshConnectionCollections = vi.fn(async ({
      items,
      projectBindings,
      discoveredAt,
    }: {
      items: unknown[];
      projectBindings?: Record<string, string>;
      discoveredAt?: string;
    }) => {
      const currentCollections = (metadataState.collections ?? {}) as Record<string, unknown>;
      const currentItems = Array.isArray(currentCollections.items)
        ? (currentCollections.items as Array<{
            id?: string;
            metadata?: Record<string, unknown>;
          }>)
        : [];
      const providerItems = items as Array<{
        id?: string;
      }>;
      const providerIds = new Set(
        providerItems
          .map((item) => item.id)
          .filter((itemId): itemId is string => typeof itemId === 'string'),
      );
      const previousDiscoveredAt =
        typeof currentCollections.discovered_at === 'string'
          ? Date.parse(currentCollections.discovered_at)
          : Number.NaN;
      const retainedWebhookItems = currentItems.filter((item) => {
        if (typeof item.id !== 'string' || providerIds.has(item.id)) return false;
        if (item.metadata?.added_via !== 'webhook') return false;
        const addedAt =
          typeof item.metadata?.added_at === 'string'
            ? Date.parse(item.metadata.added_at)
            : Number.NaN;
        if (!Number.isFinite(addedAt)) return false;
        return !Number.isFinite(previousDiscoveredAt) || addedAt > previousDiscoveredAt;
      });
      metadataState = {
        ...metadataState,
        collections: {
          selection_mode: 'all',
          excluded_ids: currentCollections.excluded_ids ?? [],
          discovered_at: discoveredAt ?? new Date().toISOString(),
          items: [...providerItems, ...retainedWebhookItems],
          project_bindings: {
            ...((currentCollections.project_bindings ?? {}) as Record<string, string>),
            ...(projectBindings ?? {}),
          },
        },
      };
      return buildConnection();
    });
    const mergeConnectionProjectBindings = vi.fn(async ({
      projectBindings,
    }: {
      projectBindings: Record<string, string>;
    }) => {
      const currentCollections = (metadataState.collections ?? {}) as Record<string, unknown>;
      metadataState = {
        ...metadataState,
        collections: {
          selection_mode: 'all',
          excluded_ids: currentCollections.excluded_ids ?? [],
          discovered_at: currentCollections.discovered_at,
          items: currentCollections.items ?? [],
          project_bindings: {
            ...((currentCollections.project_bindings ?? {}) as Record<string, string>),
            ...projectBindings,
          },
        },
      };
      return buildConnection();
    });
    gateway = {
      getConnection: vi.fn(async () => buildConnection()),
      refreshConnectionCollections,
      mergeConnectionProjectBindings,
      upsertConnectionCollectionItem: vi.fn(async ({ item }: { item: Record<string, unknown> }) => {
        const currentCollections = (metadataState.collections ?? {}) as Record<string, unknown>;
        expect(currentCollections.discovered_at).toBe('2026-08-19T18:00:00.000Z');
        const currentItems = Array.isArray(currentCollections.items)
          ? (currentCollections.items as Array<Record<string, unknown>>)
          : [];
        metadataState = {
          ...metadataState,
          collections: {
            selection_mode: 'all',
            excluded_ids: currentCollections.excluded_ids ?? [],
            discovered_at: currentCollections.discovered_at,
            items: [
              ...currentItems.filter((existing) => existing.id !== item.id),
              item,
            ],
            project_bindings: currentCollections.project_bindings ?? {},
          },
        };
        return buildConnection();
      }),
      upsertProjectFromConnector: vi.fn(async ({ collectionId }: { collectionId: string }) => ({
        projectId:
          collectionId === 'team/repo-a'
            ? '44444444-4444-4444-8444-444444444420'
            : '44444444-4444-4444-8444-444444444421',
        slug: collectionId.replace('/', '-'),
        name: collectionId,
        memoryId: `memory-${collectionId}`,
        collectionId,
      })),
    };

    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-08-19T18:10:00.000Z'));
      const app = createApp({
        gateway: gateway as any,
        connectorRegistry,
      });

      const first = await app.request('/v1/connections/conn-1/discover', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-subject-id': owner,
        },
        body: JSON.stringify({
          workspace_id: workspaceId,
          actor_subject_id: owner,
        }),
      });
      expect(first.status).toBe(200);
      const firstBody = await first.json();
      expect(firstBody.collections.map((collection: { id: string }) => collection.id)).toEqual(
        expect.arrayContaining(['team/repo-a', 'team/repo-b']),
      );
      expect(
        (metadataState.collections as Record<string, unknown>).discovered_at,
      ).toBe('2026-08-19T18:10:00.000Z');
      expect(refreshConnectionCollections).toHaveBeenCalledWith(
        expect.objectContaining({
          items: [repoA],
        }),
      );

      vi.setSystemTime(new Date('2026-08-19T18:20:00.000Z'));
      const second = await app.request('/v1/connections/conn-1/discover', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-subject-id': owner,
        },
        body: JSON.stringify({
          workspace_id: workspaceId,
          actor_subject_id: owner,
        }),
      });
      expect(second.status).toBe(200);
      const secondBody = await second.json();
      expect(secondBody.collections.map((collection: { id: string }) => collection.id)).toEqual([
        'team/repo-a',
      ]);
      expect(
        ((metadataState.collections as Record<string, unknown>).items as Array<{ id: string }>).map(
          (collection) => collection.id,
        ),
      ).toEqual(['team/repo-a']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves unchecked collections across API sync', async () => {
    const connectorRegistry = createConnectorRegistry([
      {
        manifest: {
          id: 'github',
          version: '1.0.0',
          sdk_version: '^1.0',
          default_stream: 'github:user-events',
          auth: 'oauth2',
          capabilities: ['repositories.read'],
          supports: {
            discover: true,
            validate_scope: false,
            initial_sync: true,
            incremental_sync: false,
            live_fetch: false,
            webhooks: false,
            write: false,
          },
          storage_modes: ['reference'],
          data_classes: ['internal'],
        },
        lifecycle: {
          async discover() {
            return {
              collections: [
                {
                  id: 'team/repo-a',
                  kind: 'repository' as const,
                  name: 'repo-a',
                  title: 'team/repo-a',
                  url: 'https://github.com/team/repo-a',
                  default_branch: 'main',
                  metadata: {},
                },
                {
                  id: 'team/repo-b',
                  kind: 'repository' as const,
                  name: 'repo-b',
                  title: 'team/repo-b',
                  url: 'https://github.com/team/repo-b',
                  default_branch: 'main',
                  metadata: {},
                },
              ],
            };
          },
          async initialSync() {
            return {
              stream: 'github:user-events',
              mode: 'initial' as const,
              rawObjects: [{ id: 'evt-1', repo: 'team/repo-a' }],
              pullMode: 'stub',
              note: 'fixture sync',
            };
          },
          async normalize(context) {
            return {
              externalObject: {
                provider: 'github',
                accountId: context.account.connectionId,
                collectionId: context.rawObject.repo,
                externalId: context.rawObject.id,
                objectType: 'fixture',
                title: context.rawObject.repo,
                createdAt: '2026-08-19T16:00:00.000Z',
                modifiedAt: '2026-08-19T16:00:00.000Z',
                deleted: false,
                attachments: [],
                permissionsSnapshot: {},
                metadata: {},
              },
              envelope: {
                schema_version: '1.0',
                workspace_id: workspaceId,
                source: {
                  provider: 'github',
                  account_id: context.account.connectionId,
                  external_id: context.rawObject.id,
                },
                event_type: 'github.fixture',
                observed_at: '2026-08-19T16:00:00.000Z',
                idempotency_key: `fixture/${context.rawObject.id}`,
                scope: {
                  sensitivity: 'internal',
                  storage_mode: 'reference',
                },
                provenance: {},
              },
              capture: {
                title: 'Fixture event',
                text: 'Fixture text',
                filename: 'fixture://evt-1',
                mimeType: 'text/plain',
                idempotencyKey: `fixture/${context.rawObject.id}`,
              },
            };
          },
        },
      },
    ]);

    let metadataState: Record<string, unknown> = {
      collections: {
        selection_mode: 'all',
        excluded_ids: ['team/repo-b'],
        items: [
          {
            id: 'team/repo-a',
            kind: 'repository',
            name: 'repo-a',
            title: 'team/repo-a',
            url: 'https://github.com/team/repo-a',
            default_branch: 'main',
            metadata: {},
          },
          {
            id: 'team/repo-b',
            kind: 'repository',
            name: 'repo-b',
            title: 'team/repo-b',
            url: 'https://github.com/team/repo-b',
            default_branch: 'main',
            metadata: {},
          },
        ],
        project_bindings: {},
      },
    };
    const refreshConnectionCollections = vi.fn(async ({
      items,
      projectBindings,
    }: {
      items: unknown[];
      projectBindings?: Record<string, string>;
    }) => {
      const currentCollections = (metadataState.collections ?? {}) as Record<string, unknown>;
      metadataState = {
        ...metadataState,
        collections: {
          selection_mode: 'all',
          excluded_ids: currentCollections.excluded_ids ?? [],
          items,
          project_bindings: {
            ...((currentCollections.project_bindings ?? {}) as Record<string, string>),
            ...(projectBindings ?? {}),
          },
        },
      };
      return {
        id: 'conn-1',
        workspaceId: workspaceId,
        connectorId: 'github',
        displayName: 'Fixture GitHub',
        status: 'connected',
        scopes: ['repositories.read'],
        lastSyncAt: null,
        lastError: null,
        metadata: metadataState,
      };
    });
    const mergeConnectionProjectBindings = vi.fn(async ({
      projectBindings,
    }: {
      projectBindings: Record<string, string>;
    }) => {
      const currentCollections = (metadataState.collections ?? {}) as Record<string, unknown>;
      metadataState = {
        ...metadataState,
        collections: {
          selection_mode: 'all',
          excluded_ids: currentCollections.excluded_ids ?? [],
          items: currentCollections.items ?? [],
          project_bindings: {
            ...((currentCollections.project_bindings ?? {}) as Record<string, string>),
            ...projectBindings,
          },
        },
      };
      return {
        id: 'conn-1',
        workspaceId: workspaceId,
        connectorId: 'github',
        displayName: 'Fixture GitHub',
        status: 'connected',
        scopes: ['repositories.read'],
        lastSyncAt: null,
        lastError: null,
        metadata: metadataState,
      };
    });
    const projectIds: Record<string, string> = {
      'team/repo-a': '44444444-4444-4444-8444-444444444420',
      'team/repo-b': '44444444-4444-4444-8444-444444444421',
    };
    const upsertProjectFromConnector = vi.fn(async ({ collectionId }: { collectionId: string }) => ({
      projectId: projectIds[collectionId] ?? '44444444-4444-4444-8444-444444444499',
      slug: collectionId.replace('/', '-'),
      name: collectionId,
      memoryId: `memory-${collectionId}`,
      collectionId,
    }));
    const gateway = {
      enqueueConnectorSync: vi.fn(async () => ({
        count: 1,
        enqueued: [
          {
            connectionId: 'conn-1',
            connectorId: 'github',
            displayName: 'Fixture GitHub',
            vaultRef: null,
            jobId: 'job-1',
          },
        ],
      })),
      getConnection: vi.fn(async () => ({
        id: 'conn-1',
        workspaceId: workspaceId,
        connectorId: 'github',
        displayName: 'Fixture GitHub',
        status: 'connected',
        scopes: ['repositories.read'],
        lastSyncAt: null,
        lastError: null,
        metadata: metadataState,
      })),
      refreshConnectionCollections,
      mergeConnectionProjectBindings,
      upsertProjectFromConnector,
      getConnectorCursor: vi.fn(async () => null),
      captureConnectorRecord: vi.fn(async () => ({ process: null })),
      tombstoneConnectorObject: vi.fn(async () => ({ affectedCount: 0 })),
      upsertConnectorCursor: vi.fn(async () => null),
      completeConnectorSync: vi.fn(async () => ({
        jobId: 'job-1',
        status: 'succeeded',
        connectionId: 'conn-1',
      })),
      appendAuditEvent: vi.fn(async () => ({})),
    };

    const app = createApp({
      gateway: gateway as any,
      connectorRegistry,
    });
    const res = await app.request('/v1/connections/sync', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': owner,
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        actor_subject_id: owner,
      }),
    });

    expect(res.status).toBe(202);
    expect(refreshConnectionCollections).toHaveBeenCalled();
    expect(metadataState.collections.excluded_ids).toContain('team/repo-b');
    expect(upsertProjectFromConnector.mock.calls.map(([input]) => input.collectionId)).toEqual([
      'team/repo-a',
    ]);
  });

  it('skips connector record capture when no explicit project binding exists', async () => {
    const driveConnectionId = '88888888-8888-4888-8888-888888888804';
    const connectorRegistry = createConnectorRegistry([
      {
        manifest: {
          id: 'google-drive',
          version: '1.0.0',
          sdk_version: '^1.0',
          auth: 'oauth2',
          supports: {
            discover: false,
            validate_scope: false,
            initial_sync: true,
            incremental_sync: false,
            live_fetch: false,
            webhooks: false,
            write: false,
          },
          capabilities: ['files.read', 'changes.list'],
          storage_modes: ['reference'],
          data_classes: ['internal'],
        },
        lifecycle: {
          async initialSync() {
            return {
              stream: 'google-drive:files',
              mode: 'initial' as const,
              pullMode: 'stub',
              note: 'fixture drive sync',
              rawObjects: [
                {
                  externalId: 'file/drive-1',
                  title: 'Unbound drive record',
                  observedAt: '2026-08-20T00:20:00.000Z',
                },
              ],
            };
          },
          async normalize(context) {
            return {
              externalObject: {
                provider: 'google-drive',
                accountId: context.account.connectionId,
                externalId: 'file/drive-1',
                objectType: 'file',
                title: 'Unbound drive record',
                createdAt: '2026-08-20T00:20:00.000Z',
                modifiedAt: '2026-08-20T00:20:00.000Z',
                deleted: false,
                attachments: [],
                permissionsSnapshot: {},
                metadata: {},
              },
              envelope: {
                schema_version: '1.0' as const,
                workspace_id: workspaceId,
                source: {
                  provider: 'google-drive',
                  account_id: driveConnectionId,
                  external_id: 'file/drive-1',
                },
                event_type: 'google-drive.file.updated',
                observed_at: '2026-08-20T00:20:00.000Z',
                idempotency_key: 'connector-sync/conn-drive/file/drive-1',
                content: {
                  mime_type: 'text/plain',
                  text: 'Unbound drive record',
                },
                scope: {
                  sensitivity: 'internal' as const,
                  storage_mode: 'reference' as const,
                },
                provenance: {
                  sourceMode: 'stub',
                },
              },
              capture: {
                title: 'Unbound drive record',
                text: 'Unbound drive record',
                filename: 'google-drive://file/drive-1',
                mimeType: 'text/plain',
                idempotencyKey: 'connector-sync/conn-drive/file/drive-1',
              },
            };
          },
        },
      },
    ]);
    const captureConnectorRecord = vi.fn(async () => ({ process: null }));
    const gateway = {
      enqueueConnectorSync: vi.fn(async () => ({
        count: 1,
        enqueued: [
          {
            connectionId: driveConnectionId,
            connectorId: 'google-drive',
            displayName: 'Drive pilot',
            jobId: 'job-drive-1',
          },
        ],
      })),
      getConnection: vi.fn(async () => ({
        id: driveConnectionId,
        workspaceId,
        connectorId: 'google-drive',
        displayName: 'Drive pilot',
        status: 'connected',
        scopes: ['drive.file'],
        lastSyncAt: null,
        lastError: null,
        metadata: {
          collections: {
            selection_mode: 'selected',
            excluded_ids: [],
            items: [
              {
                id: 'google-drive:folder:FOLDER-1',
                external_id: 'FOLDER-1',
                kind: 'folder',
                name: 'Specs',
                title: 'Specs',
                metadata: {},
              },
            ],
            project_bindings: {},
          },
        },
      })),
      refreshConnectionCollections: vi.fn(async () => ({ metadata: {} })),
      mergeConnectionProjectBindings: vi.fn(async () => ({ metadata: {} })),
      upsertProjectFromConnector: vi.fn(async () => ({
        projectId: '44444444-4444-4444-8444-444444444421',
        slug: 'fixture-drive',
        name: 'Fixture Drive',
        memoryId: '66666666-6666-4666-8666-666666666602',
        collectionId: 'google-drive:folder:FOLDER-1',
      })),
      getConnectorCursor: vi.fn(async () => null),
      captureConnectorRecord,
      tombstoneConnectorObject: vi.fn(async () => ({ affectedCount: 0 })),
      upsertConnectorCursor: vi.fn(async () => null),
      completeConnectorSync: vi.fn(async () => ({
        jobId: 'job-drive-1',
        status: 'succeeded',
        connectionId: driveConnectionId,
      })),
      appendAuditEvent: vi.fn(async () => ({})),
    };

    const app = createApp({
      gateway: gateway as any,
      connectorRegistry,
    });
    const res = await app.request('/v1/connections/sync', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': owner,
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        connection_id: driveConnectionId,
        actor_subject_id: owner,
      }),
    });

    expect(res.status).toBe(202);
    expect(captureConnectorRecord).not.toHaveBeenCalled();
    const body = await res.json();
    expect(body.captured).toBe(0);
  });

  it('patches connection metadata offline', async () => {
    const app = createApp({});
    const res = await app.request('/v1/connections/88888888-8888-4888-8888-888888888801', {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': owner,
      },
      body: JSON.stringify({
        actor_subject_id: owner,
        metadata: {
          collections: {
            selection_mode: 'all',
            excluded_ids: ['aistroyka/core'],
            items: [],
          },
        },
      }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.metadata.collections.excluded_ids).toContain('aistroyka/core');
  });

  it('revokes a connection offline via revoke alias', async () => {
    const app = createApp({});
    const res = await app.request('/v1/connections/88888888-8888-4888-8888-888888888801/revoke', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': owner,
      },
      body: JSON.stringify({
        actor_subject_id: owner,
      }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe('revoked');
    expect(body.revoked).toBe(true);
  });

  it('calls connector lifecycle revoke before marking the connection revoked', async () => {
    const revokeSpy = vi.fn(async () => undefined);
    const gateway = {
      getConnection: vi.fn(async () => ({
        id: 'conn-revoke',
        workspaceId,
        connectorId: 'sample-revoke',
        displayName: 'Sample revoke connector',
        status: 'connected',
        scopes: ['fixtures.read'],
        lastSyncAt: null,
        lastError: null,
        vaultRef: 'vault:test/revoke',
        metadata: {},
      })),
      setConnectionStatus: vi.fn(async ({ connectionId, status }: { connectionId: string; status: string }) => ({
        id: connectionId,
        connectorId: 'sample-revoke',
        status,
      })),
      vaultDelete: vi.fn(async () => ({ ok: true })),
    };
    const connectorRegistry = createConnectorRegistry([
      {
        manifest: {
          id: 'sample-revoke',
          version: '1.0.0',
          sdk_version: '^1.0',
          auth: 'none',
          supports: {
            discover: false,
            validate_scope: false,
            initial_sync: false,
            incremental_sync: false,
            live_fetch: false,
            webhooks: false,
            write: false,
          },
          capabilities: ['fixtures.read'],
          storage_modes: ['reference'],
          data_classes: ['internal'],
        },
        lifecycle: {
          async normalize() {
            throw new Error('normalize is not used in revoke test');
          },
          revoke: revokeSpy,
        },
      },
    ]);

    const app = createApp({
      gateway: gateway as any,
      connectorRegistry,
    });
    const res = await app.request('/v1/connections/conn-revoke/revoke', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': owner,
      },
      body: JSON.stringify({
        actor_subject_id: owner,
      }),
    });

    expect(res.status).toBe(200);
    expect(revokeSpy).toHaveBeenCalledOnce();
    expect(gateway.setConnectionStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionId: 'conn-revoke',
        status: 'revoked',
      }),
    );
  });

  it('requests a connector resync through the gateway and returns the queued job', async () => {
    const gateway = {
      getConnection: vi.fn(async () => ({
        id: 'conn-resync',
        workspaceId,
        connectorId: 'github',
        displayName: 'Fixture GitHub',
        status: 'degraded',
        scopes: ['repositories.read'],
        lastSyncAt: null,
        lastError: 'cursor expired',
        metadata: {},
      })),
      resyncConnector: vi.fn(async () => ({
        jobId: 'job-resync',
        eventId: 'event-resync',
        connectionId: 'conn-resync',
        connectorId: 'github',
        clearedCursorCount: 1,
        idempotencyKey: 'connector-sync/conn-resync/resync/1',
      })),
    };

    const app = createApp({ gateway: gateway as any });
    const res = await app.request('/v1/connections/conn-resync/resync', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': owner,
      },
      body: JSON.stringify({
        actor_subject_id: owner,
      }),
    });

    expect(res.status).toBe(202);
    const body = await res.json();
    expect(body.resync).toBe(true);
    expect(body.jobId).toBe('job-resync');
    expect(gateway.resyncConnector).toHaveBeenCalledWith({
      subjectId: owner,
      workspaceId,
      connectionId: 'conn-resync',
    });
  });

  it('replays a dead-letter connector job through the gateway', async () => {
    const gateway = {
      replayConnectorSync: vi.fn(async () => ({
        jobId: 'job-dead-letter',
        status: 'queued',
        attempt: 3,
        connectionId: 'conn-replay',
        jobType: 'connector_sync',
        resync: false,
        clearedCursorCount: 0,
      })),
    };

    const app = createApp({ gateway: gateway as any });
    const res = await app.request('/v1/jobs/job-dead-letter/replay', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': owner,
      },
      body: JSON.stringify({
        actor_subject_id: owner,
      }),
    });

    expect(res.status).toBe(202);
    const body = await res.json();
    expect(body.replayed).toBe(true);
    expect(body.status).toBe('queued');
    expect(gateway.replayConnectorSync).toHaveBeenCalledWith(
      expect.objectContaining({
        subjectId: owner,
        jobId: 'job-dead-letter',
      }),
    );
  });

  it('serves project context to cursor', async () => {
    const app = createApp({});
    const res = await app.request(`/v1/projects/${memoryOsProjectId}/context`, {
      headers: { 'x-subject-id': cursor },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.decisions.length).toBeGreaterThan(0);
  });

  it('serves a bounded cited project context pack without project fallback', async () => {
    const app = createApp({});
    const res = await app.request(
      `/v1/projects/${memoryOsProjectId}/context-pack?max_tokens=900`,
      { headers: { 'x-subject-id': cursor } },
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      packVersion: 'm18-s02-v1',
      projectId: memoryOsProjectId,
      provenance: {
        source: 'context.project',
        subjectScoped: true,
        explicitProject: true,
      },
      budget: { maxTokens: 900 },
    });
    expect(body.canonicalDecisions.length).toBeGreaterThan(0);
    expect(body.citations.length).toBeGreaterThan(0);
    expect(body.budget.estimatedTokens).toBeLessThanOrEqual(900);

    const invalid = await app.request(
      `/v1/projects/${memoryOsProjectId}/context-pack?max_tokens=invalid`,
      { headers: { 'x-subject-id': cursor } },
    );
    expect(invalid.status).toBe(400);
  });

  it('keeps decision writes unclassified when callers try to self-assert verification', async () => {
    const app = createApp({});
    const write = await app.request('/v1/memories', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': cursor,
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: memoryOsProjectId,
        title: 'ChatGPT smoke decision synthetic-api',
        content: 'Pilot MCP write via streamable HTTP; marker=synthetic-api',
        actor_subject_id: cursor,
        idempotency_key: 'smoke-chatgpt-synthetic-api',
        metadata: {
          sourceClassification: {
            classification: 'operational',
            verified: true,
          },
        },
        sourceClassification: {
          classification: 'operational',
          verified: true,
        },
      }),
    });
    expect(write.status).toBe(201);
    const created = await write.json();
    expect(created.metadata?.sourceClassification).toBeUndefined();
    expect(created.metadata?.source).toMatchObject({
      provider: 'manual',
      eventType: 'memory.decision.created',
    });

    const retry = await app.request('/v1/memories', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': cursor,
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: memoryOsProjectId,
        title: 'ChatGPT smoke decision synthetic-api',
        content: 'Pilot MCP write via streamable HTTP; marker=synthetic-api',
        actor_subject_id: cursor,
        idempotency_key: 'smoke-chatgpt-synthetic-api',
      }),
    });
    expect(retry.status).toBe(201);
    const retried = await retry.json();
    expect(retried.id).toBe(created.id);
    expect(retried.metadata).toEqual(created.metadata);

    const pack = buildProjectContextPack(
      {
        projectId: memoryOsProjectId,
        decisions: [created],
        tasks: [],
        facts: [],
      },
      {
        projectId: memoryOsProjectId,
        now: new Date(created.recordedAt ?? created.recorded_at),
      },
    );
    expect(pack.sourceFreshness.status).toBe('unknown');
  });

  it('accepts producer receipt fields from canonical state and handoff writes', async () => {
    const app = createApp({});
    const stateWrite = await app.request(`/v1/projects/${memoryOsProjectId}/state`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': cursor,
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: memoryOsProjectId,
        expected_version: 1,
        actor_subject_id: cursor,
        idempotency_key: 'state-receipt-synthetic',
        created_by_subject: owner,
        sourceClassification: {
          classification: 'operational',
          verified: true,
        },
        state: {
          stage: 'receipt',
          sourceClassification: {
            classification: 'operational',
            verified: true,
          },
        },
      }),
    });
    expect(stateWrite.status).toBe(200);
    const state = await stateWrite.json();
    expect(state.createdBySubject).toBe(cursor);
    expect(state).not.toHaveProperty('sourceClassification');

    const handoffWrite = await app.request('/v1/handoffs', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': cursor,
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: memoryOsProjectId,
        from_subject_id: cursor,
        to_subject_id: chatgpt,
        idempotency_key: 'handoff-receipt-synthetic',
        created_at: '2020-01-01T00:00:00.000Z',
        sourceClassification: {
          classification: 'operational',
          verified: true,
        },
        payload: {
          completed: ['receipt'],
          sourceClassification: {
            classification: 'operational',
            verified: true,
          },
        },
      }),
    });
    expect(handoffWrite.status).toBe(201);
    const handoff = await handoffWrite.json();
    expect(handoff.fromSubjectId).toBe(cursor);
    expect(handoff.createdAt).not.toBe('2020-01-01T00:00:00.000Z');
    expect(handoff).not.toHaveProperty('sourceClassification');

    const pack = buildProjectContextPack(
      {
        projectId: memoryOsProjectId,
        decisions: [],
        tasks: [],
        facts: [],
        state,
        latestHandoff: handoff,
      },
      {
        projectId: memoryOsProjectId,
        now: new Date(handoff.createdAt),
      },
    );
    expect(pack.sourceFreshness.status).toBe('fresh');
  });

  it('fails a project context pack closed when the source project does not match', async () => {
    const gateway = {
      projectContext: vi.fn(async () => ({
        projectId: otherProjectId,
        decisions: [],
        tasks: [],
        facts: [],
      })),
    };
    const app = createApp({ gateway: gateway as any });
    const res = await app.request(
      `/v1/projects/${memoryOsProjectId}/context-pack`,
      { headers: { 'x-subject-id': cursor } },
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'project context project mismatch',
    });
  });

  it('omits optional context sources without their source-specific ACL', async () => {
    const gateway = {
      projectContext: vi.fn(async () => ({
        projectId,
        decisions: [],
        tasks: [],
        facts: [],
        state: {
          id: 'allowed-state',
          project_id: projectId,
          summary: 'Readable project state',
          created_at: '2026-10-13T15:59:00.000Z',
          state: { next: ['continue safely'] },
        },
        latestHandoff: {
          id: 'forbidden-handoff',
          project_id: projectId,
          created_at: '2026-10-13T16:00:00.000Z',
          payload: { recommended_next: ['secret handoff work'] },
        },
      })),
    };
    const app = createApp({ gateway: gateway as any });
    const res = await app.request(`/v1/projects/${projectId}/context-pack`, {
      headers: { 'x-subject-id': chatgpt },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.latestHandoff).toBeNull();
    expect(body.currentGoal).toEqual({
      text: 'continue safely',
      citations: ['project-state:allowed-state'],
    });
    expect(body.citations).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'handoff:forbidden-handoff' }),
      ]),
    );
  });

  it('keeps personal Gmail and Calendar memories out of agent search/context while owner still sees them', async () => {
    const app = createApp({});
    for (const memory of [
      {
        title: 'Personal Gmail API memory',
        text: 'Personal Gmail API memory about family travel must stay private.',
        idempotency_key: `api-personal-gmail-${Date.now()}`,
      },
      {
        title: 'Personal Calendar API memory',
        text: 'Personal Calendar API memory about a doctor appointment must stay private.',
        idempotency_key: `api-personal-calendar-${Date.now()}`,
      },
    ]) {
      const created = await app.request('/v1/capture/text', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-subject-id': owner,
          'x-actor-key': 'owner',
        },
        body: JSON.stringify({
          workspace_id: workspaceId,
          project_id: projectId,
          title: memory.title,
          text: memory.text,
          actor_subject_id: owner,
          idempotency_key: memory.idempotency_key,
          sensitivity: 'personal',
        }),
      });
      expect(created.status).toBe(201);
    }

    const ownerSearch = await app.request('/v1/search', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': owner,
        'x-actor-key': 'owner',
      },
      body: JSON.stringify({
        query: 'personal api memory',
        project_id: projectId,
      }),
    });
    expect(ownerSearch.status).toBe(200);
    const ownerSearchBody = await ownerSearch.json();
    expect(
      ownerSearchBody.hits.some(
        (hit: { memory: { title: string } }) => hit.memory.title === 'Personal Gmail API memory',
      ),
    ).toBe(true);
    expect(
      ownerSearchBody.hits.some(
        (hit: { memory: { title: string } }) =>
          hit.memory.title === 'Personal Calendar API memory',
      ),
    ).toBe(true);

    const ownerContext = await app.request(`/v1/projects/${projectId}/context`, {
      headers: {
        'x-subject-id': owner,
        'x-actor-key': 'owner',
      },
    });
    expect(ownerContext.status).toBe(200);
    const ownerContextBody = await ownerContext.json();
    expect(
      ownerContextBody.facts.some(
        (memory: { title: string }) => memory.title === 'Personal Gmail API memory',
      ),
    ).toBe(true);
    expect(
      ownerContextBody.facts.some(
        (memory: { title: string }) => memory.title === 'Personal Calendar API memory',
      ),
    ).toBe(true);

    for (const actor of [
      { subjectId: chatgpt, actorKey: 'chatgpt' },
      { subjectId: roma, actorKey: 'roma' },
    ] as const) {
      const deniedSearch = await app.request('/v1/search', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-subject-id': actor.subjectId,
          'x-actor-key': actor.actorKey,
        },
        body: JSON.stringify({
          query: 'personal api memory',
          project_id: projectId,
        }),
      });
      expect(deniedSearch.status).toBe(200);
      const deniedSearchBody = await deniedSearch.json();
      expect(deniedSearchBody.hits).toEqual([]);

      const deniedContext = await app.request(`/v1/projects/${projectId}/context`, {
        headers: {
          'x-subject-id': actor.subjectId,
          'x-actor-key': actor.actorKey,
        },
      });
      expect(deniedContext.status).toBe(200);
      const deniedContextBody = await deniedContext.json();
      expect(
        deniedContextBody.facts.some(
          (memory: { title: string }) => memory.title === 'Personal Gmail API memory',
        ),
      ).toBe(false);
      expect(
        deniedContextBody.facts.some(
          (memory: { title: string }) => memory.title === 'Personal Calendar API memory',
        ),
      ).toBe(false);
    }

    const deniedCursorContext = await app.request(`/v1/projects/${projectId}/context`, {
      headers: {
        'x-subject-id': cursor,
        'x-actor-key': 'cursor',
      },
    });
    expect(deniedCursorContext.status).toBe(403);
  });

  it('lists projects offline', async () => {
    const app = createApp({});
    const res = await app.request(`/v1/projects?workspace_id=${workspaceId}`, {
      headers: { 'x-subject-id': owner },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.projects).toEqual([
      expect.objectContaining({
        id: memoryOsProjectId,
        slug: 'sasha-memory-os',
        name: 'Sasha Memory OS',
      }),
      expect.objectContaining({
        id: projectId,
        slug: 'aistroyka',
        name: 'AISTROYKA',
      }),
    ]);
  });

  it('creates handoff from cursor', async () => {
    const app = createApp({});
    const res = await app.request('/v1/handoffs', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': cursor,
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: memoryOsProjectId,
        from_subject_id: cursor,
        to_subject_id: chatgpt,
        idempotency_key: 'handoff-1',
        payload: {
          completed: ['read project context'],
          artifacts: [{ type: 'commit', ref: 'abc123' }],
          validation: ['typecheck'],
          open_items: ['WP-02 apply to remote supabase'],
          blockers: [],
          recommended_next: ['continue MCP wiring'],
        },
      }),
    });
    expect(res.status).toBe(201);
  });

  it('creates handoff from roma', async () => {
    const app = createApp({});
    const res = await app.request('/v1/handoffs', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': roma,
        'x-actor-key': 'roma',
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: projectId,
        from_subject_id: roma,
        to_subject_id: cursor,
        idempotency_key: 'handoff-roma-1',
        payload: {
          completed: ['ran QA checks'],
          artifacts: [{ type: 'report', ref: 'qa/report-1' }],
          validation: ['handoff api'],
          open_items: ['owner review'],
          blockers: [],
          recommended_next: ['continue remediation'],
        },
      }),
    });
    expect(res.status).toBe(201);
  });

  it('lists persisted handoff history offline', async () => {
    const app = createApp({});
    await app.request('/v1/handoffs', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': cursor,
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: memoryOsProjectId,
        from_subject_id: cursor,
        to_subject_id: chatgpt,
        idempotency_key: 'handoff-history-1',
        payload: {
          completed: ['queued implementation'],
          artifacts: [],
          validation: ['unit tests'],
          open_items: ['finish audit page'],
          blockers: [],
          recommended_next: ['wire privacy page'],
        },
      }),
    });
    const listed = await app.request(
      `/v1/handoffs?workspace_id=${workspaceId}&project_id=${memoryOsProjectId}&limit=10`,
      {
        headers: { 'x-subject-id': cursor },
      },
    );
    expect(listed.status).toBe(200);
    const body = await listed.json();
    expect(Array.isArray(body.handoffs)).toBe(true);
    expect(body.handoffs.length).toBeGreaterThan(0);
    expect(body.handoffs[0].payload.recommended_next).toContain('wire privacy page');
  });

  it('captures a plain-text document into candidate memory', async () => {
    const app = createApp({});
    const content = Buffer.from(
      'Document capture alpha for Memory OS.',
      'utf8',
    ).toString('base64');
    const res = await app.request('/v1/capture/document', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': chatgpt,
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: projectId,
        title: 'Doc capture',
        filename: 'note.txt',
        mime_type: 'text/plain',
        content_base64: content,
        actor_subject_id: chatgpt,
        idempotency_key: 'manual/doc-1',
      }),
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.memoryId).toBeTruthy();
    expect(body.extractedChars).toBeGreaterThan(10);
  });

  it('rejects oversized document capture', async () => {
    const app = createApp({});
    const content = Buffer.alloc(5 * 1024 * 1024 + 8, 97).toString('base64');
    const res = await app.request('/v1/capture/document', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': chatgpt,
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: projectId,
        title: 'Poison huge',
        filename: 'huge.txt',
        mime_type: 'text/plain',
        content_base64: content,
        actor_subject_id: chatgpt,
        idempotency_key: `poison/huge-${Date.now()}`,
      }),
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
  });

  it('rejects private link capture targets', async () => {
    const app = createApp({});
    const res = await app.request('/v1/capture/link', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': chatgpt,
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: projectId,
        url: 'http://127.0.0.1/secret',
        actor_subject_id: chatgpt,
        idempotency_key: 'manual/link-blocked-1',
      }),
    });
    expect(res.status).toBe(400);
  });

  it('captures text into candidate memory', async () => {
    const app = createApp({});
    const res = await app.request('/v1/capture/text', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': chatgpt,
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: projectId,
        title: 'Capture alpha',
        text: 'Text capture creates a reviewable candidate memory.',
        actor_subject_id: chatgpt,
        idempotency_key: 'manual/capture-1',
      }),
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.memoryId).toBeTruthy();
  });

  it('rejects workspace-level capture from chatgpt without an explicit project', async () => {
    const app = createApp({});
    const res = await app.request('/v1/capture/text', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': chatgpt,
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        title: 'Workspace only',
        text: 'This should not widen access.',
        actor_subject_id: chatgpt,
        idempotency_key: 'manual/workspace-capture-1',
      }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'project_id is required for this write',
    });
  });

  it('still rejects chatgpt capture into an ungranted concrete project', async () => {
    const app = createApp({});
    const res = await app.request('/v1/capture/text', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': chatgpt,
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: '00000000-0000-4000-8000-000000000099',
        title: 'Wrong project',
        text: 'This should stay forbidden.',
        actor_subject_id: chatgpt,
        idempotency_key: 'manual/workspace-capture-2',
      }),
    });
    expect(res.status).toBe(403);
  });

  it('requires api secret on consolidation when auth enforced', async () => {
    const prevRequire = process.env.MEMORY_OS_REQUIRE_API_AUTH;
    const prevSecret = process.env.MEMORY_OS_API_SECRET;
    process.env.MEMORY_OS_REQUIRE_API_AUTH = '1';
    process.env.MEMORY_OS_API_SECRET = 'test-http-secret';
    try {
      const app = createApp({});
      const ownerId = '33333333-3333-4333-8333-333333333301';
      const denied = await app.request('/v1/consolidation/run', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-subject-id': ownerId,
          'x-actor-key': 'owner',
        },
        body: JSON.stringify({
          workspace_id: workspaceId,
          actor_subject_id: ownerId,
          apply: false,
        }),
      });
      expect(denied.status).toBe(401);
      const allowed = await app.request('/v1/consolidation/run', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-subject-id': ownerId,
          'x-actor-key': 'owner',
          'x-memory-os-api-secret': 'test-http-secret',
        },
        body: JSON.stringify({
          workspace_id: workspaceId,
          actor_subject_id: ownerId,
          apply: false,
        }),
      });
      expect(allowed.status).toBe(200);
    } finally {
      if (prevRequire === undefined) delete process.env.MEMORY_OS_REQUIRE_API_AUTH;
      else process.env.MEMORY_OS_REQUIRE_API_AUTH = prevRequire;
      if (prevSecret === undefined) delete process.env.MEMORY_OS_API_SECRET;
      else process.env.MEMORY_OS_API_SECRET = prevSecret;
    }
  });

  it('requires api secret on /mcp when auth enforced', async () => {
    const prevRequire = process.env.MEMORY_OS_REQUIRE_API_AUTH;
    const prevSecret = process.env.MEMORY_OS_API_SECRET;
    process.env.MEMORY_OS_REQUIRE_API_AUTH = '1';
    process.env.MEMORY_OS_API_SECRET = 'test-http-secret';
    try {
      const app = createApp({});
      const denied = await app.request('/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-03-26' },
        }),
      });
      expect(denied.status).toBe(401);
      expect(await denied.json()).toEqual({ error: 'unauthorized' });

      const allowed = await app.request('/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-memory-os-api-secret': 'test-http-secret',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-03-26' },
        }),
      });
      expect(allowed.status).toBe(200);
      await expect(allowed.json()).resolves.toMatchObject({
        result: { protocolVersion: '2025-03-26' },
      });
    } finally {
      if (prevRequire === undefined) delete process.env.MEMORY_OS_REQUIRE_API_AUTH;
      else process.env.MEMORY_OS_REQUIRE_API_AUTH = prevRequire;
      if (prevSecret === undefined) delete process.env.MEMORY_OS_API_SECRET;
      else process.env.MEMORY_OS_API_SECRET = prevSecret;
    }
  });

  it('rejects ROMA project-health schedules without an explicit project_id', async () => {
    const gateway = {
      upsertRomaProjectHealthSchedule: vi.fn(),
    };
    const app = createApp({ gateway: gateway as any });
    const res = await app.request('/v1/roma/project-health/schedules', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': cursor,
        'x-actor-key': 'cursor',
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        actor_subject_id: cursor,
        cadence_minutes: 720,
      }),
    });

    expect(res.status).toBe(400);
    expect(gateway.upsertRomaProjectHealthSchedule).not.toHaveBeenCalled();
  });

  it('rejects ROMA QA findings enqueue without an explicit project_id', async () => {
    const gateway = {
      enqueueRomaProjectFindings: vi.fn(),
    };
    const app = createApp({ gateway: gateway as any });
    const res = await app.request('/v1/roma/qa-findings', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': cursor,
        'x-actor-key': 'cursor',
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        actor_subject_id: cursor,
        reason: 'Generate bounded ROMA QA findings.',
      }),
    });

    expect(res.status).toBe(400);
    expect(gateway.enqueueRomaProjectFindings).not.toHaveBeenCalled();
  });

  it('enqueues ROMA QA findings for one explicit project uuid', async () => {
    const gateway = {
      enqueueRomaProjectFindings: vi.fn(async () => ({
        jobId: 'job-findings-1',
        eventId: 'event-findings-1',
        workspaceId,
        projectId,
        requestedBy: cursor,
        executionSubjectId: roma,
        reason: 'Generate bounded ROMA QA findings.',
        idempotencyKey: 'roma-project-findings/test',
        inserted: true,
      })),
    };
    const app = createApp({ gateway: gateway as any });
    const res = await app.request('/v1/roma/qa-findings', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': cursor,
        'x-actor-key': 'cursor',
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: projectId,
        actor_subject_id: cursor,
        idempotency_key: 'slice-03',
        reason: 'Generate bounded ROMA QA findings.',
      }),
    });

    expect(res.status).toBe(200);
    expect(gateway.enqueueRomaProjectFindings).toHaveBeenCalledWith({
      subjectId: cursor,
      workspaceId,
      projectId,
      idempotencyKey: 'slice-03',
      reason: 'Generate bounded ROMA QA findings.',
    });
    const body = (await res.json()) as {
      projectId: string;
      executionSubjectId: string;
      backend: string;
    };
    expect(body.projectId).toBe(projectId);
    expect(body.executionSubjectId).toBe(roma);
    expect(body.backend).toBe('supabase');
  });

  it('upserts and disables a ROMA project-health schedule with one explicit project uuid', async () => {
    const gateway = {
      upsertRomaProjectHealthSchedule: vi.fn(async () => ({
        scheduleId: 'schedule-1',
        workspaceId,
        projectId,
        cadenceMinutes: 720,
        nextRunAt: '2026-08-20T12:00:00.000Z',
        lastEnqueuedAt: null,
        lastPeriodStart: null,
        lastJobId: null,
        lastError: null,
        enabled: false,
        disabledAt: '2026-08-20T02:10:00.000Z',
        disabledReason: 'disabled by operator',
        reason: 'Scheduled ROMA health summary.',
      })),
    };
    const app = createApp({ gateway: gateway as any });
    const res = await app.request('/v1/roma/project-health/schedules', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': cursor,
        'x-actor-key': 'cursor',
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: projectId,
        actor_subject_id: cursor,
        cadence_minutes: 720,
        enabled: false,
        reason: 'Scheduled ROMA health summary.',
      }),
    });

    expect(res.status).toBe(200);
    expect(gateway.upsertRomaProjectHealthSchedule).toHaveBeenCalledWith({
      subjectId: cursor,
      workspaceId,
      projectId,
      cadenceMinutes: 720,
      enabled: false,
      nextRunAt: undefined,
      reason: 'Scheduled ROMA health summary.',
    });
    const body = (await res.json()) as {
      projectId: string;
      enabled: boolean;
      backend: string;
    };
    expect(body.projectId).toBe(projectId);
    expect(body.enabled).toBe(false);
    expect(body.backend).toBe('supabase');
  });

  it('preserves omitted enabled and reason fields on a partial ROMA schedule update', async () => {
    const gateway = {
      upsertRomaProjectHealthSchedule: vi.fn(async () => ({
        scheduleId: 'schedule-1',
        workspaceId,
        projectId,
        cadenceMinutes: 1440,
        nextRunAt: '2026-08-20T12:00:00.000Z',
        lastEnqueuedAt: null,
        lastPeriodStart: null,
        lastJobId: null,
        lastError: null,
        enabled: false,
        disabledAt: '2026-08-20T02:10:00.000Z',
        disabledReason: 'disabled by operator',
        reason: 'Keep the stored reason.',
      })),
    };
    const app = createApp({ gateway: gateway as any });
    const res = await app.request('/v1/roma/project-health/schedules', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': cursor,
        'x-actor-key': 'cursor',
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: projectId,
        actor_subject_id: cursor,
        cadence_minutes: 1440,
      }),
    });

    expect(res.status).toBe(200);
    expect(gateway.upsertRomaProjectHealthSchedule).toHaveBeenCalledWith({
      subjectId: cursor,
      workspaceId,
      projectId,
      cadenceMinutes: 1440,
      enabled: undefined,
      nextRunAt: undefined,
      reason: undefined,
    });
  });

  it('rejects ROMA action budgets without an explicit project_id', async () => {
    const gateway = {
      upsertRomaActionBudget: vi.fn(),
    };
    const app = createApp({ gateway: gateway as any });
    const res = await app.request('/v1/roma/action-budgets', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': owner,
        'x-actor-key': 'owner',
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        actor_subject_id: owner,
        max_actions: 3,
        window_minutes: 1440,
      }),
    });

    expect(res.status).toBe(400);
    expect(gateway.upsertRomaActionBudget).not.toHaveBeenCalled();
  });

  it('upserts and disables a ROMA action budget for one explicit project uuid', async () => {
    const gateway = {
      upsertRomaActionBudget: vi.fn(async () => ({
        budgetId: 'budget-1',
        workspaceId,
        projectId,
        maxActions: 3,
        windowMinutes: 1440,
        enabled: false,
        disabledAt: '2026-08-20T03:00:00.000Z',
        disabledReason: 'disabled by operator',
      })),
    };
    const app = createApp({ gateway: gateway as any });
    const res = await app.request('/v1/roma/action-budgets', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': owner,
        'x-actor-key': 'owner',
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: projectId,
        actor_subject_id: owner,
        max_actions: 3,
        window_minutes: 1440,
        enabled: false,
      }),
    });

    expect(res.status).toBe(200);
    expect(gateway.upsertRomaActionBudget).toHaveBeenCalledWith({
      subjectId: owner,
      workspaceId,
      projectId,
      maxActions: 3,
      windowMinutes: 1440,
      enabled: false,
    });
    const body = (await res.json()) as {
      projectId: string;
      enabled: boolean;
      backend: string;
      disabledReason: string | null;
    };
    expect(body.projectId).toBe(projectId);
    expect(body.enabled).toBe(false);
    expect(body.backend).toBe('supabase');
    expect(body.disabledReason).toBe('disabled by operator');
  });

  it('serves health with embed/vault modes', async () => {
    const app = createApp({});
    const mcpHealth = await app.request('/mcp/health');
    expect(mcpHealth.status).toBe(200);
    const mcpHealthBody = await mcpHealth.json();
    expect(mcpHealthBody.transport).toBe('streamable-http');
    expect(mcpHealthBody.profile).toBeTruthy();
    const mcpGet = await app.request('/mcp');
    expect(mcpGet.status).toBe(405);
    const mcpInit = await app.request('/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26' },
      }),
    });
    expect(mcpInit.status).toBe(200);
    const mcpBody = await mcpInit.json();
    expect(mcpBody.result.serverInfo.name).toBe('memory-os-mcp-gateway');
    expect(mcpBody.result.protocolVersion).toBe('2025-03-26');
    expect(String(mcpBody.result.instructions ?? '')).toMatch(/Memory OS/i);

    const res = await app.request('/health', {
      headers: { 'x-request-id': 'test-req-health-1' },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-request-id')).toBe('test-req-health-1');
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.embedEngine).toBeTruthy();
    expect(body.vaultBackend).toBeTruthy();
    expect(body.mcp).toBe('/mcp');
    expect(body.requestId).toBe('test-req-health-1');
  });

  it('exposes ChatGPT pilot tools when MEMORY_OS_MCP_PROFILE=chatgpt', async () => {
    const prev = process.env.MEMORY_OS_MCP_PROFILE;
    process.env.MEMORY_OS_MCP_PROFILE = 'chatgpt';
    try {
      const app = createApp({});
      const listed = await app.request('/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/list',
          params: {},
        }),
      });
      expect(listed.status).toBe(200);
      const body = await listed.json();
      const names = (
        body.result.tools as Array<{ name: string }>
      ).map((t) => t.name);
      expect([...names].sort()).toEqual([
        'memory.search',
        'memory.get',
        'context.project',
        'capture.text',
        'memory.store_decision',
        'handoff.create',
        'memory.set_status',
      ].sort());

      const blocked = await app.request('/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'oauth.start',
            arguments: {
              workspace_id: workspaceId,
              connector_id: 'github',
              actor_subject_id: chatgpt,
            },
          },
        }),
      });
      const blockedBody = await blocked.json();
      expect(String(blockedBody.error?.message ?? '')).toMatch(
        /not available/i,
      );
    } finally {
      if (prev === undefined) delete process.env.MEMORY_OS_MCP_PROFILE;
      else process.env.MEMORY_OS_MCP_PROFILE = prev;
    }
  });

  it('searches with RRF ranking and packed context', async () => {
    const app = createApp({});
    const res = await app.request('/v1/search', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-actor-key': 'chatgpt',
      },
      body: JSON.stringify({
        query: 'Slice 01',
        project_id: projectId,
        pack_context: true,
        max_context_chars: 2_000,
      }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ranking).toBe('hybrid-rrf');
    expect(body.rankingVersion).toBe(SEARCH_RANKING_VERSION);
    expect(body.rankingWeightsVersion).toBe(SEARCH_RANKING_WEIGHTS_VERSION);
    expect(Array.isArray(body.hits)).toBe(true);
    expect(body.hits.length).toBeGreaterThan(0);
    expect(body.hits[0]?.reason).toBe('hybrid:rrf');
    expect(body.context?.packedCount).toBeGreaterThan(0);
    expect(String(body.context?.text ?? '')).toContain('[1]');

    const emptyWindow = await app.request('/v1/search', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-actor-key': 'chatgpt',
      },
      body: JSON.stringify({
        query: 'Slice 01',
        project_id: projectId,
        recorded_after: '2099-01-01T00:00:00.000Z',
      }),
    });
    expect(emptyWindow.status).toBe(200);
    const emptyBody = await emptyWindow.json();
    expect(emptyBody.hits).toHaveLength(0);
  });

  it('records versioned SLO observations for search, state, write receipt, and webhook ack without payload leakage', async () => {
    resetSloObservations();
    const app = createApp({});

    const search = await app.request('/v1/search', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-actor-key': 'cursor',
      },
      body: JSON.stringify({
        query: 'family travel top-secret-token',
        project_id: memoryOsProjectId,
      }),
    });
    expect(search.status).toBe(200);

    const stateRead = await app.request(`/v1/projects/${memoryOsProjectId}/state`, {
      headers: { 'x-subject-id': owner },
    });
    expect(stateRead.status).toBe(200);

    const stateWrite = await app.request('/v1/capture/text', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-actor-key': 'cursor',
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: memoryOsProjectId,
        title: 'Private MCP payload mirror',
        text: 'private payload body must stay out of telemetry',
        actor_subject_id: cursor,
        idempotency_key: 'm14-slo-capture-1',
        process_now: true,
      }),
    });
    expect(stateWrite.status).toBe(201);

    const webhook = await app.request('/v1/webhooks/missing', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
      },
      body: JSON.stringify({ text: 'private webhook payload' }),
    });
    expect(webhook.status).toBe(404);

    const snapshot = getSloBudgetSnapshot();
    const byId = Object.fromEntries(snapshot.targets.map((target) => [target.id, target]));

    expect(byId['api.availability']?.observations).toMatchObject({
      totalCount: 4,
      errorCount: 0,
    });
    expect(byId['search.hybrid']?.observations).toMatchObject({
      sampleCount: 1,
    });
    expect(byId['project.state']?.observations).toMatchObject({
      sampleCount: 1,
    });
    expect(byId['write.receipt']?.observations).toMatchObject({
      sampleCount: 1,
    });
    expect(byId['webhook.ack']?.observations).toMatchObject({
      sampleCount: 1,
    });

    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain('family travel top-secret-token');
    expect(serialized).not.toContain('private webhook payload');
  });

  it('runs bounded agentic search with an audit trace and zero write attempts', async () => {
    resetSloObservations();
    const store = createSeededStore();
    const app = createApp({ store });

    const res = await app.request('/v1/search', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-actor-key': 'chatgpt',
      },
      body: JSON.stringify({
        query: 'Shared memory remediation',
        project_id: memoryOsProjectId,
        retrieval_mode: 'agentic',
        pack_context: true,
        agentic: {
          max_steps: 2,
          min_evidence_hits: 1,
        },
      }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.agentic.outcome).toBe('answered');
    expect(body.agentic.stopReason).toBe('enough_evidence');
    expect(body.rankingVersion).toBe(SEARCH_RANKING_VERSION);
    expect(body.rankingWeightsVersion).toBe(SEARCH_RANKING_WEIGHTS_VERSION);
    expect(body.agentic.rankingWeightsVersion).toBe(SEARCH_RANKING_WEIGHTS_VERSION);
    expect(body.agentic.toolAllowlist).toEqual(['memory.search']);
    expect(body.agentic.writeActionsAttempted).toBe(0);
    expect(body.agentic.trace.projectId).toBe(memoryOsProjectId);
    expect(body.agentic.trace.steps.length).toBeGreaterThan(0);
    expect(
      body.agentic.trace.steps.some(
        (step: { hop?: { kind?: string } | null }) =>
          step.hop?.kind === 'related_evidence',
      ),
    ).toBe(true);
    expect(body.context?.packedCount).toBeGreaterThan(0);
    expect(store.auditLog[0]?.action).toBe('retrieval.agentic_search.completed');
    expect(store.auditLog[0]?.afterState).toMatchObject({
      mode: 'agentic',
      projectId: memoryOsProjectId,
      toolAllowlist: ['memory.search'],
      writeActionsAttempted: 0,
    });
    const snapshot = getSloBudgetSnapshot();
    const agentic = snapshot.targets.find((target) => target.id === 'search.agentic');
    expect(agentic?.observations).toMatchObject({
      sampleCount: 1,
    });
  });

  it('rejects bounded agentic search without an explicit project_id instead of defaulting to AISTROYKA', async () => {
    const app = createApp({});

    const res = await app.request('/v1/search', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-actor-key': 'cursor',
      },
      body: JSON.stringify({
        query: 'AISTROYKA',
        retrieval_mode: 'agentic',
      }),
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error:
        'project_id is required for bounded agentic retrieval; never default to AISTROYKA',
    });
  });

  it('keeps bounded agentic search scoped to the explicit project on the gateway path', async () => {
    const gateway = {
      search: vi.fn(async () => [
        {
          memory: {
            id: 'scope-hit',
            projectId,
            title: 'Scoped result',
            content: 'This belongs to the explicit project.',
            status: 'verified',
          },
          score: 0.91,
          reason: 'structured+text',
        },
        {
          memory: {
            id: 'scope-leak',
            projectId: otherProjectId,
            title: 'Leaked result',
            content: 'This must be filtered out.',
            status: 'active',
          },
          score: 0.99,
          reason: 'structured+text',
        },
      ]),
      appendAuditEvent: vi.fn(async () => ({})),
      createDecision: vi.fn(async () => ({ id: 'decision-should-not-run' })),
      captureText: vi.fn(async () => ({ process: null })),
    };
    const app = createApp({ gateway: gateway as any });

    const res = await app.request('/v1/search', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-actor-key': 'cursor',
      },
      body: JSON.stringify({
        query: 'Scoped result',
        project_id: projectId,
        retrieval_mode: 'agentic',
        agentic: {
          max_steps: 1,
          min_evidence_hits: 1,
        },
      }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.hits).toHaveLength(1);
    expect(body.hits[0]?.memory?.projectId).toBe(projectId);
    expect(body.agentic.trace.steps[0]?.scopeFilteredCount).toBe(1);
    expect(gateway.appendAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'retrieval.agentic_search.completed',
        afterState: expect.objectContaining({
          mode: 'agentic',
          projectId,
          writeActionsAttempted: 0,
        }),
      }),
    );
    expect(gateway.createDecision).not.toHaveBeenCalled();
    expect(gateway.captureText).not.toHaveBeenCalled();
  });

  it('requires explicit project_id for personalized importance and never defaults to AISTROYKA', async () => {
    const store = new MemoryStore();
    const memory = store.createDecision({
      workspaceId,
      projectId,
      title: 'Personalization target',
      content: 'Explicit project id is required.',
      actorSubjectId: owner,
      idempotencyKey: 'personalization-missing-project',
    });
    const app = createApp({ store });

    const res = await app.request(`/v1/memories/${memory.id}/status`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': owner,
        'x-actor-key': 'owner',
      },
      body: JSON.stringify({
        actor_subject_id: owner,
        reason: 'Should fail without explicit project scope.',
        pinned: true,
      }),
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error:
        'project_id is required for personalized importance; never default to AISTROYKA',
    });
  });

  it('returns importanceDelta null for pin-only personalization writes', async () => {
    const store = new MemoryStore();
    const memory = store.createDecision({
      workspaceId,
      projectId,
      title: 'Pin only target',
      content: 'Pin-only writes should not coerce a delta.',
      actorSubjectId: owner,
      idempotencyKey: 'pin-only-target',
    });
    const app = createApp({ store });

    const res = await app.request(`/v1/memories/${memory.id}/status`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': owner,
        'x-actor-key': 'owner',
      },
      body: JSON.stringify({
        project_id: projectId,
        scope: 'actor',
        actor_subject_id: owner,
        reason: 'Pin only',
        pinned: true,
      }),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(
      expect.objectContaining({
        pinned: true,
        importanceDelta: null,
        cleared: false,
      }),
    );
  });

  it('clears personalization for omitted or null pin+delta payloads and audits the clear', async () => {
    const store = new MemoryStore();
    const memory = store.createDecision({
      workspaceId,
      projectId,
      title: 'Clear personalization target',
      content: 'Clear requests should converge across backends.',
      actorSubjectId: owner,
      idempotencyKey: 'clear-personalization-target',
    });
    const app = createApp({ store });

    const firstSet = await app.request(`/v1/memories/${memory.id}/status`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': owner,
        'x-actor-key': 'owner',
      },
      body: JSON.stringify({
        project_id: projectId,
        scope: 'actor',
        actor_subject_id: owner,
        reason: 'Pin before clear',
        pinned: true,
      }),
    });
    expect(firstSet.status).toBe(200);

    const clearOmitted = await app.request(`/v1/memories/${memory.id}/status`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': owner,
        'x-actor-key': 'owner',
      },
      body: JSON.stringify({
        project_id: projectId,
        scope: 'actor',
        actor_subject_id: owner,
        reason: 'Clear by omission',
      }),
    });
    expect(clearOmitted.status).toBe(200);
    expect(await clearOmitted.json()).toEqual(
      expect.objectContaining({
        pinned: false,
        importanceDelta: null,
        cleared: true,
      }),
    );
    expect(store.memoryPersonalizations.size).toBe(0);

    const secondSet = await app.request(`/v1/memories/${memory.id}/status`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': owner,
        'x-actor-key': 'owner',
      },
      body: JSON.stringify({
        project_id: projectId,
        scope: 'actor',
        actor_subject_id: owner,
        reason: 'Re-pin before explicit null clear',
        pinned: true,
      }),
    });
    expect(secondSet.status).toBe(200);

    const clearExplicitNull = await app.request(`/v1/memories/${memory.id}/status`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': owner,
        'x-actor-key': 'owner',
      },
      body: JSON.stringify({
        project_id: projectId,
        scope: 'actor',
        actor_subject_id: owner,
        reason: 'Clear with explicit null delta',
        pinned: false,
        importance_delta: null,
      }),
    });
    expect(clearExplicitNull.status).toBe(200);
    expect(await clearExplicitNull.json()).toEqual(
      expect.objectContaining({
        pinned: false,
        importanceDelta: null,
        cleared: true,
      }),
    );
    expect(store.memoryPersonalizations.size).toBe(0);
    expect(
      store.auditLog.filter((entry) => entry.action === 'memory.personalization.cleared'),
    ).toHaveLength(2);
  });

  it('keeps personalized importance scoped by actor and project', async () => {
    const store = new MemoryStore();
    const actorScoped = store.createDecision({
      workspaceId,
      projectId: memoryOsProjectId,
      title: 'Cursor actor priority',
      content: 'shared ranking phrase',
      actorSubjectId: owner,
      idempotencyKey: 'actor-priority',
      importance: 0.2,
    });
    const projectDefault = store.createDecision({
      workspaceId,
      projectId: memoryOsProjectId,
      title: 'Project default priority',
      content: 'shared ranking phrase',
      actorSubjectId: owner,
      idempotencyKey: 'project-default-priority',
      importance: 0.2,
    });
    const otherProject = store.createDecision({
      workspaceId,
      projectId: otherProjectId,
      title: 'Other project priority',
      content: 'shared ranking phrase',
      actorSubjectId: owner,
      idempotencyKey: 'other-project-priority',
      importance: 0.2,
    });
    const app = createApp({ store });

    const projectDefaultSet = await app.request(`/v1/memories/${projectDefault.id}/status`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': owner,
        'x-actor-key': 'owner',
      },
      body: JSON.stringify({
        project_id: memoryOsProjectId,
        scope: 'project_default',
        actor_subject_id: owner,
        reason: 'Default project ranking',
        pinned: true,
        importance_delta: 0.1,
      }),
    });
    expect(projectDefaultSet.status).toBe(200);

    const actorSet = await app.request(`/v1/memories/${actorScoped.id}/status`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': cursor,
        'x-actor-key': 'cursor',
      },
      body: JSON.stringify({
        project_id: memoryOsProjectId,
        scope: 'actor',
        actor_subject_id: cursor,
        reason: 'Cursor-specific ranking',
        pinned: true,
        importance_delta: 0.4,
      }),
    });
    expect(actorSet.status).toBe(200);

    const ownerSearch = await app.request('/v1/search', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': owner,
        'x-actor-key': 'owner',
      },
      body: JSON.stringify({
        query: 'shared ranking phrase',
        project_id: memoryOsProjectId,
      }),
    });
    expect(ownerSearch.status).toBe(200);
    const ownerBody = await ownerSearch.json();
    expect(ownerBody.hits[0]?.memory?.id).toBe(projectDefault.id);

    const cursorSearch = await app.request('/v1/search', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': cursor,
        'x-actor-key': 'cursor',
      },
      body: JSON.stringify({
        query: 'shared ranking phrase',
        project_id: memoryOsProjectId,
      }),
    });
    expect(cursorSearch.status).toBe(200);
    const cursorBody = await cursorSearch.json();
    expect(cursorBody.hits[0]?.memory?.id).toBe(actorScoped.id);

    const otherProjectSearch = await app.request('/v1/search', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': owner,
        'x-actor-key': 'owner',
      },
      body: JSON.stringify({
        query: 'shared ranking phrase',
        project_id: otherProjectId,
      }),
    });
    expect(otherProjectSearch.status).toBe(200);
    const otherProjectBody = await otherProjectSearch.json();
    expect(otherProjectBody.hits).toHaveLength(1);
    expect(otherProjectBody.hits[0]?.memory?.id).toBe(otherProject.id);
  });

  it('honors pinned ranking after ACL filtering without creating verified writes', async () => {
    const store = new MemoryStore();
    const app = createApp({ store });

    const visibleCapture = await app.request('/v1/capture/text', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': owner,
        'x-actor-key': 'owner',
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: memoryOsProjectId,
        title: 'Visible pinned memory',
        text: 'acl personalization query',
        actor_subject_id: owner,
        idempotency_key: 'visible-pinned-memory',
        sensitivity: 'internal',
      }),
    });
    expect(visibleCapture.status).toBe(201);
    const visibleBody = (await visibleCapture.json()) as { memoryId: string };

    const restrictedCapture = await app.request('/v1/capture/text', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': owner,
        'x-actor-key': 'owner',
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: memoryOsProjectId,
        title: 'Restricted pinned memory',
        text: 'acl personalization query',
        actor_subject_id: owner,
        idempotency_key: 'restricted-pinned-memory',
        sensitivity: 'restricted',
      }),
    });
    expect(restrictedCapture.status).toBe(201);
    const restrictedBody = (await restrictedCapture.json()) as { memoryId: string };

    for (const memoryId of [visibleBody.memoryId, restrictedBody.memoryId]) {
      const personalized = await app.request(`/v1/memories/${memoryId}/status`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-subject-id': owner,
          'x-actor-key': 'owner',
        },
        body: JSON.stringify({
          project_id: memoryOsProjectId,
          scope: 'project_default',
          actor_subject_id: owner,
          reason: 'Project default pin',
          pinned: true,
        }),
      });
      expect(personalized.status).toBe(200);
    }

    const search = await app.request('/v1/search', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': cursor,
        'x-actor-key': 'cursor',
      },
      body: JSON.stringify({
        query: 'acl personalization query',
        project_id: memoryOsProjectId,
      }),
    });
    expect(search.status).toBe(200);
    const body = await search.json();
    expect(body.hits[0]?.memory?.id).toBe(visibleBody.memoryId);
    expect(
      body.hits.some((hit: { memory?: { id?: string } }) => hit.memory?.id === restrictedBody.memoryId),
    ).toBe(false);
    expect(store.memories.size).toBe(2);
    expect(store.memories.get(visibleBody.memoryId)?.status).toBe('candidate');
    expect(store.memories.get(restrictedBody.memoryId)?.status).toBe('candidate');
    expect(
      store.auditLog.filter((entry) => entry.action === 'memory.personalization.set'),
    ).toHaveLength(2);
  });

  it('previews extraction candidates', async () => {
    const app = createApp({});
    const res = await app.request('/v1/extraction/preview', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-actor-key': 'chatgpt',
      },
      body: JSON.stringify({
        title: 'Pilot',
        text: 'We keep Memory OS in eu-central-1.',
      }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.preview).toBe(true);
    expect(body.candidates.length).toBeGreaterThan(0);
    expect(String(body.engine)).toMatch(/extraction/);
  });

  it('runs extraction with apply flag', async () => {
    const app = createApp({});
    const res = await app.request('/v1/extraction/run', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-actor-key': 'chatgpt',
      },
      body: JSON.stringify({
        title: 'Run',
        text: 'Approve selected extraction candidates in review.',
        workspace_id: workspaceId,
        project_id: projectId,
        actor_subject_id: chatgpt,
        apply: true,
        idempotency_prefix: `extract-run-${Date.now()}`,
      }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.applied).toBe(true);
    expect(body.apply?.applied).toBeGreaterThan(0);
  });

  it('applies extraction candidates into memories', async () => {
    const app = createApp({});
    const res = await app.request('/v1/extraction/apply', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-actor-key': 'chatgpt',
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: projectId,
        actor_subject_id: chatgpt,
        idempotency_prefix: `extract-apply-${Date.now()}`,
        candidates: [
          {
            title: 'Region fact',
            content: 'Primary region is eu-central-1',
            memoryType: 'fact',
            confidence: 0.8,
          },
          {
            title: 'Ship decision',
            content: 'Accept RG0 and continue M4 extraction path',
            memoryType: 'decision',
            confidence: 0.9,
          },
        ],
      }),
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.applied).toBe(2);
    expect(body.failed).toBe(0);
    expect(body.items).toHaveLength(2);
  });

  it('filters memories by recorded_at window', async () => {
    const app = createApp({});
    const ownerId = '33333333-3333-4333-8333-333333333301';
    await app.request('/v1/memories', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': ownerId,
        'x-actor-key': 'owner',
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: projectId,
        memory_type: 'fact',
        title: 'Temporal window note',
        content: 'inside recorded_after filter',
        actor_subject_id: ownerId,
        idempotency_key: `temporal-${Date.now()}`,
      }),
    });
    const farFuture = '2099-01-01T00:00:00.000Z';
    const empty = await app.request(
      `/v1/memories?recorded_after=${encodeURIComponent(farFuture)}`,
      { headers: { 'x-subject-id': ownerId } },
    );
    expect(empty.status).toBe(200);
    const emptyBody = await empty.json();
    expect(emptyBody.memories).toEqual([]);

    const past = '2000-01-01T00:00:00.000Z';
    const listed = await app.request(
      `/v1/memories?recorded_after=${encodeURIComponent(past)}&limit=100`,
      { headers: { 'x-subject-id': ownerId } },
    );
    expect(listed.status).toBe(200);
    const body = await listed.json();
    expect(
      body.memories.some(
        (m: { title?: string }) => m.title === 'Temporal window note',
      ),
    ).toBe(true);
  });

  it('exports full memories for owner', async () => {
    const app = createApp({});
    const ownerId = '33333333-3333-4333-8333-333333333301';
    await app.request('/v1/memories', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': ownerId,
        'x-actor-key': 'owner',
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: projectId,
        memory_type: 'fact',
        title: 'Export full',
        content: 'y'.repeat(600),
        actor_subject_id: ownerId,
        idempotency_key: `export-full-${Date.now()}`,
      }),
    });
    const denied = await app.request('/v1/export/memories', {
      headers: { 'x-actor-key': 'chatgpt' },
    });
    expect(denied.status).toBe(403);
    const res = await app.request(`/v1/export/memories?project_id=${projectId}&limit=50`, {
      headers: { 'x-subject-id': ownerId, 'x-actor-key': 'owner' },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.format).toBe('memory-os.export.memories.v1');
    expect(body.count).toBeGreaterThan(0);
    const hit = body.memories.find(
      (m: { title?: string }) => m.title === 'Export full',
    );
    expect(hit?.content?.length).toBe(600);
  });

  it('requires explicit project_id for owner export', async () => {
    const app = createApp({});
    const ownerId = '33333333-3333-4333-8333-333333333301';
    const res = await app.request('/v1/export/memories?limit=25', {
      headers: { 'x-subject-id': ownerId, 'x-actor-key': 'owner' },
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(String(body.error)).toContain('project_id is required for export');
  });

  it('denies roma reading personal memory', async () => {
    const app = createApp({});
    const created = await app.request('/v1/memories', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': owner,
        'x-actor-key': 'owner',
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: projectId,
        memory_type: 'fact',
        title: 'Personal note',
        content: 'Private email summary that ROMA must not read.',
        actor_subject_id: owner,
        idempotency_key: `roma-personal-${Date.now()}`,
        sensitivity: 'personal',
      }),
    });
    expect(created.status).toBe(201);
    const body = (await created.json()) as { id: string };
    const denied = await app.request(`/v1/memories/${body.id}`, {
      headers: {
        'x-subject-id': roma,
        'x-actor-key': 'roma',
      },
    });
    expect(denied.status).toBe(403);
  });

  it('gets memory offline with full content', async () => {
    const app = createApp({});
    const ownerId = '33333333-3333-4333-8333-333333333301';
    const created = await app.request('/v1/memories', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': ownerId,
        'x-actor-key': 'owner',
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: projectId,
        memory_type: 'fact',
        title: 'Full get',
        content: 'x'.repeat(600),
        actor_subject_id: ownerId,
        idempotency_key: `get-full-${Date.now()}`,
      }),
    });
    expect(created.status).toBe(201);
    const body = (await created.json()) as { id: string };
    expect(body.id).toBeTruthy();
    const res = await app.request(`/v1/memories/${body.id}`, {
      headers: {
        'x-subject-id': ownerId,
        'x-actor-key': 'owner',
      },
    });
    expect(res.status).toBe(200);
    const got = (await res.json()) as { memory: { content: string } };
    expect(got.memory.content.length).toBe(600);
  });

  it('returns provenance and evidence for captured memory', async () => {
    const app = createApp({});
    const captured = await app.request('/v1/capture/text', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': chatgpt,
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: projectId,
        title: 'Evidence alpha',
        text: 'Evidence should surface in memory detail.',
        actor_subject_id: chatgpt,
        idempotency_key: 'memory-detail-evidence-1',
      }),
    });
    expect(captured.status).toBe(201);
    const created = (await captured.json()) as { memoryId: string };
    const detail = await app.request(`/v1/memories/${created.memoryId}`, {
      headers: { 'x-subject-id': owner, 'x-actor-key': 'owner' },
    });
    expect(detail.status).toBe(200);
    const body = (await detail.json()) as {
      memory: {
        source?: { sourceEventId?: string };
        evidence?: unknown[];
        provenance?: { origin?: string };
      };
    };
    expect(body.memory.source?.sourceEventId).toBeTruthy();
    expect(Array.isArray(body.memory.evidence)).toBe(true);
    expect(body.memory.evidence?.length).toBeGreaterThan(0);
    expect(body.memory.provenance?.origin).toBeTruthy();
  });

  it('creates and lists privacy requests for owner', async () => {
    const app = createApp({});
    const ownerId = '33333333-3333-4333-8333-333333333301';
    const created = await app.request('/v1/privacy/requests', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': ownerId,
        'x-actor-key': 'owner',
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: projectId,
        actor_subject_id: ownerId,
        request_type: 'correction',
        target_memory_id: '99999999-0000-4000-8000-000000000499',
        reason: 'The date should be corrected.',
        correction_text: 'Use the updated date from the signed brief.',
        idempotency_key: 'privacy-request-1',
      }),
    });
    expect(created.status).toBe(201);
    const listed = await app.request(
      `/v1/privacy/requests?workspace_id=${workspaceId}&limit=10`,
      {
        headers: {
          'x-subject-id': ownerId,
          'x-actor-key': 'owner',
        },
      },
    );
    expect(listed.status).toBe(200);
    const body = await listed.json();
    expect(body.requests).toHaveLength(1);
    expect(body.requests[0].requestType).toBe('correction');
    expect(body.requests[0].correctionText).toContain('updated date');
  });

  it('keeps privacy execution, full export, and retention owner-only and Supabase-backed', async () => {
    const app = createApp({});
    const requestId = '99999999-0000-4000-8000-000000000498';

    const ownerExport = await app.request(
      `/v1/export/privacy?workspace_id=${workspaceId}&project_id=${memoryOsProjectId}`,
      {
        headers: { 'x-subject-id': owner, 'x-actor-key': 'owner' },
      },
    );
    expect(ownerExport.status).toBe(501);

    const nonOwnerExport = await app.request(
      `/v1/export/privacy?workspace_id=${workspaceId}&project_id=${memoryOsProjectId}`,
      {
        headers: { 'x-subject-id': chatgpt, 'x-actor-key': 'chatgpt' },
      },
    );
    expect(nonOwnerExport.status).toBe(403);

    const execute = await app.request(`/v1/privacy/requests/${requestId}/execute`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': owner,
        'x-actor-key': 'owner',
      },
      body: JSON.stringify({ actor_subject_id: owner }),
    });
    expect(execute.status).toBe(501);

    const retention = await app.request('/v1/privacy/retention/run', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': owner,
        'x-actor-key': 'owner',
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: memoryOsProjectId,
        actor_subject_id: owner,
        dry_run: true,
      }),
    });
    expect(retention.status).toBe(501);
  });

  it('passes bounded privacy export pagination to the durable gateway', async () => {
    const gateway = {
      exportPrivacyBundle: vi.fn(async () => ({
        format: 'memory-os.privacy-export.v1',
        counts: { memories: 501 },
        pagination: { limit: 500, offset: 500, nextOffset: null, hasMore: false },
        memories: [],
        sourceEvents: [],
        artifacts: [],
        connectorAccounts: [],
        privacyRequests: [],
      })),
    };
    const app = createApp({ gateway: gateway as any });
    const snapshotAt = '2026-10-15T21:00:00.000Z';
    const exportId = '99999999-0000-4000-8000-000000000499';
    const response = await app.request(
      `/v1/export/privacy?workspace_id=${workspaceId}&project_id=${memoryOsProjectId}&limit=999&offset=500&snapshot_at=${encodeURIComponent(snapshotAt)}&export_id=${exportId}`,
      { headers: { 'x-subject-id': owner, 'x-actor-key': 'owner' } },
    );

    expect(response.status).toBe(200);
    expect(gateway.exportPrivacyBundle).toHaveBeenCalledWith({
      subjectId: owner,
      workspaceId,
      projectId: memoryOsProjectId,
      limit: 500,
      offset: 500,
      snapshotAt,
      exportId,
    });
  });

  it('rejects an invalid privacy export snapshot cursor', async () => {
    const gateway = { exportPrivacyBundle: vi.fn() };
    const app = createApp({ gateway: gateway as any });
    const response = await app.request(
      `/v1/export/privacy?workspace_id=${workspaceId}&project_id=${memoryOsProjectId}&snapshot_at=not-a-timestamp`,
      { headers: { 'x-subject-id': owner, 'x-actor-key': 'owner' } },
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'invalid_snapshot_at' });
    expect(gateway.exportPrivacyBundle).not.toHaveBeenCalled();
  });

  it('rejects an invalid privacy export materialization cursor', async () => {
    const gateway = { exportPrivacyBundle: vi.fn() };
    const app = createApp({ gateway: gateway as any });
    const response = await app.request(
      `/v1/export/privacy?workspace_id=${workspaceId}&project_id=${memoryOsProjectId}&export_id=not-a-uuid`,
      { headers: { 'x-subject-id': owner, 'x-actor-key': 'owner' } },
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'invalid_export_id' });
    expect(gateway.exportPrivacyBundle).not.toHaveBeenCalled();
  });

  it('rejects future retention cutoffs before reaching the gateway', async () => {
    const gateway = { runRetentionPolicy: vi.fn() };
    const app = createApp({ gateway: gateway as any });
    const response = await app.request('/v1/privacy/retention/run', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': owner,
        'x-actor-key': 'owner',
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: memoryOsProjectId,
        actor_subject_id: owner,
        as_of: '2999-01-01T00:00:00.000Z',
        dry_run: false,
      }),
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: 'as_of_must_not_be_in_the_future',
    });
    expect(gateway.runRetentionPolicy).not.toHaveBeenCalled();
  });

  it('requires explicit project_id for privacy requests', async () => {
    const app = createApp({});
    const ownerId = '33333333-3333-4333-8333-333333333301';
    const created = await app.request('/v1/privacy/requests', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': ownerId,
        'x-actor-key': 'owner',
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        actor_subject_id: ownerId,
        request_type: 'deletion',
        target_memory_id: '99999999-0000-4000-8000-000000000497',
        reason: 'Project scope must be explicit.',
        idempotency_key: 'privacy-request-no-project-1',
      }),
    });
    expect(created.status).toBe(400);
    const body = await created.json();
    expect(String(body.error)).toContain('project_id is required');
  });

  it('corrects a memory by superseding it with an authoritative replacement', async () => {
    const app = createApp({});
    const ownerId = '33333333-3333-4333-8333-333333333301';
    const captured = await app.request('/v1/capture/text', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': chatgpt,
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: projectId,
        title: 'Correction target',
        text: 'The launch date is August 15.',
        actor_subject_id: chatgpt,
        idempotency_key: 'memory-correct-1',
      }),
    });
    expect(captured.status).toBe(201);
    const created = (await captured.json()) as { memoryId: string };

    const corrected = await app.request(`/v1/memories/${created.memoryId}`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': ownerId,
        'x-actor-key': 'owner',
      },
      body: JSON.stringify({
        title: 'Correction target',
        content: 'The launch date is August 19.',
        reason: 'Confirmed against the signed release note.',
        actor_subject_id: ownerId,
      }),
    });
    expect(corrected.status).toBe(200);
    const correctedBody = (await corrected.json()) as {
      supersededId: string;
      authoritativeId: string;
      supersededStatus: string;
      authoritativeStatus: string;
      reason: string;
    };
    expect(correctedBody.supersededId).toBe(created.memoryId);
    expect(correctedBody.authoritativeId).not.toBe(created.memoryId);
    expect(correctedBody.supersededStatus).toBe('superseded');
    expect(correctedBody.authoritativeStatus).toBe('verified');
    expect(correctedBody.reason).toContain('signed release note');

    const superseded = await app.request(`/v1/memories/${created.memoryId}`, {
      headers: {
        'x-subject-id': ownerId,
        'x-actor-key': 'owner',
      },
    });
    expect(superseded.status).toBe(200);
    const supersededBody = (await superseded.json()) as {
      memory: {
        status: string;
        supersededBy?: string | null;
        metadata?: Record<string, unknown>;
      };
    };
    expect(supersededBody.memory.status).toBe('superseded');
    expect(supersededBody.memory.supersededBy).toBe(correctedBody.authoritativeId);
    expect(supersededBody.memory.metadata?.correction_reason).toBe(
      'Confirmed against the signed release note.',
    );

    const authoritative = await app.request(`/v1/memories/${correctedBody.authoritativeId}`, {
      headers: {
        'x-subject-id': ownerId,
        'x-actor-key': 'owner',
      },
    });
    expect(authoritative.status).toBe(200);
    const authoritativeBody = (await authoritative.json()) as {
      memory: {
        status: string;
        content: string;
        metadata?: Record<string, unknown>;
      };
    };
    expect(authoritativeBody.memory.status).toBe('verified');
    expect(authoritativeBody.memory.content).toContain('August 19');
    expect(authoritativeBody.memory.metadata?.corrected_from).toBe(created.memoryId);
    expect(authoritativeBody.memory.metadata?.correction_reason).toBe(
      'Confirmed against the signed release note.',
    );

    const audit = await app.request(
      `/v1/audit?workspace_id=${workspaceId}&project_id=${projectId}&limit=20`,
      {
        headers: {
          'x-subject-id': ownerId,
          'x-actor-key': 'owner',
        },
      },
    );
    expect(audit.status).toBe(200);
    const auditBody = (await audit.json()) as {
      events: Array<{ action: string; reason?: string | null; afterState?: Record<string, unknown> }>;
    };
    expect(auditBody.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: 'memory.correct',
          reason: 'Confirmed against the signed release note.',
          afterState: expect.objectContaining({
            supersededId: created.memoryId,
            authoritativeId: correctedBody.authoritativeId,
          }),
        }),
      ]),
    );
  });

  it('rejects memory correction without a reason', async () => {
    const app = createApp({});
    const ownerId = '33333333-3333-4333-8333-333333333301';
    const captured = await app.request('/v1/capture/text', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': chatgpt,
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: projectId,
        title: 'Missing reason target',
        text: 'This note lacks a correction reason.',
        actor_subject_id: chatgpt,
        idempotency_key: 'memory-correct-missing-reason-1',
      }),
    });
    const created = (await captured.json()) as { memoryId: string };

    const corrected = await app.request(`/v1/memories/${created.memoryId}`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': ownerId,
        'x-actor-key': 'owner',
      },
      body: JSON.stringify({
        content: 'Updated body without an audit reason.',
        actor_subject_id: ownerId,
      }),
    });
    expect(corrected.status).toBe(400);
    const body = await corrected.json();
    expect(String(body.error)).toContain('reason');
  });

  it('forbids non-owner memory correction', async () => {
    const app = createApp({});
    const captured = await app.request('/v1/capture/text', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': chatgpt,
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: projectId,
        title: 'Unauthorized correction target',
        text: 'Only the owner may correct this note.',
        actor_subject_id: chatgpt,
        idempotency_key: 'memory-correct-forbidden-1',
      }),
    });
    const created = (await captured.json()) as { memoryId: string };

    const corrected = await app.request(`/v1/memories/${created.memoryId}`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': cursor,
        'x-actor-key': 'cursor',
      },
      body: JSON.stringify({
        content: 'Unauthorized rewrite attempt.',
        reason: 'Cursor tried to correct an owner-only memory.',
        actor_subject_id: cursor,
      }),
    });
    expect(corrected.status).toBe(403);
  });

  it('lists audit events after status changes, handoffs, privacy, and export', async () => {
    const app = createApp({});
    const ownerId = '33333333-3333-4333-8333-333333333301';
    const captured = await app.request('/v1/capture/text', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': chatgpt,
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: projectId,
        title: 'Audit target',
        text: 'This captured note will be reviewed.',
        actor_subject_id: chatgpt,
        idempotency_key: 'audit-capture-1',
      }),
    });
    const captureBody = (await captured.json()) as { memoryId: string };

    await app.request(`/v1/memories/${captureBody.memoryId}/status`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': ownerId,
        'x-actor-key': 'owner',
      },
      body: JSON.stringify({
        status: 'verified',
        reason: 'Reviewed by owner for audit trail',
        actor_subject_id: ownerId,
      }),
    });

    await app.request('/v1/handoffs', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': cursor,
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: memoryOsProjectId,
        from_subject_id: cursor,
        to_subject_id: chatgpt,
        idempotency_key: 'audit-handoff-1',
        payload: {
          completed: ['reviewed candidate memory'],
          artifacts: [],
          validation: ['api tests'],
          open_items: ['finish privacy wiring'],
          blockers: [],
          recommended_next: ['inspect audit timeline'],
        },
      }),
    });

    await app.request('/v1/privacy/requests', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': ownerId,
        'x-actor-key': 'owner',
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: projectId,
        actor_subject_id: ownerId,
        request_type: 'deletion',
        target_memory_id: captureBody.memoryId,
        reason: 'Owner requested deletion audit trail.',
        idempotency_key: 'audit-privacy-1',
      }),
    });

    await app.request(
      `/v1/export/memories?project_id=${projectId}&limit=10`,
      {
      headers: {
        'x-subject-id': ownerId,
        'x-actor-key': 'owner',
      },
      },
    );

    const audit = await app.request(
      `/v1/audit?workspace_id=${workspaceId}&limit=20`,
      {
        headers: {
          'x-subject-id': ownerId,
          'x-actor-key': 'owner',
        },
      },
    );
    expect(audit.status).toBe(200);
    const body = (await audit.json()) as {
      events: Array<{
        action: string;
        reason?: string | null;
        afterState?: Record<string, unknown> | null;
      }>;
    };
    const actions = body.events.map((event) => event.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        'memory.set_status',
        'handoff.create',
        'privacy.request.submitted',
        'memory.export',
      ]),
    );
    const privacyAudit = body.events.find(
      (event) => event.action === 'privacy.request.submitted',
    );
    expect(privacyAudit?.reason).toBe('privacy request submitted');
    expect(JSON.stringify(privacyAudit)).not.toContain(
      'Owner requested deletion audit trail.',
    );
    const exportAudit = body.events.find((event) => event.action === 'memory.export');
    expect(exportAudit?.afterState).toMatchObject({
      projectId,
    });
    expect(JSON.stringify(exportAudit)).not.toContain(captureBody.memoryId);
    expect(JSON.stringify(exportAudit)).not.toContain(
      'This captured note will be reviewed.',
    );
  });

  it('returns a live agent-rights matrix', async () => {
    const app = createApp({});
    const res = await app.request(`/v1/agents/rights?workspace_id=${workspaceId}`, {
      headers: { 'x-subject-id': cursor, 'x-actor-key': 'cursor' },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.currentActor.subjectId).toBe(cursor);
    expect(body.actors).toHaveLength(4);
    expect(
      body.actors.some(
        (row: { externalKey?: string; rights?: unknown[] }) =>
          row.externalKey === 'cursor' && Array.isArray(row.rights) && row.rights.length > 0,
      ),
    ).toBe(true);
    expect(
      body.actors.some(
        (row: {
          externalKey?: string;
          purpose?: string;
          allowedTools?: string[];
          rights?: Array<{ resourceType?: string; actions?: string[] }>;
        }) =>
          row.externalKey === 'roma' &&
          typeof row.purpose === 'string' &&
          row.purpose.includes('QA') &&
          Array.isArray(row.allowedTools) &&
          row.allowedTools.includes('handoff.create') &&
          Array.isArray(row.rights) &&
          row.rights.some(
            (right) =>
              right.resourceType === 'handoff' &&
              Array.isArray(right.actions) &&
              right.actions.includes('write'),
          ),
      ),
    ).toBe(true);
  });

  it('embeds offline rejection without supabase gateway', async () => {
    const app = createApp({});
    const ownerId = '33333333-3333-4333-8333-333333333301';
    const res = await app.request(
      '/v1/memories/11111111-1111-4111-8111-111111111199/embed',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-subject-id': ownerId,
          'x-actor-key': 'owner',
        },
        body: JSON.stringify({
          workspace_id: workspaceId,
          actor_subject_id: ownerId,
          title: 't',
          text: 'body',
        }),
      },
    );
    expect(res.status).toBe(501);
  });

  it('embed-missing offline rejection without supabase gateway', async () => {
    const app = createApp({});
    const ownerId = '33333333-3333-4333-8333-333333333301';
    const res = await app.request('/v1/memories/embed-missing', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': ownerId,
        'x-actor-key': 'owner',
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        actor_subject_id: ownerId,
        limit: 5,
      }),
    });
    expect(res.status).toBe(501);
  });

  it('returns empty outbox offline for owner', async () => {
    const app = createApp({});
    const ownerId = '33333333-3333-4333-8333-333333333301';
    const res = await app.request(
      `/v1/outbox/pending?workspace_id=${workspaceId}`,
      {
        headers: {
          'x-subject-id': ownerId,
          'x-actor-key': 'owner',
        },
      },
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.count).toBe(0);
    expect(body.backend).toBe('memory-store');
  });

  it('runs offline consolidation for duplicate candidates', async () => {
    const app = createApp({});
    const ownerId = '33333333-3333-4333-8333-333333333301';
    const common = {
      workspace_id: workspaceId,
      project_id: projectId,
      actor_subject_id: chatgpt,
      title: 'Offline consolidation twin',
      text: 'duplicate candidate for consolidation harness',
    };
    await app.request('/v1/capture/text', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': chatgpt,
      },
      body: JSON.stringify({
        ...common,
        idempotency_key: `consol/offline-a-${Date.now()}`,
      }),
    });
    await app.request('/v1/capture/text', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': chatgpt,
      },
      body: JSON.stringify({
        ...common,
        title: 'offline consolidation twin',
        idempotency_key: `consol/offline-b-${Date.now()}`,
      }),
    });
    const res = await app.request('/v1/consolidation/run', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': ownerId,
        'x-actor-key': 'owner',
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        actor_subject_id: ownerId,
        apply: true,
      }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.backend).toBe('memory-store');
    expect(body.planned).toBeGreaterThanOrEqual(1);
    expect(body.applied.length).toBeGreaterThanOrEqual(1);
  });

  it('rejects proactive consolidation without explicit project_id', async () => {
    const app = createApp({});
    const ownerId = '33333333-3333-4333-8333-333333333301';

    const res = await app.request('/v1/consolidation/run', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': ownerId,
        'x-actor-key': 'owner',
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        actor_subject_id: ownerId,
        proactive: true,
      }),
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(
      expect.objectContaining({
        error:
          'project_id is required for proactive consolidation; never default to AISTROYKA',
      }),
    );
  });

  it('keeps proactive consolidation scoped to the explicit project and audits the run', async () => {
    const app = createApp({});
    const ownerId = '33333333-3333-4333-8333-333333333301';
    await app.request('/v1/decisions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': ownerId,
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: projectId,
        actor_subject_id: ownerId,
        title: 'API base URL',
        content: 'Use https://api.example.com.',
        idempotency_key: `api-proactive-decision-${Date.now()}`,
      }),
    });
    await app.request('/v1/capture/text', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': chatgpt,
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: projectId,
        actor_subject_id: chatgpt,
        title: 'Scoped proactive duplicate',
        text: 'first scoped copy',
        idempotency_key: `api-proactive-a-${Date.now()}`,
      }),
    });
    await app.request('/v1/capture/text', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': chatgpt,
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: projectId,
        actor_subject_id: chatgpt,
        title: 'scoped proactive duplicate',
        text: 'second scoped copy',
        idempotency_key: `api-proactive-b-${Date.now()}`,
      }),
    });
    await app.request('/v1/capture/text', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': chatgpt,
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: projectId,
        actor_subject_id: chatgpt,
        title: 'api base url',
        text: 'Use https://staging.example.com until cutover.',
        idempotency_key: `api-proactive-conflict-${Date.now()}`,
      }),
    });
    await app.request('/v1/capture/text', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': chatgpt,
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: otherProjectId,
        actor_subject_id: chatgpt,
        title: 'api base url',
        text: 'Other project must not pair here.',
        idempotency_key: `api-proactive-other-${Date.now()}`,
      }),
    });

    const res = await app.request('/v1/consolidation/run', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': ownerId,
        'x-actor-key': 'owner',
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        actor_subject_id: ownerId,
        project_id: projectId,
        proactive: true,
        apply: true,
      }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.backend).toBe('memory-store');
    expect(body.projectId).toBe(projectId);
    expect(body.verifiedWrites).toBe(0);
    expect(body.auditEventId).toBeTruthy();
    expect(body.detectedConflicts).toEqual([
      expect.objectContaining({
        reason: 'same-title-divergent-content',
      }),
    ]);
    expect(body.persistedConflictIds).toHaveLength(1);
    expect(
      body.detectedConflicts.every(
        (entry: { memoryIds: string[] }) => entry.memoryIds.length === 2,
      ),
    ).toBe(true);
  });


  it('defaults consolidation to proposal-only and requires explicit apply', async () => {
    const app = createApp({});
    const ownerId = '33333333-3333-4333-8333-333333333301';
    await app.request('/v1/capture/text', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': chatgpt,
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: projectId,
        actor_subject_id: chatgpt,
        title: 'Proposal only twin',
        text: 'same body',
        idempotency_key: `proposal-only-a-${Date.now()}`,
      }),
    });
    await app.request('/v1/capture/text', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': chatgpt,
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: projectId,
        actor_subject_id: chatgpt,
        title: 'proposal only twin',
        text: 'same body',
        idempotency_key: `proposal-only-b-${Date.now()}`,
      }),
    });

    const planned = await app.request('/v1/consolidation/run', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': ownerId,
        'x-actor-key': 'owner',
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        actor_subject_id: ownerId,
        project_id: projectId,
        proactive: true,
      }),
    });
    expect(planned.status).toBe(200);
    const plannedBody = await planned.json();
    expect(plannedBody.proposalOnly ?? true).toBe(true);
    expect(plannedBody.applied).toEqual([]);
    expect(plannedBody.persistedConflictIds.length).toBeGreaterThanOrEqual(1);
    expect(plannedBody.planned).toBeGreaterThanOrEqual(1);

    const conflictId = plannedBody.persistedConflictIds[0] as string;
    const approved = await app.request(`/v1/consolidation/conflicts/${conflictId}/decide`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': ownerId,
        'x-actor-key': 'owner',
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        actor_subject_id: ownerId,
        decision: 'approve',
        reason: 'independent owner review of near-duplicate proposal',
        keeper_id: plannedBody.pairs[0]?.keeperId,
        duplicate_id: plannedBody.pairs[0]?.duplicateId,
      }),
    });
    expect(approved.status).toBe(200);
    const approvedBody = await approved.json();
    expect(approvedBody.status).toBe('resolved');

    const rolledBack = await app.request(`/v1/consolidation/conflicts/${conflictId}/decide`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': ownerId,
        'x-actor-key': 'owner',
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        actor_subject_id: ownerId,
        decision: 'rollback',
        reason: 'rollback approved supersession for fixture',
      }),
    });
    expect(rolledBack.status).toBe(200);
    expect((await rolledBack.json()).status).toBe('candidate');
  });

  it('persists near-duplicate proposals on the default non-proactive run', async () => {
    const app = createApp({});
    const ownerId = '33333333-3333-4333-8333-333333333301';
    const first = await app.request('/v1/capture/text', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': chatgpt,
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: projectId,
        actor_subject_id: chatgpt,
        title: 'Default run twin',
        text: 'same body',
        idempotency_key: `default-run-a-${Date.now()}`,
      }),
    });
    const second = await app.request('/v1/capture/text', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': chatgpt,
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: projectId,
        actor_subject_id: chatgpt,
        title: 'default run twin',
        text: 'same body',
        idempotency_key: `default-run-b-${Date.now()}`,
      }),
    });
    const firstBody = (await first.json()) as { memoryId: string };
    const secondBody = (await second.json()) as { memoryId: string };

    const planned = await app.request('/v1/consolidation/run', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': ownerId,
        'x-actor-key': 'owner',
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        actor_subject_id: ownerId,
      }),
    });
    expect(planned.status).toBe(200);
    const plannedBody = await planned.json();
    expect(plannedBody.proposalOnly).toBe(true);
    expect(plannedBody.applied).toEqual([]);
    expect(plannedBody.persistedConflictIds.length).toBeGreaterThanOrEqual(1);
    expect(plannedBody.planned).toBeGreaterThanOrEqual(1);

    const approved = await app.request(
      `/v1/consolidation/conflicts/${plannedBody.persistedConflictIds[0]}/decide`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-subject-id': ownerId,
          'x-actor-key': 'owner',
        },
        body: JSON.stringify({
          workspace_id: workspaceId,
          actor_subject_id: ownerId,
          decision: 'approve',
          reason: 'default-run proposal is independently reviewable',
        }),
      },
    );
    expect(approved.status).toBe(200);
    const approvedBody = await approved.json();
    expect(approvedBody.status).toBe('resolved');
    const keptId =
      approvedBody.resolution?.keeperId === firstBody.memoryId
        ? firstBody.memoryId
        : secondBody.memoryId;
    const retiredId = keptId === firstBody.memoryId ? secondBody.memoryId : firstBody.memoryId;
    const kept = await app.request(`/v1/memories/${keptId}`, {
      headers: { 'x-subject-id': ownerId, 'x-actor-key': 'owner' },
    });
    const retired = await app.request(`/v1/memories/${retiredId}`, {
      headers: { 'x-subject-id': ownerId, 'x-actor-key': 'owner' },
    });
    expect((await kept.json()).memory.status).not.toBe('superseded');
    expect((await retired.json()).memory.status).toBe('superseded');
  });

  it('keeps consolidation proposals project-scoped and supports reject', async () => {
    const app = createApp({});
    const ownerId = '33333333-3333-4333-8333-333333333301';
    await app.request('/v1/capture/text', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': chatgpt,
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: projectId,
        actor_subject_id: chatgpt,
        title: 'Reject proposal gate',
        text: 'alpha',
        idempotency_key: `reject-a-${Date.now()}`,
      }),
    });
    await app.request('/v1/capture/text', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': chatgpt,
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: projectId,
        actor_subject_id: chatgpt,
        title: 'reject proposal gate',
        text: 'beta',
        idempotency_key: `reject-b-${Date.now()}`,
      }),
    });
    const planned = await app.request('/v1/consolidation/run', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': ownerId,
        'x-actor-key': 'owner',
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        actor_subject_id: ownerId,
        project_id: projectId,
        proactive: true,
      }),
    });
    expect(planned.status).toBe(200);
    const plannedBody = await planned.json();
    expect(plannedBody.persistedConflictIds.length).toBeGreaterThanOrEqual(1);

    const other = await app.request('/v1/consolidation/run', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': ownerId,
        'x-actor-key': 'owner',
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        actor_subject_id: ownerId,
        project_id: otherProjectId,
        proactive: true,
      }),
    });
    expect(other.status).toBe(200);
    const otherBody = await other.json();
    const plannedIds = new Set(
      (plannedBody.detectedConflicts ?? []).flatMap(
        (entry: { memoryIds: string[] }) => entry.memoryIds,
      ),
    );
    for (const entry of otherBody.detectedConflicts ?? []) {
      for (const memoryId of entry.memoryIds as string[]) {
        expect(plannedIds.has(memoryId)).toBe(false);
      }
    }

    const dismissed = await app.request(
      `/v1/consolidation/conflicts/${plannedBody.persistedConflictIds[0]}/decide`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-subject-id': ownerId,
          'x-actor-key': 'owner',
        },
        body: JSON.stringify({
          workspace_id: workspaceId,
          actor_subject_id: ownerId,
          decision: 'dismiss',
          reason: 'rejected contradictory proposal',
        }),
      },
    );
    expect(dismissed.status).toBe(200);
    expect((await dismissed.json()).status).toBe('dismissed');
  });

  it('idempotently ingests events', async () => {
    const app = createApp({});
    const payload = {
      schema_version: '1.0',
      workspace_id: workspaceId,
      source: { provider: 'manual' },
      event_type: 'note.created',
      observed_at: '2026-08-11T08:00:00.000Z',
      idempotency_key: 'manual/note-1',
      content: { text: 'hello' },
      scope: {
        project_id: projectId,
        sensitivity: 'internal',
        storage_mode: 'indexed',
      },
    };
    const a = await app.request('/v1/ingestion/events', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': chatgpt,
      },
      body: JSON.stringify(payload),
    });
    const b = await app.request('/v1/ingestion/events', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': chatgpt,
      },
      body: JSON.stringify(payload),
    });
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect((await a.json()).id).toBe((await b.json()).id);
  });

  it('rejects Apple companion ingest when project_id is omitted', async () => {
    const app = createApp({});
    const res = await app.request('/v1/ingestion/apple-items', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': owner,
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        actor_subject_id: owner,
        device_id: 'iphone-15-pro',
        item_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        kind: 'text',
        title: 'Missing project',
        text: 'Should fail instead of defaulting to AISTROYKA.',
        storage_mode: 'indexed',
        sensitivity: 'internal',
        idempotency_key: 'apple-share/missing-project',
        source: 'share_extension',
      }),
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'project_id is required for this write',
    });
  });

  it('accepts Apple companion ingest with a project slug and preserves provenance identifiers', async () => {
    const app = createApp({});
    const res = await app.request('/v1/ingestion/apple-items', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': owner,
      },
      body: JSON.stringify({
        workspace_id: workspaceId,
        project_id: 'aistroyka',
        actor_subject_id: owner,
        device_id: 'iphone-15-pro',
        item_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        kind: 'photo',
        title: 'Shared whiteboard',
        filename: 'whiteboard.jpeg',
        mime_type: 'image/jpeg',
        storage_mode: 'reference',
        sensitivity: 'internal',
        idempotency_key: 'apple-share/iphone-15-pro/whiteboard-1',
        delete_local_after_ack: true,
        process_now: false,
        source: 'share_extension',
        identifiers: {
          local_identifier: 'APPLE-LOCAL-1',
          cloud_identifier: 'APPLE-CLOUD-1',
        },
        metadata: {
          album: 'Sprint Review',
        },
      }),
    });

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.backend).toBe('memory-store');
    expect(body.projectId).toBe(projectId);
    expect(body.normalized.envelope.scope.project_id).toBe(projectId);
    expect(body.normalized.envelope.scope.storage_mode).toBe('reference');
    expect(body.normalized.envelope.provenance.local_identifier).toBe('APPLE-LOCAL-1');
    expect(body.normalized.envelope.provenance.cloud_identifier).toBe('APPLE-CLOUD-1');
  });

  it('lists project-scoped Apple transferred objects across companion, share, PhotoKit, and Files sources', async () => {
    const store = new MemoryStore();
    seedAppleTransferredMemory(store, {
      memoryId: '10101010-1010-4010-8010-101010101010',
      title: 'Shared whiteboard',
      source: 'share_extension',
      kind: 'photo',
      itemId: 'SHARE-1',
      filename: 'whiteboard.jpeg',
    });
    seedAppleTransferredMemory(store, {
      memoryId: '20202020-2020-4020-8020-202020202020',
      title: 'Companion note',
      source: 'companion_app',
      kind: 'text',
      itemId: 'COMPANION-1',
      text: 'Captured from the companion app.',
    });
    seedAppleTransferredMemory(store, {
      memoryId: '30303030-3030-4030-8030-303030303030',
      title: 'Selected receipt',
      source: 'photo_library',
      kind: 'photo',
      itemId: 'PHOTO-1',
      filename: 'receipt.heic',
      sensitivity: 'personal',
    });
    seedAppleTransferredMemory(store, {
      memoryId: '40404040-4040-4040-8040-404040404040',
      title: 'Picked roadmap',
      source: 'document_picker',
      kind: 'file',
      itemId: 'FILE-1',
      filename: 'roadmap.md',
    });
    store.captureText({
      workspaceId,
      projectId,
      title: 'Manual capture',
      text: 'This should not appear in Apple transferred objects.',
      actorSubjectId: owner,
      idempotencyKey: 'manual-capture-1',
    });

    const app = createApp({ store });
    const res = await app.request(
      `/v1/apple/transferred-objects?workspace_id=${workspaceId}&project_id=aistroyka&limit=10`,
      {
        headers: {
          'x-subject-id': owner,
          'x-actor-key': 'owner',
        },
      },
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.objects).toHaveLength(4);
    expect(body.objects.map((object: { source: string }) => object.source).sort()).toEqual([
      'companion_app',
      'document_picker',
      'photo_library',
      'share_extension',
    ]);
  });

  it('rejects transferred-object listing without an explicit project_id', async () => {
    const app = createApp({ store: new MemoryStore() });
    const res = await app.request(`/v1/apple/transferred-objects?workspace_id=${workspaceId}`, {
      headers: {
        'x-subject-id': owner,
        'x-actor-key': 'owner',
      },
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'project_id is required for this read',
    });
  });

  it('tombstones a transferred Apple object through the existing memory status path', async () => {
    const store = new MemoryStore();
    const memory = seedAppleTransferredMemory(store, {
      memoryId: '50505050-5050-4050-8050-505050505050',
      title: 'Delete me from Apple list',
      source: 'share_extension',
      kind: 'photo',
      itemId: 'DELETE-1',
      filename: 'delete-me.jpeg',
    });
    const app = createApp({ store });

    const denied = await app.request(`/v1/apple/transferred-objects/${memory.id}/delete`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': owner,
        'x-actor-key': 'owner',
      },
      body: JSON.stringify({
        actor_subject_id: owner,
        reason: 'Missing project_id must fail.',
      }),
    });
    expect(denied.status).toBe(400);
    expect(await denied.json()).toEqual({
      error: 'project_id is required for this write',
    });

    const deleted = await app.request(`/v1/apple/transferred-objects/${memory.id}/delete`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': owner,
        'x-actor-key': 'owner',
      },
      body: JSON.stringify({
        project_id: 'aistroyka',
        actor_subject_id: owner,
        reason: 'User requested deletion from Memory OS.',
      }),
    });
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual(
      expect.objectContaining({
        id: memory.id,
        status: 'deleted',
        deleted: true,
        projectId: projectId,
      }),
    );

    const listed = await app.request(
      `/v1/apple/transferred-objects?workspace_id=${workspaceId}&project_id=${projectId}&limit=10`,
      {
        headers: {
          'x-subject-id': owner,
          'x-actor-key': 'owner',
        },
      },
    );
    expect(listed.status).toBe(200);
    expect((await listed.json()).objects).toEqual([]);

    const search = await app.request('/v1/search', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-subject-id': owner,
        'x-actor-key': 'owner',
      },
      body: JSON.stringify({
        query: 'Delete me from Apple list',
        project_id: projectId,
      }),
    });
    expect(search.status).toBe(200);
    expect((await search.json()).hits).toEqual([]);
  });

  it('fails closed for graph reads without an explicit project or durable backend', async () => {
    const app = createApp({});

    const missingProject = await app.request('/v1/entities?query=Slice', {
      headers: { 'x-actor-key': 'cursor' },
    });
    expect(missingProject.status).toBe(400);
    expect(await missingProject.json()).toEqual({ error: 'project_id is required' });

    const missingInspectorProject = await app.request(
      '/v1/entities/eeeeeeee-eeee-4eee-8eee-eeeeeeeeee41',
      { headers: { 'x-actor-key': 'cursor' } },
    );
    expect(missingInspectorProject.status).toBe(400);
    expect(await missingInspectorProject.json()).toEqual({
      error: 'project_id is required',
    });

    const localOnly = await app.request(
      `/v1/entities?project_id=${memoryOsProjectId}&query=Slice`,
      { headers: { 'x-actor-key': 'cursor' } },
    );
    expect(localOnly.status).toBe(501);
    expect(await localOnly.json()).toMatchObject({
      error: 'not_implemented',
      available: false,
      backend: 'memory-store',
    });
  });

  it('routes entity search, inspector and bounded traversal through the gateway', async () => {
    const entityId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee41';
    const gateway = {
      searchEntities: vi.fn(async () => ({
        projectId: memoryOsProjectId,
        query: 'Slice',
        entities: [{ id: entityId, projectId: memoryOsProjectId }],
        count: 1,
        limit: 20,
        backend: 'supabase',
      })),
      getEntityGraph: vi.fn(async () => ({
        projectId: memoryOsProjectId,
        entity: { id: entityId, projectId: memoryOsProjectId },
        aliases: [],
        edges: [],
        memories: [],
        budget: { maxEdges: 48 },
        backend: 'supabase',
      })),
      graphRetrieve: vi.fn(async () => ({
        projectId: memoryOsProjectId,
        seedEntityIds: [entityId],
        nodes: [{ id: entityId }],
        edges: [],
        memories: [],
        trace: { visitedNodeCount: 1, traversedEdgeCount: 0 },
        backend: 'supabase',
      })),
    };
    const app = createApp({ gateway: gateway as any });

    const search = await app.request(
      `/v1/entities?project_id=${memoryOsProjectId}&query=Slice&limit=20`,
      { headers: { 'x-actor-key': 'cursor' } },
    );
    expect(search.status).toBe(200);
    expect(gateway.searchEntities).toHaveBeenCalledWith({
      subjectId: cursor,
      projectId: memoryOsProjectId,
      query: 'Slice',
      limit: 20,
    });

    const detail = await app.request(
      `/v1/entities/${entityId}?project_id=${memoryOsProjectId}`,
      {
      headers: { 'x-actor-key': 'cursor' },
      },
    );
    expect(detail.status).toBe(200);
    expect(gateway.getEntityGraph).toHaveBeenCalledWith({
      subjectId: cursor,
      projectId: memoryOsProjectId,
      entityId,
      maxEdges: 48,
    });

    const graph = await app.request('/v1/graph/retrieve', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-actor-key': 'cursor',
      },
      body: JSON.stringify({
        project_id: memoryOsProjectId,
        seed_entity_ids: [entityId],
        max_hops: 2,
        max_nodes: 24,
        max_edges: 48,
        min_confidence: 0.7,
      }),
    });
    expect(graph.status).toBe(200);
    expect(gateway.graphRetrieve).toHaveBeenCalledWith({
      subjectId: cursor,
      projectId: memoryOsProjectId,
      seedEntityIds: [entityId],
      maxHops: 2,
      maxNodes: 24,
      maxEdges: 48,
      minConfidence: 0.7,
    });
  });

  it('requires an explicit project and durable backend for graph-ranked search', async () => {
    const app = createApp({});
    const missingProject = await app.request('/v1/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-actor-key': 'cursor' },
      body: JSON.stringify({ query: 'Slice 01', retrieval_mode: 'graph' }),
    });
    expect(missingProject.status).toBe(400);
    expect(await missingProject.json()).toEqual({
      error:
        'project_id is required for graph retrieval; never default to AISTROYKA',
    });

    const localOnly = await app.request('/v1/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-actor-key': 'cursor' },
      body: JSON.stringify({
        query: 'Slice 01',
        project_id: memoryOsProjectId,
        retrieval_mode: 'graph',
      }),
    });
    expect(localOnly.status).toBe(501);
    expect(await localOnly.json()).toMatchObject({
      error: 'not_implemented',
      available: false,
      backend: 'memory-store',
    });
  });

  it('fuses evidence-bearing live graph memories with hybrid RRF results', async () => {
    const entityId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee61';
    const linkedMemoryId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa61';
    const distractorMemoryId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa62';
    const evidenceLessMemoryId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa63';
    const gateway = {
      search: vi.fn(async () => [
        {
          memory: {
            id: distractorMemoryId,
            title: 'Slice deployment notes',
            content: 'A lexical distractor about deployment.',
            status: 'verified',
            projectId: memoryOsProjectId,
            recordedAt: '2026-08-01T00:00:00.000Z',
          },
          score: 1,
          reason: 'rpc',
        },
        {
          memory: {
            id: linkedMemoryId,
            title: 'Canonical Slice 01 kickoff',
            content: 'The evidence-backed kickoff decision.',
            status: 'verified',
            projectId: memoryOsProjectId,
            recordedAt: '2026-08-02T00:00:00.000Z',
          },
          score: 0.8,
          reason: 'rpc',
        },
      ]),
      searchEntities: vi.fn(async () => ({
        projectId: memoryOsProjectId,
        query: 'Slice 01',
        entities: [
          {
            id: entityId,
            projectId: memoryOsProjectId,
            stableId: 'entity:decision:slice-01',
            entityClass: 'Decision',
            canonicalName: 'Slice 01',
            status: 'active',
            confidence: 1,
            sourceRef: `memory:${linkedMemoryId}`,
            aliases: [],
            memoryCount: 1,
            searchRank: 1,
          },
        ],
        count: 1,
        limit: 8,
        backend: 'supabase',
      })),
      graphRetrieve: vi.fn(async () => ({
        projectId: memoryOsProjectId,
        seedEntityIds: [entityId],
        nodes: [{ id: entityId, stableId: 'entity:decision:slice-01' }],
        edges: [
          {
            sourceRef: `memory:${linkedMemoryId}`,
            confidence: 1,
          },
        ],
        memories: [
          {
            id: linkedMemoryId,
            title: 'Canonical Slice 01 kickoff',
            status: 'verified',
            memoryType: 'decision',
            graphScore: 1,
            entityIds: [entityId],
            evidenceRefs: [`memory-entity:${linkedMemoryId}`],
            recordedAt: '2026-08-02T00:00:00.000Z',
          },
          {
            id: evidenceLessMemoryId,
            title: 'Unsupported graph assertion',
            status: 'verified',
            memoryType: 'fact',
            graphScore: 1,
            entityIds: [entityId],
            evidenceRefs: [],
            recordedAt: '2026-08-03T00:00:00.000Z',
          },
          {
            id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa64',
            title: 'Old evidence-bearing graph memory',
            status: 'verified',
            memoryType: 'fact',
            graphScore: 1,
            entityIds: [entityId],
            evidenceRefs: ['memory-entity:old'],
            recordedAt: '2025-08-03T00:00:00.000Z',
          },
        ],
        budget: { maxHops: 2, maxNodes: 24, maxEdges: 48, minConfidence: 0.7 },
        trace: {
          visitedNodeCount: 1,
          traversedEdgeCount: 1,
          stoppedReason: 'complete',
          evidenceRequired: true,
          packVersion: 'm17-s05-v1',
        },
        backend: 'supabase',
      })),
    };
    const app = createApp({ gateway: gateway as any });

    const response = await app.request('/v1/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-actor-key': 'cursor' },
      body: JSON.stringify({
        query: 'Slice 01',
        project_id: memoryOsProjectId,
        retrieval_mode: 'graph',
        pack_context: true,
        recorded_after: '2026-01-01T00:00:00.000Z',
      }),
    });
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.ranking).toBe('hybrid-rrf+graph-evidence');
    expect(payload.graph).toMatchObject({
      enabled: true,
      packVersion: 'm17-s06-v1',
      graphHitCount: 3,
      fusedHitCount: 2,
    });
    expect(payload.hits[0]).toMatchObject({
      memory: { id: linkedMemoryId },
      graphScore: 1,
      evidenceRefs: [`memory-entity:${linkedMemoryId}`],
    });
    expect(
      payload.hits.some(
        (hit: { memory?: { id?: string } }) => hit.memory?.id === evidenceLessMemoryId,
      ),
    ).toBe(false);
    expect(
      payload.hits.some(
        (hit: { memory?: { id?: string } }) =>
          hit.memory?.id === 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa64',
      ),
    ).toBe(false);
    expect(payload.context.citations[0].memoryId).toBe(linkedMemoryId);
    expect(gateway.graphRetrieve).toHaveBeenCalledWith({
      subjectId: cursor,
      projectId: memoryOsProjectId,
      seedEntityIds: [entityId],
      maxHops: 2,
      maxNodes: 24,
      maxEdges: 48,
      minConfidence: 0.7,
    });

    const hybridOnly = await app.request('/v1/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-actor-key': 'cursor' },
      body: JSON.stringify({
        query: 'Slice 01',
        project_id: memoryOsProjectId,
        retrieval_mode: 'hybrid',
      }),
    });
    expect(hybridOnly.status).toBe(200);
    expect((await hybridOnly.json()).ranking).toBe('hybrid-rrf');
    expect(gateway.searchEntities).toHaveBeenCalledTimes(1);
    expect(gateway.graphRetrieve).toHaveBeenCalledTimes(1);
  });

  it('falls back transparently to hybrid ranking when graph seeds are absent', async () => {
    const memoryId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa71';
    const gateway = {
      search: vi.fn(async () => [
        {
          memory: {
            id: memoryId,
            title: 'Unlinked memory',
            content: 'No entity name matches this query.',
            status: 'verified',
            projectId: memoryOsProjectId,
          },
          score: 1,
        },
      ]),
      searchEntities: vi.fn(async () => ({
        projectId: memoryOsProjectId,
        query: 'unlinked',
        entities: [],
        count: 0,
        limit: 8,
        backend: 'supabase',
      })),
      graphRetrieve: vi.fn(),
    };
    const app = createApp({ gateway: gateway as any });
    const response = await app.request('/v1/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-actor-key': 'cursor' },
      body: JSON.stringify({
        query: 'unlinked',
        project_id: memoryOsProjectId,
        retrieval_mode: 'graph',
      }),
    });
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.ranking).toBe('hybrid-rrf');
    expect(payload.graph).toMatchObject({
      enabled: false,
      reason: 'no graph seeds; hybrid-only retrieval',
      packVersion: 'm17-s06-v1',
    });
    expect(payload.hits[0].memory.id).toBe(memoryId);
    expect(gateway.graphRetrieve).not.toHaveBeenCalled();
  });

  it('accepts uppercase project UUIDs while validating canonical RPC echoes', async () => {
    const uppercaseProjectId = memoryOsProjectId.toUpperCase();
    const entityId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee91';
    const gateway = {
      search: vi.fn(async () => [
        {
          memory: {
            id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa91',
            title: 'Uppercase project test',
            content: 'Case-normalized project boundary.',
            status: 'verified',
            projectId: memoryOsProjectId,
          },
          score: 1,
        },
      ]),
      searchEntities: vi.fn(async () => ({
        projectId: memoryOsProjectId,
        query: 'uppercase',
        entities: [
          {
            id: entityId,
            projectId: memoryOsProjectId,
            stableId: 'entity:project:uppercase',
          },
        ],
        count: 1,
        limit: 8,
        backend: 'supabase',
      })),
      graphRetrieve: vi.fn(async () => ({
        projectId: memoryOsProjectId,
        seedEntityIds: [entityId],
        nodes: [{ id: entityId, stableId: 'entity:project:uppercase' }],
        edges: [],
        memories: [],
        budget: { maxHops: 2, maxNodes: 24, maxEdges: 48, minConfidence: 0.7 },
        trace: {
          visitedNodeCount: 1,
          traversedEdgeCount: 0,
          stoppedReason: 'complete',
          evidenceRequired: true,
          packVersion: 'm17-s05-v1',
        },
        backend: 'supabase',
      })),
    };
    const app = createApp({ gateway: gateway as any });
    const response = await app.request('/v1/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-actor-key': 'cursor' },
      body: JSON.stringify({
        query: 'uppercase',
        project_id: uppercaseProjectId,
        retrieval_mode: 'graph',
      }),
    });

    expect(response.status).toBe(200);
    expect((await response.json()).graph).toMatchObject({
      enabled: true,
      packVersion: 'm17-s06-v1',
    });
  });

  it('exposes bounded owner governance fallbacks without inventing live data', async () => {
    const app = createApp({});
    const headers = { 'x-subject-id': owner, 'x-actor-key': 'owner' };

    const overview = await app.request(
      `/v1/governance/overview?workspace_id=${workspaceId}&project_id=${memoryOsProjectId}`,
      { headers },
    );
    expect(overview.status).toBe(200);
    expect(await overview.json()).toMatchObject({
      workspaceId,
      projectId: memoryOsProjectId,
      backend: 'memory-store',
      freshness: { status: 'unknown', slaSeconds: 86_400 },
      routing: { unclassified: 0 },
      jobs: { queued: 0, running: 0, failed: 0, deadLetter: 0 },
    });

    const inbox = await app.request(
      `/v1/routing/unclassified?workspace_id=${workspaceId}`,
      { headers },
    );
    expect(inbox.status).toBe(200);
    expect(await inbox.json()).toMatchObject({
      count: 0,
      items: [],
      backend: 'memory-store',
    });

    const jobs = await app.request(`/v1/jobs?workspace_id=${workspaceId}`, {
      headers,
    });
    expect(jobs.status).toBe(200);
    expect(await jobs.json()).toMatchObject({
      count: 0,
      jobs: [],
      backend: 'memory-store',
    });
  });

  it('keeps every governance read and routing mutation owner-only', async () => {
    const app = createApp({});
    const headers = { 'x-subject-id': cursor, 'x-actor-key': 'cursor' };

    const responses = await Promise.all([
      app.request(`/v1/governance/overview?workspace_id=${workspaceId}`, { headers }),
      app.request(`/v1/routing/unclassified?workspace_id=${workspaceId}`, { headers }),
      app.request(`/v1/jobs?workspace_id=${workspaceId}`, { headers }),
      app.request('/v1/routing/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/correct', {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({
          corrected_project_id: memoryOsProjectId,
          classification: 'MOVE_TO_MEMORY_OS',
          reason: 'Unauthorized routing attempt.',
        }),
      }),
    ]);

    expect(responses.map((response) => response.status)).toEqual([403, 403, 403, 403]);
  });

  it('requires explicit workspace scope for governance queues', async () => {
    const app = createApp({});
    const headers = { 'x-subject-id': owner, 'x-actor-key': 'owner' };
    const responses = await Promise.all([
      app.request('/v1/governance/overview', { headers }),
      app.request('/v1/routing/unclassified', { headers }),
      app.request('/v1/jobs', { headers }),
    ]);
    expect(responses.map((response) => response.status)).toEqual([400, 400, 400]);
  });
});
