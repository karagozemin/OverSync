import type { OrderStatus } from "../types/index.js";

// ---------------------------------------------------------------
// HTLC invariant checklist
// ---------------------------------------------------------------

export interface HtlcInvariant {
  id: string;
  category: "settlement" | "refund" | "security" | "recovery";
  summary: string;
  description: string;
}

/**
 * Returns the canonical checklist of HTLC settlement and refund invariants.
 *
 * Every OverSync HTLC order is expected to satisfy these properties.
 * The list is intended to be reused across documentation, test fixtures,
 * and interactive demos.
 */
export function getHtlcInvariantChecklist(): HtlcInvariant[] {
  return [
    {
      id: "same-hashlock",
      category: "settlement",
      summary: "Both legs share the same hashlock",
      description:
        "The source-chain lock and the destination-chain lock are created with the same hashlock value, " +
        "so that revealing the preimage on one chain immediately authorises a claim on the other.",
    },
    {
      id: "dst-timelock-before-src",
      category: "security",
      summary: "Destination timelock expires before source timelock",
      description:
        "The destination-leg timelock is strictly shorter than the source-leg timelock, guaranteeing " +
        "that the beneficiary has time to claim on destination before the source expiry opens a refund window.",
    },
    {
      id: "beneficiary-claim-before-expiry",
      category: "settlement",
      summary: "Beneficiary can claim with a valid preimage before expiry",
      description:
        "While the timelock has not yet expired, the beneficiary (or anyone acting on their behalf) " +
        "may claim the locked funds by providing the correct preimage that hashes to the order's hashlock.",
    },
    {
      id: "refund-after-expiry",
      category: "refund",
      summary: "Refund address receives funds after expiry",
      description:
        "Once the timelock has passed, the refund address can reclaim the locked funds independently, " +
        "without requiring any off-chain permission or preimage.",
    },
    {
      id: "coordinator-cannot-steal",
      category: "security",
      summary: "Coordinator cannot move funds without preimage or expiry",
      description:
        "No off-chain actor (including the swap coordinator) can unilaterally move or claim the locked " +
        "funds unless either (a) the correct preimage is revealed or (b) the timelock has expired.",
    },
    {
      id: "resolver-recovery",
      category: "recovery",
      summary: "Resolver can recover when user does not claim",
      description:
        "If the beneficiary fails to claim before the source-chain timelock expires, the resolver " +
        "may sweep the source-chain funds (minus fees) to a recovery address on behalf of the beneficiary.",
    },
  ];
}

const TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  announced: ["src_locked", "failed", "expired"],
  src_locked: ["dst_locked", "secret_revealed", "refunded", "failed", "expired"],
  dst_locked: ["secret_revealed", "refunded", "failed", "expired"],
  secret_revealed: ["completed", "refunded", "failed"],
  completed: [],
  refunded: [],
  failed: [],
  expired: ["refunded", "failed"]
};

export class InvalidTransitionError extends Error {
  constructor(public readonly from: OrderStatus, public readonly to: OrderStatus) {
    super(`Invalid order transition: ${from} -> ${to}`);
  }
}

