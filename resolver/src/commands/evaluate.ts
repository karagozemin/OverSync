import { readFileSync, statSync } from "node:fs";
import type { ResolverConfig } from "../config.js";
import { buildPlan } from "../planner/index.js";
import type { ObservedSourceOrder } from "../planner/types.js";

/**
 * Offline fixture evaluation.
 *
 * Runs a bounded JSON file of recorded source orders through the same
 * `buildPlan` planner and validation the live resolver uses, against a
 * fixed reference time. It never loads `.env`, wallet keys or RPC URLs,
 * never opens a socket and never submits a transaction, so a resolver
 * developer can check planner behaviour before connecting to a chain.
 *
 * Atomic values and deadlines are decimal STRINGS in the fixture and are
 * parsed as exact `bigint`s. A bare JSON number above 2^53 - 1 has
 * already lost precision by the time `JSON.parse` returns it, so numbers
 * are accepted only when they are safe integers.
 */

export const MAX_FIXTURE_BYTES = 1_048_576;
export const MAX_FIXTURE_ORDERS = 1_000;

/** Stable, machine-readable row rejection codes. Do not rename casually. */
export const EvaluateRejection = {
  InvalidRow: "INVALID_ROW",
  InvalidField: "INVALID_FIELD",
  OrderExpired: "ORDER_EXPIRED",
  DestinationAmountNotPositive: "DESTINATION_AMOUNT_NOT_POSITIVE",
  SafetyDepositNegative: "SAFETY_DEPOSIT_NEGATIVE",
  TimelockOutOfBounds: "TIMELOCK_OUT_OF_BOUNDS",
  PlannerRejected: "PLANNER_REJECTED"
} as const;
export type EvaluateRejectionCode = (typeof EvaluateRejection)[keyof typeof EvaluateRejection];

export class FixtureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FixtureError";
  }
}

export interface EvaluateOptions {
  /** Fee deducted from the destination amount, in basis points. */
  feeBasisPoints?: bigint;
  /** Seconds the destination timelock stays inside the source timelock. */
  timelockBufferSeconds?: bigint;
}

export type RowOutcome =
  | {
      index: number;
      orderId: string;
      sourceChain: string;
      direction: string;
      status: "accepted";
      destinationChain: string;
      /** Permitted destination amount, atomic units, decimal string. */
      destinationAmount: string;
      safetyDeposit: string;
      timelockSeconds: string;
    }
  | {
      index: number;
      orderId: string;
      sourceChain: string;
      direction: string;
      status: "rejected";
      code: EvaluateRejectionCode;
      reason: string;
    };

export interface EvaluationReport {
  referenceTime: string;
  total: number;
  accepted: number;
  rejected: number;
  rows: RowOutcome[];
}

/**
 * A fixed, offline resolver configuration. The planner only reads
 * contract/RPC fields for presence checks, so these placeholders are
 * never contacted and keep the command independent of `.env`.
 */
const OFFLINE_CONFIG: ResolverConfig = {
  network: "testnet",
  pollIntervalMs: 15_000,
  maxRpcResponseBytes: 8 * 1024 * 1024,
  coordinatorUrl: "http://offline.invalid",
  logLevel: "error",
  ethereum: {
    rpcUrl: "http://offline.invalid",
    chainId: 11_155_111,
    htlcEscrow: "0x0000000000000000000000000000000000000001",
    resolverRegistry: "0x0000000000000000000000000000000000000002",
    resolverPrivateKey: null
  },
  soroban: {
    rpcUrl: "http://offline.invalid",
    networkPassphrase: "Test SDF Network ; September 2015",
    horizonUrl: "http://offline.invalid",
    htlc: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    resolverRegistry: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB",
    resolverSecret: null
  }
};

const UINT_RE = /^(0|[1-9][0-9]*)$/;
const HASHLOCK_RE = /^0x[0-9a-fA-F]{64}$/;
const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const STELLAR_ACCOUNT_RE = /^G[A-Z2-7]{55}$/;
const STELLAR_CONTRACT_RE = /^C[A-Z2-7]{55}$/;
/** Upper bound for any atomic value: a uint256. */
const UINT256_MAX = (1n << 256n) - 1n;

function describe(value: unknown): string {
  return typeof value === "string" ? JSON.stringify(value) : String(value);
}

