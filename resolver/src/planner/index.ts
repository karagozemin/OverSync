import type { Chain, Direction } from "@oversync/sdk/types";
import { scValToNative, xdr } from "@stellar/stellar-sdk";
import type { ResolverConfig } from "../config.js";
import type {
  ObservedSourceOrder,
  DestinationOrderParams,
  FillPlan,
  PlanComparison,
  PlanComparisonIssue,
  PlanResult
} from "./types.js";
import { validateResolverConfig, validateDestinationParams } from "./validate.js";

/**
 * Plan parameters that modify planner behaviour.
 */
export interface PlanOptions {
  /** Relative timelock buffer in seconds — the destination timelock
   *  will be sourceTimelock - this buffer (subject to min/max bounds). */
  timelockBufferSeconds?: bigint;
  /** Fee deducted from the destination amount, in basis points. */
  feeBasisPoints?: bigint;
  /** Dry-run mode: never requires private keys. */
  dryRun: boolean;
  /**
   * Reference time in unix seconds. Defaults to the wall clock. Offline
   * evaluation passes a fixed value so the outcome is deterministic.
   */
  nowSeconds?: bigint;
}

const DEFAULT_TIMELOCK_BUFFER = 600n; // 10 minutes
const DEFAULT_FEE_BASIS_POINTS = 10n; // 0.1 %

/**
 * Determine the direction of a cross-chain swap from the source chain.
 */
function resolveDirection(sourceChain: Chain): Direction {
  return sourceChain === "ethereum" ? "eth_to_xlm" : "xlm_to_eth";
}

/**
 * Determine the destination chain from the source chain.
 */
function resolveDestinationChain(sourceChain: Chain): Chain {
  return sourceChain === "ethereum" ? "stellar" : "ethereum";
}

/**
 * Compute the destination-side timelock (relative seconds).
 *
 * The resolver must have a *shorter* timelock on its fill so that the
 * resolver can safely refund its side if the user never reveals the
 * preimage before the source order expires.
 */
function computeTimelockSeconds(
  sourceTimelockAbs: bigint,
  nowSeconds: bigint,
  bufferSeconds: bigint
): bigint {
  const remaining = sourceTimelockAbs - nowSeconds;
  const clamped = remaining - bufferSeconds;
  if (clamped < 300n) return 300n;
  if (clamped > 86400n) return 86400n;
  return clamped;
}

/**
 * Compute the destination amount after deducting the resolver fee.
 */
function computeDestinationAmount(
  sourceAmount: bigint,
  feeBasisPoints: bigint
): bigint {
  if (feeBasisPoints === 0n) return sourceAmount;
  const fee = (sourceAmount * feeBasisPoints) / 10000n;
  return sourceAmount - fee;
}

/**
 * Build a fill plan for a given observed source order.
 *
 * The planner is a pure function — it returns the plan or validation
 * errors. It never submits transactions or touches keys.
 */
export function buildPlan(
  order: ObservedSourceOrder,
  cfg: ResolverConfig,
  opts: PlanOptions
): PlanResult {
  // 1. Validate resolver config.
  const configErrors = validateResolverConfig(cfg, opts.dryRun);
  if (configErrors.length > 0) {
    return { ok: false, errors: configErrors };
  }

  const direction = resolveDirection(order.sourceChain);
  const destinationChain = resolveDestinationChain(order.sourceChain);

  // 2. Compute destination-side parameters.
  const timelockBuffer = opts.timelockBufferSeconds ?? DEFAULT_TIMELOCK_BUFFER;
  const feeBp = opts.feeBasisPoints ?? DEFAULT_FEE_BASIS_POINTS;

  const nowSeconds = opts.nowSeconds ?? BigInt(Math.floor(Date.now() / 1000));
  const timelockSeconds = computeTimelockSeconds(
    order.timelock,
    nowSeconds,
    timelockBuffer
  );
  const destinationAmount = computeDestinationAmount(order.amount, feeBp);

  // 3. Map addresses for the counterpart leg.
  //
  //    When the user locks funds on the source chain (sender + beneficiary),
  //    the resolver fills the destination chain where:
  //      - beneficiary = the user's address on the destination chain
  //        (in dry-run we use the source beneficiary as a placeholder;
  //         in production the resolver would resolve it via a mapping)
  //      - refundAddress = the resolver's own address on the destination chain
  //        (so expired fills return to the resolver)
  //
  //    For ETH→XLM: beneficiary stays as the source beneficiary (placeholder),
  //    refundAddress uses the resolver's Stellar address (placeholder in dry-run).
  //    For XLM→ETH: same logic, reversed.
  const beneficiary: string = order.beneficiary;
  const refundAddress: string =
    destinationChain === "ethereum"
      ? (cfg.ethereum.resolverRegistry ?? order.sender)
      : (cfg.soroban.resolverRegistry ?? order.sender);

  const destination: DestinationOrderParams = {
    destinationChain,
    beneficiary,
    refundAddress,
    token: order.token,
    amount: destinationAmount,
    safetyDeposit: order.safetyDeposit,
    hashlock: order.hashlock,
    timelockSeconds
  };

  // 4. Validate computed destination params.
  const paramErrors = validateDestinationParams(
    destination.amount,
    destination.safetyDeposit,
    destination.timelockSeconds
  );
  if (paramErrors.length > 0) {
    return { ok: false, errors: paramErrors };
  }

  const plan: FillPlan = {
    source: order,
    destination,
    direction
  };

  return { ok: true, plan };
}

