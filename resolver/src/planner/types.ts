import type { Chain, Direction } from "@oversync/sdk/types";

/**
 * A source-chain order observed by a listener, normalised so the
 * planner can treat both Ethereum and Soroban events uniformly.
 */
export interface ObservedSourceOrder {
  sourceChain: Chain;
  orderId: string;
  sender: string;
  beneficiary: string;
  token: string;
  amount: bigint;
  safetyDeposit: bigint;
  hashlock: `0x${string}`;
  /** Absolute timelock in unix seconds. */
  timelock: bigint;
}

/**
 * Parameters needed to call `createOrder` (or `create_order`) on the
 * destination chain. These are the counterpart leg of a resolver fill.
 */
export interface DestinationOrderParams {
  destinationChain: Chain;
  beneficiary: string;
  refundAddress: string;
  token: string;
  amount: bigint;
  safetyDeposit: bigint;
  hashlock: `0x${string}`;
  /** Relative timelock in seconds (added to block.timestamp by the contract). */
  timelockSeconds: bigint;
}

/**
 * A complete dry-run fill plan: what the resolver WOULD submit.
 */
export interface FillPlan {
  source: ObservedSourceOrder;
  destination: DestinationOrderParams;
  direction: Direction;
}

export type PlanResult =
  | { ok: true; plan: FillPlan }
  | { ok: false; errors: string[] };

/**
 * A single difference between two fill plans. Values are stringified so
 * bigint amounts compare exactly (no loss of safe-integer precision) and
 * so the output stays stable and easy to render in text or JSON.
 */
export interface PlanComparisonIssue {
  /** Dotted field path relative to the destination leg. */
  field: string;
  planA: string;
  planB: string;
}

/**
 * Result of comparing two validated fill plans that refer to the same
 * source order and direction.
 */
export type PlanComparison =
  | { ok: true; identical: true; differences: [] }
  | { ok: true; identical: false; differences: PlanComparisonIssue[] }
  | {
      ok: false;
      /** MALFORMED_INPUT when either plan is not a well-formed plan;
       *  PLANS_REFER_TO_DIFFERENT_ORDERS when they target different orders
       *  or directions. */
      code: "MALFORMED_INPUT" | "PLANS_REFER_TO_DIFFERENT_ORDERS";
      error: string;
    };
