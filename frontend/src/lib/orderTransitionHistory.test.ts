import { describe, expect, test } from 'vitest';
import { readOrderTransitionHistory } from './orderTransitionHistory';

describe('readOrderTransitionHistory', () => {
  test('merges applied and refused events chronologically with stable tied timestamps', () => {
    const history = readOrderTransitionHistory({
      status: 'src_locked',
      transitions: [
        { from: null, to: 'announced', timestamp: 10, payload: { preimage: 'private' } },
        { from: 'src_locked', to: 'completed', timestamp: 20 },
      ],
      rejectedTransitions: [
        { from: 'src_locked', to: 'completed', code: 'INVALID_EDGE', timestamp: 10, writer: 'internal' },
      ],
    });

    expect(history.currentStatus).toBe('src_locked');
    expect(history.events).toEqual([
      { kind: 'applied', from: null, to: 'announced', timestamp: 10 },
      { kind: 'refused', from: 'src_locked', to: 'completed', reasonCode: 'INVALID_EDGE', timestamp: 10 },
      { kind: 'applied', from: 'src_locked', to: 'completed', timestamp: 20 },
    ]);
    expect(JSON.stringify(history)).not.toContain('private');
    expect(JSON.stringify(history)).not.toContain('internal');
  });

  test('rejects malformed responses rather than rendering success-shaped empty history', () => {
    expect(() => readOrderTransitionHistory({ transitions: [] })).toThrow(/invalid transition history/i);
  });
});