function isFillPlan(value: unknown): value is FillPlan {
  return (
    typeof value === "object" &&
    value !== null &&
    "source" in value &&
    "destination" in value &&
    "direction" in value
  );
}

/**
 * Compare two validated fill plans that refer to the same source order and
 * direction.
 *
 * This is a pure, local comparison: no RPC, no keys, no network. It reports
 * exact differences in destination amount, safety deposit, asset, and
 * relative deadline (destination timelock), while excluding private
 * payloads (preimages, private keys, resolver secrets). Amounts are
 * compared as bigints so a one-unit change beyond safe-integer precision
 * is still detected exactly.
 *
 * Invalid input (a malformed plan, or plans that target a different source
 * order or direction) is distinguished from a valid comparison that simply
 * finds changes.
 */
export function comparePlans(a: unknown, b: unknown): PlanComparison {
  if (!isFillPlan(a) || !isFillPlan(b)) {
    return {
      ok: false,
      code: "MALFORMED_INPUT",
      error: "Both inputs must be validated fill plans"
    };
  }

  if (a.source.orderId !== b.source.orderId || a.direction !== b.direction) {
    return {
      ok: false,
      code: "PLANS_REFER_TO_DIFFERENT_ORDERS",
      error: `Plans refer to different source orders or directions: ${a.source.orderId}/${a.direction} vs ${b.source.orderId}/${b.direction}`
    };
  }

  const differences: PlanComparisonIssue[] = [];

  const diff = (field: string, planA: bigint | string, planB: bigint | string): void => {
    if (planA !== planB) {
      differences.push({ field, planA: String(planA), planB: String(planB) });
    }
  };

  diff("destination.amount", a.destination.amount, b.destination.amount);
  diff("destination.safetyDeposit", a.destination.safetyDeposit, b.destination.safetyDeposit);
  diff("destination.asset", a.destination.token, b.destination.token);
  diff("destination.relativeDeadline", a.destination.timelockSeconds, b.destination.timelockSeconds);

  if (differences.length === 0) {
    return { ok: true, identical: true, differences: [] };
  }

  return { ok: true, identical: false, differences };
}

/**
 * Render a plan comparison as stable, human-readable text.
 */
export function renderPlanComparison(result: PlanComparison): string {
  if (result.ok === false) {
    return `plan comparison failed (${result.code}): ${result.error}`;
  }
  if (result.identical) {
    return "fill plans are identical";
  }
  const lines = result.differences.map(
    (d: PlanComparisonIssue) => `${d.field}: planA=${d.planA} planB=${d.planB}`
  );
  return `fill plans differ:\n${lines.join("\n")}`;
}

/**
 * Convenience factory: build an ObservedSourceOrder from an
 * Ethereum OrderCreated event (from the listener).
 */
export function observedFromEthereumEvent(e: {
  orderId: bigint;
  sender: `0x${string}`;
  beneficiary: `0x${string}`;
  token: `0x${string}`;
  amount: bigint;
  safetyDeposit: bigint;
  hashlock: `0x${string}`;
  timelock: bigint;
  blockNumber: bigint;
}): ObservedSourceOrder {
  return {
    sourceChain: "ethereum",
    orderId: e.orderId.toString(),
    sender: e.sender,
    beneficiary: e.beneficiary,
    token: e.token,
    amount: e.amount,
    safetyDeposit: e.safetyDeposit,
    hashlock: e.hashlock,
    timelock: e.timelock
  };
}

/**
 * Convenience factory: build an ObservedSourceOrder from a
 * Soroban contract event (parsed from the raw topics/value).
 *
 * Decode the raw XDR topics/value used by the Soroban listener. This
 * adapter supports the current `created` schema and the earlier
 * `OrderCreated` schema without connecting to RPC.
 */