export function canTransition(from: OrderStatus, to: OrderStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export function requireTransition(from: OrderStatus, to: OrderStatus): void {
  if (!canTransition(from, to)) {
    throw new InvalidTransitionError(from, to);
  }
}

export function isTerminal(status: OrderStatus): boolean {
  return TRANSITIONS[status].length === 0;
}

export function nextStatesOf(status: OrderStatus): OrderStatus[] {
  return [...TRANSITIONS[status]];
}

/**
 * Public transition summary recorded by the coordinator
 * (`GET /api/orders/:id/transitions`). Kept structural so consumers can pass
 * the coordinator payload directly without importing coordinator types.
 */
export interface OrderTransitionSummary {
  from: OrderStatus | null;
  to: OrderStatus;
  timestamp: number;
  txHash?: string | null;
  category?: string;
}

export type LifecycleFailureReason =
  | "disconnected_step"
  | "terminal_extension"
  | "timestamp_reversal"
  | "invalid_transition";

export interface LifecycleFailure {
  /** Index of the first step that stops agreeing with the state machine. */
  index: number;
  reason: LifecycleFailureReason;
  step: OrderTransitionSummary;
  message: string;
  /** Status accepted before the failing step (null for an empty/initial state). */
  lastValidStatus: OrderStatus | null;
  /** States the machine permits from `lastValidStatus`. */
  permittedNextStates: OrderStatus[];
}

export interface OrderLifecycleExplanation {
  valid: boolean;
  acceptedPrefix: OrderTransitionSummary[];
  lastValidStatus: OrderStatus | null;
  failure: LifecycleFailure | null;
  stepCount: number;
}

const INITIAL_STATES: OrderStatus[] = ["announced"];

function permittedFrom(status: OrderStatus | null): OrderStatus[] {
  return status === null ? [...INITIAL_STATES] : nextStatesOf(status);
}

/**
 * Explains where an ordered sequence of recorded transition summaries stops
 * agreeing with the SDK state machine.
 *
 * Checks, in order: continuity (`from` matches the last accepted status),
 * terminal-state extension, nondecreasing timestamps (tied timestamps are
 * allowed) and allowed transitions. The initial `null` source only permits
 * the creation step to `announced`. An empty sequence is valid and has no
 * last status or failure.
 */
export function explainOrderLifecycle(
  steps: readonly OrderTransitionSummary[]
): OrderLifecycleExplanation {
  let current: OrderStatus | null = null;
  let lastTimestamp: number | null = null;
  const acceptedPrefix: OrderTransitionSummary[] = [];

  for (let index = 0; index < steps.length; index++) {
    const step = steps[index];
    let reason: LifecycleFailureReason | null = null;
    let message = "";

    if (step.from !== current) {
      reason = "disconnected_step";
      message =
        `Step ${index} starts at ${String(step.from)} but the last valid status is ` +
        `${current === null ? "null" : current}`;
    } else if (current !== null && isTerminal(current)) {
      reason = "terminal_extension";
      message = `Step ${index} (${current} -> ${step.to}) extends terminal status ${current}`;
    } else if (lastTimestamp !== null && step.timestamp < lastTimestamp) {
      reason = "timestamp_reversal";
      message = `Step ${index} timestamp ${step.timestamp} is earlier than ${lastTimestamp}`;
    } else {
      const allowed =
        current === null ? step.to === "announced" : canTransition(current, step.to);
      if (!allowed) {
        reason = "invalid_transition";
        message = `Step ${index} (${String(current)} -> ${step.to}) is not an allowed transition`;
      }
    }

    if (reason !== null) {
      return {
        valid: false,
        acceptedPrefix,
        lastValidStatus: current,
        failure: {
          index,
          reason,
          step,
          message,
          lastValidStatus: current,
          permittedNextStates: permittedFrom(current)
        },
        stepCount: steps.length
      };
    }

    acceptedPrefix.push(step);
    current = step.to;
    lastTimestamp = step.timestamp;
  }

  return {
    valid: true,
    acceptedPrefix,
    lastValidStatus: current,
    failure: null,
    stepCount: steps.length
  };
}

export interface ReachableOutcome {
  /** Terminal status that can still be reached. */
  outcome: OrderStatus;
  /** Example paths from the selected status to this outcome (inclusive). */
  paths: OrderStatus[][];
}

export interface ReachableOutcomesExplanation {
  status: OrderStatus;
  terminal: boolean;
  /** Deterministic list of reachable terminal outcomes with example paths. */
  outcomes: ReachableOutcome[];
  /** All example paths, grouped by outcome order. */
  paths: OrderStatus[][];
}

const TERMINAL_OUTCOME_ORDER: OrderStatus[] = ["completed", "refunded", "failed"];

/**
 * Traces reachable terminal outcomes and example paths from a selected order
 * status using the existing transition helpers.
 *
 * The traversal follows `nextStatesOf` order and protects against cycles, so
 * the output is deterministic. A terminal status returns itself as the only
 * outcome with a single-element path.
 */
export function traceReachableOutcomes(status: OrderStatus): ReachableOutcomesExplanation {
  if (isTerminal(status)) {
    return {
      status,
      terminal: true,
      outcomes: [{ outcome: status, paths: [[status]] }],
      paths: [[status]]
    };
  }

  const collected: OrderStatus[][] = [];
  const walk = (node: OrderStatus, path: OrderStatus[], onPath: Set<OrderStatus>): void => {
    if (isTerminal(node)) {
      collected.push([...path]);
      return;
    }
    for (const next of nextStatesOf(node)) {
      if (onPath.has(next)) continue;
      onPath.add(next);
      path.push(next);
      walk(next, path, onPath);
      path.pop();
      onPath.delete(next);
    }
  };

  walk(status, [status], new Set([status]));

  const grouped = new Map<OrderStatus, OrderStatus[][]>();
  for (const path of collected) {
    const outcome = path[path.length - 1];
    if (!grouped.has(outcome)) grouped.set(outcome, []);
    grouped.get(outcome)!.push(path);
  }

  // Shortest example path first, then lexicographic order, so the primary
  // route to each outcome is stable regardless of traversal details.
  const sortPaths = (paths: OrderStatus[][]): OrderStatus[][] =>
    [...paths].sort((a, b) => {
      if (a.length !== b.length) return a.length - b.length;
      return a.join("\u0000").localeCompare(b.join("\u0000"));
    });

  const orderedOutcomes = TERMINAL_OUTCOME_ORDER.filter((outcome) => grouped.has(outcome));
  const outcomes: ReachableOutcome[] = orderedOutcomes.map((outcome) => ({
    outcome,
    paths: sortPaths(grouped.get(outcome)!)
  }));

  return {
    status,
    terminal: false,
    outcomes,
    paths: outcomes.flatMap((entry) => entry.paths)
  };
}

export {
  simulateRefundTimeline,
  classifyRefundWindow,
  type SimulatorDirection,
  type SimulatedState,
  type RefundTimelineInput,
  type RefundTimelineResult,
  type RefundWindow,
  type RefundWindowInput,
  type RefundWindowResult,
} from "./refund-timeline.js";
