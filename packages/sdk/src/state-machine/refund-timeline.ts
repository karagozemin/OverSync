export type SimulatorDirection = "eth_to_xlm" | "xlm_to_eth";

export type SimulatedState = "waiting" | "claimable" | "refundable";

/** A refund window groups a pending order by how close its refund is. */
export type RefundWindow = "upcoming" | "currently-eligible" | "unknown";

export interface RefundWindowInput {
  direction: SimulatorDirection;
  /** Source-chain timelock in unix seconds. Optional: incomplete data → unknown. */
  sourceTimelockUnixSeconds?: number;
  /** Destination-chain timelock in unix seconds. Optional: incomplete data → unknown. */
  destinationTimelockUnixSeconds?: number;
  sourceLockObserved: boolean;
  destinationLockObserved: boolean;
  nowUnixSeconds?: number;
}

export interface RefundWindowResult {
  window: RefundWindow;
  /** The underlying timeline simulation for this order. */
  timeline: RefundTimelineResult;
}

export interface RefundTimelineInput {
  direction: SimulatorDirection;
  sourceTimelockUnixSeconds: number;
  destinationTimelockUnixSeconds: number;
  sourceLockObserved: boolean;
  destinationLockObserved: boolean;
  nowUnixSeconds?: number;
}

export interface RefundTimelineResult {
  state: SimulatedState;
  stateLabel: string;
  stateDescription: string;
  sourceTimelockExpiry: Date;
  destinationTimelockExpiry: Date;
  claimableBy: string;
  refundableBy: string;
  isReadonly: true;
}

const DIRECTION_LABELS: Record<SimulatorDirection, { source: string; destination: string }> = {
  eth_to_xlm: { source: "Ethereum", destination: "Stellar" },
  xlm_to_eth: { source: "Stellar", destination: "Ethereum" },
};

function describeState(
  state: SimulatedState,
  labels: { source: string; destination: string },
  srcExpired: boolean,
  dstExpired: boolean,
): { label: string; description: string } {
  switch (state) {
    case "waiting":
      return {
        label: "Waiting",
        description: `The ${labels.destination} lock has not been observed yet, or timelocks are still active. No action is available yet.`,
      };
    case "claimable":
      return {
        label: "Claimable",
        description: `Funds are locked on ${labels.destination}. You can claim them before the destination timelock expires by providing the correct hashlock preimage.`,
      };
    case "refundable":
      return {
        label: "Refundable",
        description: `Both chain timelocks have expired. You can refund your original deposit from the ${labels.source} HTLC contract.`,
      };
  }
}

export function simulateRefundTimeline(input: RefundTimelineInput): RefundTimelineResult {
  const now = input.nowUnixSeconds ?? Math.floor(Date.now() / 1000);
  const labels = DIRECTION_LABELS[input.direction];

  const srcExpired = now > input.sourceTimelockUnixSeconds;
  const dstExpired = now > input.destinationTimelockUnixSeconds;

  let state: SimulatedState;
  if (!input.sourceLockObserved || !input.destinationLockObserved) {
    state = "waiting";
  } else if (srcExpired && dstExpired) {
    state = "refundable";
  } else if (!dstExpired) {
    state = "claimable";
  } else {
    state = "waiting";
  }

  const { label, description } = describeState(state, labels, srcExpired, dstExpired);

  const claimDesc =
    input.direction === "eth_to_xlm"
      ? "You can claim XLM on Stellar (destination) before the destination timelock expires."
      : "You can claim ETH on Ethereum (destination) before the destination timelock expires.";

  const refundDesc =
    input.direction === "eth_to_xlm"
      ? "You can refund ETH on Ethereum (source) after both chain timelocks expire."
      : "You can refund XLM on Stellar (source) after both chain timelocks expire.";

  return {
    state,
    stateLabel: label,
    stateDescription: description,
    sourceTimelockExpiry: new Date(input.sourceTimelockUnixSeconds * 1000),
    destinationTimelockExpiry: new Date(input.destinationTimelockUnixSeconds * 1000),
    claimableBy: claimDesc,
    refundableBy: refundDesc,
    isReadonly: true,
  };
}

/**
 * Classify a pending order into a refund window based on the existing refund
 * timeline rules for both directions.
 *
 * - **unknown**: incomplete timestamps (a timelock is missing) or the chain
 *   locks have not both been observed yet — there is not enough information
 *   to place the order in a window.
 * - **currently-eligible**: both chain timelocks have expired and the order
 *   is refundable right now.
 * - **upcoming**: the locks are observed and the timelocks are still in the
 *   future — the refund window has not opened yet.
 *
 * The classification is read-only and driven by an explicit clock so callers
 * can advance time and watch groups update as deadlines pass.
 */
export function classifyRefundWindow(input: RefundWindowInput): RefundWindowResult {
  const now = input.nowUnixSeconds ?? Math.floor(Date.now() / 1000);
  const sourceTimelock = input.sourceTimelockUnixSeconds ?? 0;
  const destinationTimelock = input.destinationTimelockUnixSeconds ?? 0;
  const incomplete =
    input.sourceTimelockUnixSeconds === undefined ||
    input.destinationTimelockUnixSeconds === undefined ||
    !input.sourceLockObserved ||
    !input.destinationLockObserved;

  const timeline = simulateRefundTimeline({
    direction: input.direction,
    sourceTimelockUnixSeconds: sourceTimelock,
    destinationTimelockUnixSeconds: destinationTimelock,
    sourceLockObserved: input.sourceLockObserved,
    destinationLockObserved: input.destinationLockObserved,
    nowUnixSeconds: now
  });

  // Incomplete timestamps or locks not yet observed → cannot place a window.
  if (incomplete) {
    return { window: "unknown", timeline };
  }

  if (timeline.state === "refundable") {
    return { window: "currently-eligible", timeline };
  }
  return { window: "upcoming", timeline };
}
