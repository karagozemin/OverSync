/**
 * Multi-step transfer draft with an explicit review (issue #563).
 *
 * A pure state machine, so every rule below is testable without a wallet:
 *
 *   editing --review--> reviewing --confirm--> submitting
 *      ^                   |  ^                    |
 *      |<--cancel / edit---+  +--failed/rejected---+
 *      +-----------------------succeeded-----------+
 *                                                  |
 *                  unconfirmed <---broadcast, result unknown
 *
 * - The review is a snapshot of the draft. Any change of account, route or
 *   amount drops it back to `editing` (see {@link syncDraft}).
 * - A quote carries the snapshot it was requested for. A late response for a
 *   superseded snapshot is ignored (see {@link receiveQuote}).
 * - `confirm` starts a submission at most once: a repeated click while
 *   `submitting` is a no-op and reports `started: false`.
 * - Once a transaction may have reached the network but its result is
 *   unknown, the review is `unconfirmed`: it cannot be confirmed again.
 * - Cancelling, a wallet rejection or a failed submission never clears what
 *   the user typed. If the form was edited while the wallet was open, a failed
 *   submission returns to `editing` instead of reopening a stale review.
 */

export type TransferRoute = 'eth_to_xlm' | 'xlm_to_eth';

/** What the user has entered. All of it feeds the review snapshot. */
export interface TransferDraft {
  route: TransferRoute;
  amount: string;
  ethAddress: string | null;
  stellarAddress: string | null;
}

export type ReviewPhase = 'editing' | 'reviewing' | 'submitting' | 'unconfirmed';

/** A transaction that was sent, or may have been, with no known result. */
export interface PendingTransaction {
  chain: 'ethereum' | 'stellar';
  hash: string;
}

export type InvalidationReason = 'account' | 'route' | 'amount';

export interface ReviewQuote {
  /** Identifies the review snapshot this quote was requested for. */
  reviewId: number;
  /** Estimated receive amount, as shown to the user. */
  estimatedAmount: string;
}

export interface TransferReviewState {
  phase: ReviewPhase;
  /** The draft being edited. Preserved across every transition. */
  draft: TransferDraft;
  /** Snapshot under review; null while editing. */
  snapshot: TransferDraft | null;
  /** Monotonic id of the current review; a new review gets a new id. */
  reviewId: number;
  quote: ReviewQuote | null;
  /** True after a quote changed during review; the user must accept it. */
  quoteChanged: boolean;
  /** Why the last review was dropped, for a one-line notice. */
  invalidated: InvalidationReason | null;
  /** Last submission failure, so it can be shown without losing the review. */
  error: string | null;
  /** Set only while `unconfirmed`. */
  pendingTx: PendingTransaction | null;
}

export function initialReviewState(draft: TransferDraft): TransferReviewState {
  return {
    phase: 'editing',
    draft,
    snapshot: null,
    reviewId: 0,
    quote: null,
    quoteChanged: false,
    invalidated: null,
    error: null,
    pendingTx: null,
  };
}

function differenceOf(a: TransferDraft, b: TransferDraft): InvalidationReason | null {
  if (a.route !== b.route) return 'route';
  if (a.ethAddress !== b.ethAddress || a.stellarAddress !== b.stellarAddress) return 'account';
  if (a.amount !== b.amount) return 'amount';
  return null;
}

/**
 * Record the latest draft. While reviewing, a change to account, route or
 * amount invalidates the review. While submitting the snapshot is already in
 * flight, so the change is stored but cannot cancel it.
 */
export function syncDraft(state: TransferReviewState, draft: TransferDraft): TransferReviewState {
  if (differenceOf(state.draft, draft) === null) return state;
  const next: TransferReviewState = { ...state, draft };
  if (state.phase !== 'reviewing' || !state.snapshot) return next;
  const reason = differenceOf(state.snapshot, draft);
  if (reason === null) return next;
  return { ...next, phase: 'editing', snapshot: null, quote: null, quoteChanged: false, invalidated: reason, error: null };
}

/**
 * Open the review. `valid` is the result of the form's existing validation;
 * an invalid draft stays in `editing`.
 */