/** Parse a non-negative integer from a decimal string or safe JSON integer. */
function parseUint(field: string, value: unknown): bigint {
  let text: string;
  if (typeof value === "string") {
    text = value;
  } else if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    text = String(value);
  } else if (typeof value === "number") {
    throw new Error(
      `${field} must be a decimal string: ${describe(value)} is not an exact integer as a JSON number`
    );
  } else {
    throw new Error(`${field} must be a non-negative decimal integer string`);
  }
  if (!UINT_RE.test(text)) {
    throw new Error(`${field} must be a non-negative decimal integer, got ${describe(value)}`);
  }
  const parsed = BigInt(text);
  if (parsed > UINT256_MAX) throw new Error(`${field} exceeds the uint256 range`);
  return parsed;
}

function requireString(field: string, value: unknown): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${field} must be a non-empty string`);
  }
  return value;
}

function parseAddress(field: string, chain: "ethereum" | "stellar", value: unknown): string {
  const text = requireString(field, value);
  const ok =
    chain === "ethereum"
      ? EVM_ADDRESS_RE.test(text)
      : STELLAR_ACCOUNT_RE.test(text) || STELLAR_CONTRACT_RE.test(text);
  if (!ok) throw new Error(`${field} is not a valid ${chain} address: ${describe(value)}`);
  return text;
}

function parseToken(chain: "ethereum" | "stellar", value: unknown): string {
  const text = requireString("token", value);
  const ok = chain === "ethereum" ? EVM_ADDRESS_RE.test(text) : STELLAR_CONTRACT_RE.test(text);
  if (!ok) throw new Error(`token is not a valid ${chain} asset: ${describe(value)}`);
  return text;
}

/** Parse one fixture entry into an observed order, or throw a field error. */
function parseOrder(raw: unknown): ObservedSourceOrder {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("order must be a JSON object");
  }
  const o = raw as Record<string, unknown>;
  const sourceChain = o.sourceChain;
  if (sourceChain !== "ethereum" && sourceChain !== "stellar") {
    throw new Error(`sourceChain must be "ethereum" or "stellar", got ${describe(sourceChain)}`);
  }
  const hashlock = requireString("hashlock", o.hashlock);
  if (!HASHLOCK_RE.test(hashlock)) throw new Error("hashlock must be 0x followed by 64 hex digits");
  return {
    sourceChain,
    orderId: requireString("orderId", o.orderId),
    sender: parseAddress("sender", sourceChain, o.sender),
    beneficiary: parseAddress("beneficiary", sourceChain, o.beneficiary),
    token: parseToken(sourceChain, o.token),
    amount: parseUint("amount", o.amount),
    safetyDeposit: parseUint("safetyDeposit", o.safetyDeposit),
    hashlock: hashlock as `0x${string}`,
    timelock: parseUint("timelock", o.timelock)
  };
}

function directionOf(chain: unknown): string {
  if (chain === "ethereum") return "eth_to_xlm";
  if (chain === "stellar") return "xlm_to_eth";
  return "unknown";
}

function plannerCode(message: string): EvaluateRejectionCode {
  if (message.startsWith("Destination amount")) return EvaluateRejection.DestinationAmountNotPositive;
  if (message.startsWith("Safety deposit")) return EvaluateRejection.SafetyDepositNegative;
  if (message.startsWith("Timelock")) return EvaluateRejection.TimelockOutOfBounds;
  return EvaluateRejection.PlannerRejected;
}

/**
 * Parse fixture text. Throws {@link FixtureError} when the file as a whole
 * is unusable; individual bad rows are reported per row instead.
 */
export function parseFixture(text: string): { referenceTime: bigint; orders: unknown[] } {
  if (Buffer.byteLength(text, "utf8") > MAX_FIXTURE_BYTES) {
    throw new FixtureError(`fixture exceeds ${MAX_FIXTURE_BYTES} bytes`);
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    throw new FixtureError(`fixture is not valid JSON: ${(err as Error).message}`);
  }
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) {
    throw new FixtureError("fixture must be a JSON object with referenceTime and orders");
  }
  const { referenceTime, orders } = doc as Record<string, unknown>;
  let reference: bigint;
  try {
    reference = parseUint("referenceTime", referenceTime);
  } catch (err) {
    throw new FixtureError((err as Error).message);
  }
  if (!Array.isArray(orders)) throw new FixtureError("orders must be an array");
  if (orders.length > MAX_FIXTURE_ORDERS) {
    throw new FixtureError(`fixture has ${orders.length} orders; the limit is ${MAX_FIXTURE_ORDERS}`);
  }
  return { referenceTime: reference, orders };
}

/** Evaluate fixture text and return ordered per-row outcomes. Pure and offline. */
export function evaluateFixture(text: string, opts: EvaluateOptions = {}): EvaluationReport {
  const { referenceTime, orders } = parseFixture(text);
  const rows: RowOutcome[] = orders.map((raw, index): RowOutcome => {
    const rawObj = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    const orderId = typeof rawObj.orderId === "string" ? rawObj.orderId : "";
    const sourceChain = typeof rawObj.sourceChain === "string" ? rawObj.sourceChain : "";
    const direction = directionOf(rawObj.sourceChain);

    let order: ObservedSourceOrder;
    try {
      order = parseOrder(raw);
    } catch (err) {
      const message = (err as Error).message;
      const code =
        message === "order must be a JSON object" ? EvaluateRejection.InvalidRow : EvaluateRejection.InvalidField;
      return { index, orderId, sourceChain, direction, status: "rejected", code, reason: message };
    }

    // The planner clamps the destination window, so an order whose source
    // deadline has already passed would otherwise be planned with the
    // 300 s floor. Refuse it here, at the exact boundary: a deadline equal
    // to the reference time is already expired.
    if (order.timelock <= referenceTime) {
      return {
        index,
        orderId,
        sourceChain,
        direction,
        status: "rejected",
        code: EvaluateRejection.OrderExpired,
        reason: `timelock ${order.timelock} is not after reference time ${referenceTime}`
      };
    }

    const result = buildPlan(order, OFFLINE_CONFIG, {
      dryRun: true,
      nowSeconds: referenceTime,
      feeBasisPoints: opts.feeBasisPoints,
      timelockBufferSeconds: opts.timelockBufferSeconds
    });
    if (!result.ok) {
      const reason = result.errors.join("; ");
      return {
        index,
        orderId,
        sourceChain,
        direction,
        status: "rejected",
        code: plannerCode(result.errors[0] ?? ""),
        reason
      };
    }
    const { destination } = result.plan;
    return {
      index,
      orderId,
      sourceChain,
      direction: result.plan.direction,
      status: "accepted",
      destinationChain: destination.destinationChain,
      destinationAmount: destination.amount.toString(),
      safetyDeposit: destination.safetyDeposit.toString(),
      timelockSeconds: destination.timelockSeconds.toString()
    };
  });

  const accepted = rows.filter((r) => r.status === "accepted").length;
  return {
    referenceTime: referenceTime.toString(),
    total: rows.length,
    accepted,
    rejected: rows.length - accepted,
    rows
  };
}

/** Render a report as a fixed-width, human-readable summary. */
export function formatSummary(report: EvaluationReport): string {
  const lines = [
    `Reference time: ${report.referenceTime}`,
    `Orders: ${report.total}  accepted: ${report.accepted}  rejected: ${report.rejected}`,
    ""
  ];
  for (const row of report.rows) {
    const head = `#${row.index} ${row.orderId || "(no id)"} ${row.direction}`;
    if (row.status === "accepted") {
      lines.push(
        `${head}  ACCEPTED  amount=${row.destinationAmount} safetyDeposit=${row.safetyDeposit} timelock=${row.timelockSeconds}s`
      );
    } else {
      lines.push(`${head}  REJECTED  ${row.code}: ${row.reason}`);
    }
  }
  return lines.join("\n");
}

