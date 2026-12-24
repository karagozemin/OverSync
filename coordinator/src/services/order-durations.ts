import type {
  OrderStatus,
  OrderTransitionSummary
} from "../persistence/orders-repo.js";

export type DurationGapReason =
  | "missing_transitions"
  | "invalid_timestamp"
  | "timestamp_regressed"
  | "timestamp_after_reference";

export interface CompletedStateInterval {
  state: OrderStatus;
  enteredAt: number;
  exitedAt: number;
  durationSeconds: number;
}

export interface DurationGap {
  index: number;
  state: OrderStatus | null;
  previousState: OrderStatus | null;
  timestamp: number;
  previousTimestamp: number | null;
  referenceTimestamp: number;
  reason: DurationGapReason;
  message: string;
}

export interface ReducedOrderDurations {
  currentState: OrderStatus | null;
  currentStateEnteredAt: number | null;
  currentStateAgeSeconds: number | null;
  completedIntervals: CompletedStateInterval[];
  gaps: DurationGap[];
}

export interface OrderDurationBreakdown {
  orderId: string;
  currentState: OrderStatus;
  referenceTimestamp: number;
  completedIntervals: CompletedStateInterval[];
  currentStateEnteredAt: number | null;
  currentStateAgeSeconds: number | null;
  gaps: DurationGap[];
}

/**
 * Build a duration breakdown from applied transition summaries and one
 * reference timestamp.
 *
 * The reducer never reorders transitions. It trusts the order in which the
 * transitions were applied and records an explicit gap instead of inventing a
 * negative or future duration when a timestamp is inconsistent.
 */
export function reduceOrderStateDurations(
  transitions: readonly OrderTransitionSummary[],
  referenceTimestamp: number
): ReducedOrderDurations {
  const completedIntervals: CompletedStateInterval[] = [];
  const gaps: DurationGap[] = [];

  if (transitions.length === 0) {
    gaps.push({
      index: -1,
      state: null,
      previousState: null,
      timestamp: referenceTimestamp,
      previousTimestamp: null,
      referenceTimestamp,
      reason: "missing_transitions",
      message: "No applied transitions are recorded for this order."
    });
    return {
      currentState: null,
      currentStateEnteredAt: null,
      currentStateAgeSeconds: null,
      completedIntervals,
      gaps
    };
  }

  let activeState: OrderStatus | null = null;
  let activeEnteredAt: number | null = null;
  let lastAcceptedTimestamp: number | null = null;
  let lastAcceptedState: OrderStatus | null = null;
  let lastAcceptedIndex = -1;

  for (let index = 0; index < transitions.length; index += 1) {
    const transition = transitions[index]!;
    const previousState = lastAcceptedState;

    if (!Number.isFinite(transition.timestamp) || transition.timestamp < 0) {
      gaps.push({
        index,
        state: transition.to,
        previousState,
        timestamp: transition.timestamp,
        previousTimestamp: lastAcceptedTimestamp,
        referenceTimestamp,
        reason: "invalid_timestamp",
        message: `Transition ${index} has an invalid timestamp.`
      });
      continue;
    }

    if (transition.timestamp > referenceTimestamp) {
      gaps.push({
        index,
        state: transition.to,
        previousState,
        timestamp: transition.timestamp,
        previousTimestamp: lastAcceptedTimestamp,
        referenceTimestamp,
        reason: "timestamp_after_reference",
        message: `Transition ${index} is newer than the reference timestamp.`
      });
      continue;
    }

    if (
      lastAcceptedTimestamp !== null &&
      transition.timestamp < lastAcceptedTimestamp
    ) {
      gaps.push({
        index,
        state: transition.to,
        previousState,
        timestamp: transition.timestamp,
        previousTimestamp: lastAcceptedTimestamp,
        referenceTimestamp,
        reason: "timestamp_regressed",
        message: `Transition ${index} is older than the previous applied transition.`
      });
      continue;
    }

    if (activeState !== null && activeEnteredAt !== null) {
      completedIntervals.push({
        state: activeState,
        enteredAt: activeEnteredAt,
        exitedAt: transition.timestamp,
        durationSeconds: transition.timestamp - activeEnteredAt
      });
    }

    activeState = transition.to;
    activeEnteredAt = transition.timestamp;
    lastAcceptedTimestamp = transition.timestamp;
    lastAcceptedState = transition.to;
    lastAcceptedIndex = index;
  }

  const lastTransition = transitions[transitions.length - 1]!;
  const currentState = lastTransition.to;
  const lastIsAccepted = lastAcceptedIndex === transitions.length - 1;
  const currentStateEnteredAt = lastIsAccepted ? activeEnteredAt : null;
  const currentStateAgeSeconds =
    currentStateEnteredAt !== null
      ? referenceTimestamp - currentStateEnteredAt
      : null;

  return {
    currentState,
    currentStateEnteredAt,
    currentStateAgeSeconds,
    completedIntervals,
    gaps
  };
}