export function observedFromSorobanEvent(e: {
  topics: string[];
  value: string;
  ledger: number;
  contractId: string;
}): ObservedSourceOrder | null {
  if (e.topics.length < 4) return null;

  try {
    const decodedTopics = e.topics.map((topic) =>
      scValToNative(xdr.ScVal.fromXDR(topic, "base64"))
    );
    const decodedValue = scValToNative(
      xdr.ScVal.fromXDR(e.value, "base64")
    );
    const eventName = decodedTopics[0];
    if (eventName !== "created" && eventName !== "OrderCreated") {
      return null;
    }

    const value = Array.isArray(decodedValue) ? decodedValue : null;
    if (!value) return null;

    let orderId: unknown;
    let sender: unknown;
    let beneficiary: unknown;
    let token: unknown;
    let amount: unknown;
    let safetyDeposit: unknown;
    let hashlock: unknown;
    let timelock: unknown;

    if (value.length >= 5 && typeof decodedTopics[1] === "string") {
      // Current contract schema:
      // topics = [created, sender, beneficiary, hashlock]
      // value = [orderId, asset, amount, safetyDeposit, timelock]
      orderId = value[0];
      sender = decodedTopics[1];
      beneficiary = decodedTopics[2];
      hashlock = decodedTopics[3];
      token = value[1];
      amount = value[2];
      safetyDeposit = value[3];
      timelock = value[4];
    } else if (value.length >= 5) {
      // Compatibility with the earlier schema:
      // topics = [OrderCreated, orderId, sender, beneficiary]
      // value = [asset, amount, safetyDeposit, hashlock, timelock]
      orderId = decodedTopics[1];
      sender = decodedTopics[2];
      beneficiary = decodedTopics[3];
      token = value[0];
      amount = value[1];
      safetyDeposit = value[2];
      hashlock = value[3];
      timelock = value[4];
    } else {
      return null;
    }

    const normalizedHashlock = normalizeSorobanHashlock(hashlock);
    if (
      !normalizedHashlock ||
      typeof sender !== "string" ||
      typeof beneficiary !== "string" ||
      typeof token !== "string"
    ) {
      return null;
    }

    const orderIdBigint = toBigInt(orderId);
    const amountBigint = toBigInt(amount);
    const safetyDepositBigint = toBigInt(safetyDeposit);
    const timelockBigint = toBigInt(timelock);
    if (
      orderIdBigint === null ||
      amountBigint === null ||
      safetyDepositBigint === null ||
      timelockBigint === null
    ) {
      return null;
    }

    return {
      sourceChain: "stellar",
      orderId: orderIdBigint.toString(),
      sender,
      beneficiary,
      token,
      amount: amountBigint,
      safetyDeposit: safetyDepositBigint,
      hashlock: normalizedHashlock,
      timelock: timelockBigint
    };
  } catch {
    return null;
  }
}

function toBigInt(value: unknown): bigint | null {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    return BigInt(value);
  }
  if (typeof value === "string" && /^\d+$/.test(value)) {
    return BigInt(value);
  }
  return null;
}

function normalizeSorobanHashlock(value: unknown): `0x${string}` | null {
  let bytes: Uint8Array | null = null;
  if (value instanceof Uint8Array) {
    bytes = value;
  } else if (typeof value === "string" && /^0x[0-9a-fA-F]{64}$/.test(value)) {
    return value as `0x${string}`;
  } else if (typeof value === "string" && /^[0-9a-fA-F]{64}$/.test(value)) {
    return `0x${value}` as `0x${string}`;
  }
  if (!bytes || bytes.length !== 32) return null;
  return `0x${Buffer.from(bytes).toString("hex")}` as `0x${string}`;
}

export { validateResolverConfig, validateDestinationParams } from "./validate.js";

// ---------------------------------------------------------------------------
// Order-drift validation (issue #265)
//
// The dry-run planner above builds a fill plan. This half of the planner
// checks a plan against the canonical coordinator order — hashlock, both
// timelocks, amount, and asset — and must be re-run at the submit
// boundary so a plan that drifted or expired is never handed to a
// listener.
// ---------------------------------------------------------------------------

import type {
  PlanAction,
  PlanLeg,
  ResolverOrder,
  ResolverPlan
} from "./validate.js";

export {
  PlanErrorCode,
  PlanValidationError,
  submitValidatedPlan,
  validatePlan,
  validatePlanForSubmit
} from "./validate.js";
export type {
  Chain,
  PlanAction,
  PlanErrorCodeValue,
  PlanIssue,
  PlanLeg,
  PlanValidationResult,
  ResolverOrder,
  ResolverPlan
} from "./validate.js";
export type { PlanComparison, PlanComparisonIssue } from "./types.js";

export interface BuildOrderPlanOptions {
  /** Defaults to `"fill"` (lock the destination leg). */
  action?: PlanAction;
  /** Inject the build time; defaults to wall clock. */
  now?: number;
  /**
   * Override the plan deadline. Defaults to the earlier of the two leg
   * timelocks — the resolver must settle before either window closes.
   */
  expiresAt?: number;
}

function copyLeg(leg: PlanLeg): PlanLeg {
  return { ...leg };
}

/**
 * Build an order-drift plan for `order` from the resolver's local view.
 *
 * The returned plan is a snapshot: it never aliases the order's legs,
 * so later mutation of the order object cannot silently change a plan
 * that has already been validated. The plan is then checked with
 * `validatePlan` / `validatePlanForSubmit`.
 */
export function buildOrderPlan(
  order: ResolverOrder,
  options: BuildOrderPlanOptions = {}
): ResolverPlan {
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const expiresAt =
    options.expiresAt ?? Math.min(order.src.timelock, order.dst.timelock);
  return {
    publicId: order.publicId,
    action: options.action ?? "fill",
    hashlock: order.hashlock,
    src: copyLeg(order.src),
    dst: copyLeg(order.dst),
    expiresAt,
    builtAt: now
  };
}