function parseBps(value: string | undefined, name: string): bigint | undefined {
  if (value === undefined) return undefined;
  if (!UINT_RE.test(value)) throw new FixtureError(`${name} must be a non-negative integer`);
  return BigInt(value);
}

/**
 * CLI entry. Exit status: 0 every row accepted, 1 at least one row
 * rejected, 2 the fixture or options could not be used at all.
 */
export function evaluateCommand(
  file: string,
  options: {
    json?: boolean;
    feeBps?: string;
    timelockBuffer?: string;
    out?: (text: string) => void;
    err?: (text: string) => void;
  } = {}
): number {
  const out = options.out ?? ((t: string) => process.stdout.write(`${t}\n`));
  const err = options.err ?? ((t: string) => process.stderr.write(`${t}\n`));
  try {
    const size = statSync(file).size;
    if (size > MAX_FIXTURE_BYTES) throw new FixtureError(`fixture exceeds ${MAX_FIXTURE_BYTES} bytes`);
    const text = readFileSync(file, "utf8");
    const report = evaluateFixture(text, {
      feeBasisPoints: parseBps(options.feeBps, "--fee-bps"),
      timelockBufferSeconds: parseBps(options.timelockBuffer, "--timelock-buffer")
    });
    out(options.json ? JSON.stringify(report, null, 2) : formatSummary(report));
    return report.rejected > 0 ? 1 : 0;
  } catch (e) {
    const message = e instanceof FixtureError ? e.message : `cannot read fixture: ${(e as Error).message}`;
    err(`error: ${message}`);
    return 2;
  }
}
