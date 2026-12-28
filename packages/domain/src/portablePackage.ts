import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import type { MemoryConflictRecord, MemoryRecord } from './memory.js';
import type { SourceEvent } from './store.js';

export const PORTABLE_PACKAGE_FORMAT = 'memory-os.portable-package.v1' as const;
export const PORTABLE_PACKAGE_ENCRYPTION = 'aes-256-gcm' as const;

export type PortablePackageJson = {
  format: typeof PORTABLE_PACKAGE_FORMAT;
  workspaceId: string;
  projectId: string;
  exportedAt: string;
  memories: MemoryRecord[];
  sourceEvents: SourceEvent[];
  conflicts: MemoryConflictRecord[];
};

export type PortablePackageFiles = {
  markdown: string;
  json: string;
};

export type EncryptedPortablePackage = {
  format: typeof PORTABLE_PACKAGE_FORMAT;
  encryption: typeof PORTABLE_PACKAGE_ENCRYPTION;
  salt: string;
  iv: string;
  tag: string;
  ciphertext: string;
};

export type RestoredPortablePackage = {
  workspaceId: string;
  projectId: string;
  memories: MemoryRecord[];
  sourceEvents: SourceEvent[];
  conflicts: MemoryConflictRecord[];
};

function requireExplicitProject(projectId: string | null | undefined): string {
  const value = projectId?.trim() ?? '';
  if (!value) {
    throw new Error('portable package requires an explicit project_id');
  }
  return value;
}

function provenanceOf(memory: MemoryRecord): Record<string, unknown> {
  const provenance = memory.metadata.provenance;
  return provenance && typeof provenance === 'object' && !Array.isArray(provenance)
    ? (provenance as Record<string, unknown>)
    : {};
}

function assertProjectScoped(
  projectId: string,
  memories: MemoryRecord[],
  sourceEvents: SourceEvent[],
  conflicts: MemoryConflictRecord[],
): void {
  for (const memory of memories) {
    if (memory.projectId !== projectId) {
      throw new Error('portable package memory project mismatch');
    }
  }
  for (const event of sourceEvents) {
    if (event.projectId !== null && event.projectId !== projectId) {
      throw new Error('portable package source event project mismatch');
    }
  }
  for (const conflict of conflicts) {
    if (conflict.projectId !== projectId) {
      throw new Error('portable package conflict project mismatch');
    }
  }
}

export function buildPortablePackage(input: {
  workspaceId: string;
  projectId: string;
  exportedAt?: string;
  memories: MemoryRecord[];
  sourceEvents?: SourceEvent[];
  conflicts?: MemoryConflictRecord[];
}): PortablePackageJson {
  const projectId = requireExplicitProject(input.projectId);
  const memories = input.memories
    .filter((memory) => memory.projectId === projectId)
    .map((memory) => structuredClone(memory))
    .sort((left, right) => left.id.localeCompare(right.id));
  const memoryIds = new Set(memories.map((memory) => memory.id));
  const sourceEventIds = new Set(
    memories
      .map((memory) => memory.sourceEventId)
      .filter((value): value is string => Boolean(value)),
  );
  const sourceEvents = (input.sourceEvents ?? [])
    .filter(
      (event) =>
        (event.projectId === projectId || event.projectId === null) &&
        sourceEventIds.has(event.id),
    )
    .map((event) => structuredClone(event))
    .sort((left, right) => left.id.localeCompare(right.id));
  const conflicts = (input.conflicts ?? [])
    .filter(
      (conflict) =>
        conflict.projectId === projectId &&
        conflict.memoryIds.every((memoryId) => memoryIds.has(memoryId)),
    )
    .map((conflict) => structuredClone(conflict))
    .sort((left, right) => left.id.localeCompare(right.id));

  return {
    format: PORTABLE_PACKAGE_FORMAT,
    workspaceId: input.workspaceId,
    projectId,
    exportedAt: input.exportedAt ?? new Date().toISOString(),
    memories,
    sourceEvents,
    conflicts,
  };
}

export function renderPortableMarkdown(pkg: PortablePackageJson): string {
  const lines = [
    '# Memory OS portable package',
    '',
    `- format: ${pkg.format}`,
    `- workspaceId: ${pkg.workspaceId}`,
    `- projectId: ${pkg.projectId}`,
    `- exportedAt: ${pkg.exportedAt}`,
    '',
  ];
  for (const memory of pkg.memories) {
    const provenance = provenanceOf(memory);
    lines.push(`## memory ${memory.id}`);
    lines.push(`- sourceEventId: ${memory.sourceEventId ?? ''}`);
    lines.push(`- projectId: ${memory.projectId ?? ''}`);
    lines.push(`- status: ${memory.status}`);
    lines.push(`- supersededBy: ${memory.supersededBy ?? ''}`);
    lines.push(`- provenanceOrigin: ${String(provenance.origin ?? '')}`);
    lines.push(`- title: ${memory.title.replace(/\s+/g, ' ').trim()}`);
    lines.push('');
  }
  for (const conflict of pkg.conflicts) {
    lines.push(`## conflict ${conflict.id}`);
    lines.push(`- projectId: ${conflict.projectId}`);
    lines.push(`- memoryIds: ${conflict.memoryIds.join(',')}`);
    lines.push(`- status: ${conflict.status}`);
    lines.push('');
  }
  return lines.join('\n');
}

export function serializePortablePackage(pkg: PortablePackageJson): PortablePackageFiles {
  return {
    markdown: renderPortableMarkdown(pkg),
    json: `${JSON.stringify(pkg, null, 2)}\n`,
  };
}

