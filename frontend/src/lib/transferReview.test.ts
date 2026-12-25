import { describe, expect, it } from 'vitest';
import {
  acceptQuote,
  cancelReview,
  confirmReview,
  initialReviewState,
  isWalletRejection,
  receiveQuote,
  startReview,
  submissionFailed,
  submissionSucceeded,
  syncDraft,
  type TransferDraft,
  type TransferReviewState,
} from './transferReview';

const draft: TransferDraft = { route: 'eth_to_xlm', amount: '1.5', ethAddress: '0xabc', stellarAddress: 'GAAA' };

function reviewing(overrides: Partial<TransferDraft> = {}): TransferReviewState {
  const s = syncDraft(initialReviewState(draft), { ...draft, ...overrides });
  return startReview(s, { valid: true, estimatedAmount: '4000' });
}

describe('opening the review', () => {
  it('moves from editing to reviewing with a snapshot of the draft', () => {
    const s = reviewing();
    expect(s.phase).toBe('reviewing');
    expect(s.snapshot).toEqual(draft);
    expect(s.quote).toEqual({ reviewId: 1, estimatedAmount: '4000' });
  });

  it('stays in editing when the existing validation fails', () => {
    const s = startReview(initialReviewState(draft), { valid: false, estimatedAmount: '4000' });
    expect(s.phase).toBe('editing');
    expect(s.snapshot).toBeNull();
  });
});

describe('invalidation', () => {
  it.each([
    ['amount', { amount: '2' }],
    ['route', { route: 'xlm_to_eth' as const }],
    ['account', { ethAddress: '0xdef' }],
    ['account', { stellarAddress: 'GBBB' }],
  ])('drops the review when the %s changes', (reason, change) => {
    const s = syncDraft(reviewing(), { ...draft, ...change });
    expect(s.phase).toBe('editing');
    expect(s.snapshot).toBeNull();
    expect(s.quote).toBeNull();
    expect(s.invalidated).toBe(reason);
    expect(s.draft).toEqual({ ...draft, ...change });
  });

  it('keeps the review when the draft is unchanged', () => {
    const s = reviewing();
    expect(syncDraft(s, { ...draft })).toBe(s);
  });

  it('cannot cancel a submission that is already in flight', () => {
    const { state } = confirmReview(reviewing());
    const s = syncDraft(state, { ...draft, amount: '99' });
    expect(s.phase).toBe('submitting');
    expect(s.snapshot).toEqual(draft);
  });
});

describe('stale and late quotes', () => {
  it('ignores a quote for a review that was replaced', () => {
    let s = reviewing();
    const oldReviewId = s.reviewId;
    s = syncDraft(s, { ...draft, amount: '2' }); // review dropped
    s = startReview(s, { valid: true, estimatedAmount: '5000' }); // new review
    const after = receiveQuote(s, { reviewId: oldReviewId, estimatedAmount: '1' });
    expect(after).toBe(s);
    expect(after.quote?.estimatedAmount).toBe('5000');
  });

  it('ignores a quote that arrives after editing resumed', () => {
    const s = cancelReview(reviewing());
    expect(receiveQuote(s, { reviewId: 1, estimatedAmount: '1' })).toBe(s);
  });

  it('ignores a quote that arrives while the wallet is open', () => {
    const { state } = confirmReview(reviewing());
    expect(receiveQuote(state, { reviewId: 1, estimatedAmount: '1' })).toBe(state);
  });

  it('requires acceptance when the live quote changes, and blocks confirmation until then', () => {
    let s = receiveQuote(reviewing(), { reviewId: 1, estimatedAmount: '3900' });
    expect(s.quoteChanged).toBe(true);
    expect(s.quote?.estimatedAmount).toBe('3900');
    expect(confirmReview(s).started).toBe(false);
    s = acceptQuote(s);
    expect(confirmReview(s).started).toBe(true);
  });

  it('does not ask again for an identical quote', () => {
    const s = reviewing();
    expect(receiveQuote(s, { reviewId: 1, estimatedAmount: '4000' })).toBe(s);
  });
});

describe('duplicate confirmation', () => {
  it('starts a submission exactly once for repeated clicks', () => {
    let s = reviewing();
    let started = 0;
    for (let i = 0; i < 5; i += 1) {
      const r = confirmReview(s);
      s = r.state;
      if (r.started) started += 1;
    }
    expect(started).toBe(1);
    expect(s.phase).toBe('submitting');
  });

  it('cannot confirm from editing', () => {
    expect(confirmReview(initialReviewState(draft)).started).toBe(false);
  });
});

describe('cancellation, rejection and failure', () => {
  it('keeps every entered value when the user goes back', () => {
    const s = cancelReview(reviewing());
    expect(s.phase).toBe('editing');
    expect(s.draft).toEqual(draft);
  });

  it('returns to the same review after a wallet rejection so the user can retry or go back', () => {
    const { state } = confirmReview(reviewing());
    const s = submissionFailed(state, 'You rejected the request in your wallet.');
    expect(s.phase).toBe('reviewing');
    expect(s.snapshot).toEqual(draft);
    expect(s.error).toMatch(/rejected/);
    expect(confirmReview(s).started).toBe(true); // a retry is allowed again
    expect(cancelReview(s).draft).toEqual(draft);
  });

  it('ignores a failure report when nothing was submitting', () => {
    const s = reviewing();
    expect(submissionFailed(s, 'x')).toBe(s);
  });

  it('returns to editing after success', () => {
    const { state } = confirmReview(reviewing());
    expect(submissionSucceeded(state).phase).toBe('editing');
  });

  it('does not reopen a review for values the user changed while the wallet was open', () => {
    let { state } = confirmReview(reviewing());
    state = syncDraft(state, { ...draft, amount: '9' });
    const s = submissionFailed(state, 'boom');
    expect(s.phase).toBe('editing');
    expect(s.invalidated).toBe('amount');
    expect(s.snapshot).toBeNull();
    expect(s.draft.amount).toBe('9');
  });
});

describe('isWalletRejection', () => {
  it('recognises wallet rejections', () => {
    expect(isWalletRejection({ code: 4001 })).toBe(true);
    expect(isWalletRejection({ code: 'ACTION_REJECTED' })).toBe(true);
    expect(isWalletRejection(new Error('User rejected the request.'))).toBe(true);
    expect(isWalletRejection(new Error('network down'))).toBe(false);
    expect(isWalletRejection(null)).toBe(false);
  });
});