export function startReview(
  state: TransferReviewState,
  input: { valid: boolean; estimatedAmount: string }
): TransferReviewState {
  if (state.phase !== 'editing' || !input.valid) return state;
  const reviewId = state.reviewId + 1;
  return {
    ...state,
    phase: 'reviewing',
    snapshot: { ...state.draft },
    reviewId,
    quote: { reviewId, estimatedAmount: input.estimatedAmount },
    quoteChanged: false,
    invalidated: null,
    error: null,
  };
}

/**
 * Apply a quote response. It is dropped unless it was requested for the
 * review that is on screen. A different amount than the one shown requires
 * the user to accept it before confirming.
 */
export function receiveQuote(state: TransferReviewState, quote: ReviewQuote): TransferReviewState {
  if (state.phase !== 'reviewing' || quote.reviewId !== state.reviewId) return state;
  if (state.quote && state.quote.estimatedAmount === quote.estimatedAmount) return state;
  return { ...state, quote, quoteChanged: true };
}

/** The user has seen the new quote and agrees to it. */
export function acceptQuote(state: TransferReviewState): TransferReviewState {
  if (state.phase !== 'reviewing' || !state.quoteChanged) return state;
  return { ...state, quoteChanged: false };
}

/**
 * Confirm the review. `started` is true for exactly one call per review: the
 * caller must submit only when it is true, so repeated clicks cannot send the
 * transfer twice.
 */
export function confirmReview(state: TransferReviewState): { state: TransferReviewState; started: boolean } {
  if (state.phase !== 'reviewing' || state.quoteChanged || !state.snapshot) {
    return { state, started: false };
  }
  return { state: { ...state, phase: 'submitting', error: null }, started: true };
}

/** Go back to editing. Everything typed is kept. */
export function cancelReview(state: TransferReviewState): TransferReviewState {
  if (state.phase !== 'reviewing') return state;
  return { ...state, phase: 'editing', snapshot: null, quote: null, quoteChanged: false, invalidated: null, error: null };
}

/**
 * The submission ended without creating an order (wallet rejection or an
 * error). The review stays open with the same values so the user can retry
 * or go back.
 */
export function submissionFailed(state: TransferReviewState, message: string): TransferReviewState {
  if (state.phase !== 'submitting') return state;
  // The form may have been edited while the wallet was open. Reopening a review
  // for values that no longer match it would sign something the user changed.
  const drift = state.snapshot ? differenceOf(state.snapshot, state.draft) : null;
  if (drift) {
    return { ...state, phase: 'editing', snapshot: null, quote: null, quoteChanged: false, invalidated: drift, error: null };
  }
  return { ...state, phase: 'reviewing', error: message };
}

/** The order was created. The draft is cleared by the form itself. */
export function submissionSucceeded(state: TransferReviewState): TransferReviewState {
  if (state.phase !== 'submitting') return state;
  return { ...state, phase: 'editing', snapshot: null, quote: null, quoteChanged: false, invalidated: null, error: null };
}

/**
 * The transaction was broadcast but its result is unknown (for example the
 * receipt timed out). It may still be mined, so this review must not offer
 * another confirm.
 */
export function submissionUnconfirmed(state: TransferReviewState, pendingTx: PendingTransaction): TransferReviewState {
  if (state.phase !== 'submitting') return state;
  return { ...state, phase: 'unconfirmed', pendingTx, quoteChanged: false, error: null };
}

/** The user has checked the pending transaction and closes the review. */
export function dismissUnconfirmed(state: TransferReviewState): TransferReviewState {
  if (state.phase !== 'unconfirmed') return state;
  return { ...state, phase: 'editing', snapshot: null, quote: null, pendingTx: null, invalidated: null };
}

/** True when a wallet rejected a request (EIP-1193 4001, or Freighter's wording). */
export function isWalletRejection(error: unknown): boolean {
  const e = error as { code?: unknown; message?: unknown } | null;
  if (e && (e.code === 4001 || e.code === 'ACTION_REJECTED')) return true;
  const message = typeof e?.message === 'string' ? e.message.toLowerCase() : '';
  return /user (rejected|denied|declined)|rejected the request|request rejected/.test(message);
}