function deriveKey(passphrase: string, salt: Buffer): Buffer {
  if (!passphrase) {
    throw new Error('portable package passphrase is required');
  }
  return scryptSync(passphrase, salt, 32);
}

export function encryptPortableJson(
  json: string,
  passphrase: string,
): EncryptedPortablePackage {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', deriveKey(passphrase, salt), iv);
  const ciphertext = Buffer.concat([cipher.update(json, 'utf8'), cipher.final()]);
  return {
    format: PORTABLE_PACKAGE_FORMAT,
    encryption: PORTABLE_PACKAGE_ENCRYPTION,
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

export function decryptPortableJson(
  encrypted: EncryptedPortablePackage,
  passphrase: string,
): string {
  if (encrypted.format !== PORTABLE_PACKAGE_FORMAT) {
    throw new Error('portable package format mismatch');
  }
  if (encrypted.encryption !== PORTABLE_PACKAGE_ENCRYPTION) {
    throw new Error('portable package encryption mismatch');
  }
  const decipher = createDecipheriv(
    'aes-256-gcm',
    deriveKey(passphrase, Buffer.from(encrypted.salt, 'base64')),
    Buffer.from(encrypted.iv, 'base64'),
  );
  decipher.setAuthTag(Buffer.from(encrypted.tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(encrypted.ciphertext, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

function normalizeMarkdown(markdown: string): string {
  return markdown.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function markdownIds(markdown: string, heading: 'memory' | 'conflict'): string[] {
  const pattern = heading === 'memory'
    ? /^## memory (\S+)$/gm
    : /^## conflict (\S+)$/gm;
  return [...markdown.matchAll(pattern)].map((match) => match[1] ?? '');
}

function markdownBlock(
  markdown: string,
  heading: 'memory' | 'conflict',
  id: string,
): string {
  return markdown.split(`## ${heading} ${id}\n`)[1]?.split('\n## ')[0] ?? '';
}

function markdownField(
  markdown: string,
  heading: 'memory' | 'conflict',
  id: string,
  field: string,
): string {
  const match = markdownBlock(markdown, heading, id).match(
    new RegExp(`^- ${field}: (.*)$`, 'm'),
  );
  return match?.[1] ?? '';
}

export function restorePortablePackage(input: {
  projectId: string;
  markdown: string;
  json: string;
}): RestoredPortablePackage {
  const projectId = requireExplicitProject(input.projectId);
  const markdown = normalizeMarkdown(input.markdown);
  const parsed = JSON.parse(input.json) as PortablePackageJson;
  if (parsed.format !== PORTABLE_PACKAGE_FORMAT) {
    throw new Error('portable package format mismatch');
  }
  if (parsed.projectId !== projectId) {
    throw new Error('portable package project mismatch');
  }
  assertProjectScoped(
    projectId,
    parsed.memories,
    parsed.sourceEvents,
    parsed.conflicts,
  );

  const jsonMemoryIds = parsed.memories.map((memory) => memory.id);
  const markdownMemoryIds = markdownIds(markdown, 'memory');
  if (jsonMemoryIds.join('\n') !== markdownMemoryIds.join('\n')) {
    throw new Error('portable package markdown memory ids do not match json');
  }
  const jsonConflictIds = parsed.conflicts.map((conflict) => conflict.id);
  const markdownConflictIds = markdownIds(markdown, 'conflict');
  if (jsonConflictIds.join('\n') !== markdownConflictIds.join('\n')) {
    throw new Error('portable package markdown conflict ids do not match json');
  }

  const memoryIds = new Set(jsonMemoryIds);
  const sourceEventIds = new Set(parsed.sourceEvents.map((event) => event.id));
  for (const memory of parsed.memories) {
    if (markdownField(markdown, 'memory', memory.id, 'sourceEventId') !== (memory.sourceEventId ?? '')) {
      throw new Error('portable package source event id mismatch');
    }
    if (markdownField(markdown, 'memory', memory.id, 'projectId') !== (memory.projectId ?? '')) {
      throw new Error('portable package markdown project mismatch');
    }
    if (markdownField(markdown, 'memory', memory.id, 'supersededBy') !== (memory.supersededBy ?? '')) {
      throw new Error('portable package conflicting version mismatch');
    }
    const provenance = provenanceOf(memory);
    if (markdownField(markdown, 'memory', memory.id, 'provenanceOrigin') !== String(provenance.origin ?? '')) {
      throw new Error('portable package provenance mismatch');
    }
    if (memory.sourceEventId && !sourceEventIds.has(memory.sourceEventId)) {
      throw new Error('portable package missing source event');
    }
    const provenanceSourceEventId = provenance.sourceEventId;
    if (
      typeof provenanceSourceEventId === 'string' &&
      provenanceSourceEventId &&
      provenanceSourceEventId !== memory.sourceEventId
    ) {
      throw new Error('portable package provenance source mismatch');
    }
  }

  for (const conflict of parsed.conflicts) {
    if (
      markdownField(markdown, 'conflict', conflict.id, 'memoryIds') !==
      conflict.memoryIds.join(',')
    ) {
      throw new Error('portable package conflict memory ids mismatch');
    }
    if (conflict.memoryIds.some((memoryId) => !memoryIds.has(memoryId))) {
      throw new Error('portable package conflict memory missing');
    }
  }

  return {
    workspaceId: parsed.workspaceId,
    projectId,
    memories: parsed.memories.map((memory) => structuredClone(memory)),
    sourceEvents: parsed.sourceEvents.map((event) => structuredClone(event)),
    conflicts: parsed.conflicts.map((conflict) => structuredClone(conflict)),
  };
}
