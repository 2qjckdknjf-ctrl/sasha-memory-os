import { describe, expect, it } from 'vitest';
import {
  createDecisionSchema,
  setMemoryPersonalizationSchema,
} from './memory.js';

describe('setMemoryPersonalizationSchema', () => {
  it('accepts a clear payload when pinned and importance_delta are omitted', () => {
    const parsed = setMemoryPersonalizationSchema.parse({
      project_id: '44444444-4444-4444-8444-444444444401',
      actor_subject_id: '33333333-3333-4333-8333-333333333301',
      reason: 'Clear personalization by omission.',
    });
    expect(parsed.pinned).toBeUndefined();
    expect(parsed.importance_delta).toBeUndefined();
  });

  it('accepts a clear payload when pinned is false and importance_delta is null', () => {
    const parsed = setMemoryPersonalizationSchema.parse({
      project_id: '44444444-4444-4444-8444-444444444401',
      actor_subject_id: '33333333-3333-4333-8333-333333333301',
      reason: 'Clear personalization with explicit null.',
      pinned: false,
      importance_delta: null,
    });
    expect(parsed.pinned).toBe(false);
    expect(parsed.importance_delta).toBeNull();
  });
});

describe('createDecisionSchema', () => {
  it('drops caller-supplied source classification and verification', () => {
    const parsed = createDecisionSchema.parse({
      workspace_id: '11111111-1111-4111-8111-111111111111',
      project_id: '44444444-4444-4444-8444-444444444402',
      title: 'Ordinary decision',
      content: 'Caller cannot self-assert verification.',
      idempotency_key: 'decision-self-assert',
      actor_subject_id: '33333333-3333-4333-8333-333333333303',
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
    });

    expect(parsed).not.toHaveProperty('metadata');
    expect(parsed).not.toHaveProperty('sourceClassification');
  });
});
