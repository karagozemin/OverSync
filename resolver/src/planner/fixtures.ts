import type { Chain } from "@oversync/sdk/types";
import type { ResolverConfig } from "../config.js";
import { buildPlan, type PlanOptions } from "./index.js";
import type { ObservedSourceOrder, PlanResult } from "./types.js";

/**
 * Bounded fixture format for deterministic fill-plan regression checks.
 *
 * Every case supplies its own timing (`nowSeconds`, `timelockBufferSeconds`)
 * and pricing (`feeBasisPoints`) inputs. The runner applies the local config
 * adapter below, calls `buildPlan` in dry-run mode, and never signs anything.
 */
export const PLANNER_FIXTURE_LIMITS = {
  maxCases: 100,
  maxStringLength: 256,
  maxDescriptionLength: 1000,
  maxTimestamp: 4_102_444_800, // 2100-01-01T00:00:00Z
  maxTimelockBufferSeconds: 604_800, // 7 days
  maxFeeBasisPoints: 10_000,
  maxUintDigits: 78
} as const;

export const PLANNER_FIXTURE_VERSION = 1;

/** Local adapter config: fixed addresses, no env reads, no private keys. */
export const LOCAL_PLANNER_CONFIG: ResolverConfig = {
  network: "testnet",
  pollIntervalMs: 0,
  maxRpcResponseBytes: 8 * 1024 * 1024,
  coordinatorUrl: "http://127.0.0.1:3001",
  logLevel: "error",
  ethereum: {
    rpcUrl: "http://127.0.0.1:8545",
    chainId: 11_155_111,
    htlcEscrow: "0x00000000000000000000000000000000000000e1",
    resolverRegistry: "0x00000000000000000000000000000000000000e2",
    resolverPrivateKey: null
  },
  soroban: {
    rpcUrl: "http://127.0.0.1:8000",
    networkPassphrase: "Test SDF Network ; September 2015",
    horizonUrl: "http://127.0.0.1:8001",
    htlc: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB422",
    resolverRegistry: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
    resolverSecret: null
  }
};

export interface PlannerFixtureFailure {
  path: string;
  message: string;
  expected?: string;
  actual?: string;
}

export interface PlannerFixtureCaseResult {
  index: number;
  id: string;
  ok: boolean;
  failures: PlannerFixtureFailure[];
}

export interface PlannerFixtureRunResult {
  ok: boolean;
  cases: PlannerFixtureCaseResult[];
  fixtureFailures: PlannerFixtureFailure[];
  summary: {
    total: number;
    passed: number;
    failed: number;
  };
}

interface ParsedTiming {
  nowSeconds: number;
  timelockBufferSeconds: number;
}

interface ParsedPricing {
  feeBasisPoints: number;
}

interface ParsedDestinationExpected {
  destinationChain?: Chain;
  beneficiary?: string;
  refundAddress?: string;
  token?: string;
  amount?: string;
  safetyDeposit?: string;
  hashlock?: string;
  timelockSeconds?: string;
}

type ParsedExpected =
  | {
      ok: true;
      direction?: "eth_to_xlm" | "xlm_to_eth";
      destination?: ParsedDestinationExpected;
    }
  | {
      ok: false;
      errors?: string[];
    };

interface ParsedCase {
  id: string;
  order: ObservedSourceOrder;
  timing: ParsedTiming;
  pricing: ParsedPricing;
  expected: ParsedExpected;
}

const ORDER_KEYS = [
  "sourceChain",
  "orderId",
  "sender",
  "beneficiary",
  "token",
  "amount",
  "safetyDeposit",
  "hashlock",
  "timelock"
] as const;

const TIMING_KEYS = ["nowSeconds", "timelockBufferSeconds"] as const;
const PRICING_KEYS = ["feeBasisPoints"] as const;
const DESTINATION_EXPECTED_KEYS = [
  "destinationChain",
  "beneficiary",
  "refundAddress",
  "token",
  "amount",
  "safetyDeposit",
  "hashlock",
  "timelockSeconds"
] as const;

const DECIMAL_UINT = /^(0|[1-9]\d*)$/;
const HEX32 = /^0x[0-9a-fA-F]{64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function missing(path: string, message: string): PlannerFixtureFailure {
  return { path, message };
}

function checkKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  failures: PlannerFixtureFailure[]
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      failures.push(missing(`${path}.${key}`, "Unknown field"));
    }
  }
}

function readBoundedString(
  value: Record<string, unknown>,
  key: string,
  path: string,
  failures: PlannerFixtureFailure[]
): string | undefined {
  const raw = value[key];
  if (raw === undefined) {
    failures.push(missing(`${path}.${key}`, "Missing required field"));
    return undefined;
  }
  if (typeof raw !== "string") {
    failures.push(missing(`${path}.${key}`, "Must be a string"));
    return undefined;
  }
  if (raw.length === 0 || raw.length > PLANNER_FIXTURE_LIMITS.maxStringLength) {
    failures.push(
      missing(
        `${path}.${key}`,
        `Must be between 1 and ${PLANNER_FIXTURE_LIMITS.maxStringLength} characters`
      )
    );
    return undefined;
  }
  return raw;
}

function readUintString(
  value: Record<string, unknown>,
  key: string,
  path: string,
  failures: PlannerFixtureFailure[]
): string | undefined {
  const raw = readBoundedString(value, key, path, failures);
  if (raw === undefined) return undefined;
  if (
    !DECIMAL_UINT.test(raw) ||
    raw.length > PLANNER_FIXTURE_LIMITS.maxUintDigits
  ) {
    failures.push(
      missing(
        `${path}.${key}`,
        `Must be a decimal integer string with at most ${PLANNER_FIXTURE_LIMITS.maxUintDigits} digits`
      )
    );
    return undefined;
  }
  return raw;
}

function readIntegerInRange(
  value: Record<string, unknown>,
  key: string,
  path: string,
  min: number,
  max: number,
  failures: PlannerFixtureFailure[]
): number | undefined {
  const raw = value[key];
  if (raw === undefined) {
    failures.push(missing(`${path}.${key}`, "Missing required field"));
    return undefined;
  }
  if (
    typeof raw !== "number" ||
    !Number.isInteger(raw) ||
    raw < min ||
    raw > max
  ) {
    failures.push(missing(`${path}.${key}`, `Must be an integer between ${min} and ${max}`));
    return undefined;
  }
  return raw;
}

function readHashlock(
  value: Record<string, unknown>,
  key: string,
  path: string,
  failures: PlannerFixtureFailure[]
): `0x${string}` | undefined {
  const raw = readBoundedString(value, key, path, failures);
  if (raw === undefined) return undefined;
  if (!HEX32.test(raw)) {
    failures.push(missing(`${path}.${key}`, "Must be 0x followed by 64 hex characters"));
    return undefined;
  }
  return raw as `0x${string}`;
}

function parseOrder(
  raw: unknown,
  path: string,
  failures: PlannerFixtureFailure[]
): ObservedSourceOrder | null {
  if (!isRecord(raw)) {
    failures.push(missing(path, "Missing required object"));
    return null;
  }
  checkKeys(raw, ORDER_KEYS, path, failures);

  const sourceChainRaw = readBoundedString(raw, "sourceChain", path, failures);
  let sourceChain: Chain | undefined;
  if (sourceChainRaw !== undefined) {
    if (sourceChainRaw !== "ethereum" && sourceChainRaw !== "stellar") {
      failures.push(missing(`${path}.sourceChain`, "Must be 'ethereum' or 'stellar'"));
    } else {
      sourceChain = sourceChainRaw;
    }
  }

  const orderId = readBoundedString(raw, "orderId", path, failures);
  const sender = readBoundedString(raw, "sender", path, failures);
  const beneficiary = readBoundedString(raw, "beneficiary", path, failures);
  const token = readBoundedString(raw, "token", path, failures);
  const amount = readUintString(raw, "amount", path, failures);
  const safetyDeposit = readUintString(raw, "safetyDeposit", path, failures);
  const hashlock = readHashlock(raw, "hashlock", path, failures);
  const timelock = readUintString(raw, "timelock", path, failures);
  let timelockValid = false;
  if (timelock !== undefined) {
    const parsedTimelock = Number(timelock);
    if (
      !Number.isSafeInteger(parsedTimelock) ||
      parsedTimelock < 0 ||
      parsedTimelock > PLANNER_FIXTURE_LIMITS.maxTimestamp
    ) {
      failures.push(
        missing(
          `${path}.timelock`,
          `Must be a unix timestamp between 0 and ${PLANNER_FIXTURE_LIMITS.maxTimestamp}`
        )
      );
    } else {
      timelockValid = true;
    }
  }
  if (
    sourceChain &&
    orderId &&
    sender &&
    beneficiary &&
    token &&
    amount &&
    safetyDeposit &&
    hashlock &&
    timelock !== undefined &&
    timelockValid
  ) {
    return {
      sourceChain,
      orderId,
      sender,
      beneficiary,
      token,
      amount: BigInt(amount),
      safetyDeposit: BigInt(safetyDeposit),
      hashlock,
      timelock: BigInt(timelock)
    };
  }
  return null;
}

function parseTiming(
  raw: unknown,
  path: string,
  failures: PlannerFixtureFailure[]
): ParsedTiming | null {
  if (!isRecord(raw)) {
    failures.push(missing(path, "Missing required object"));
    return null;
  }
  checkKeys(raw, TIMING_KEYS, path, failures);
  const nowSeconds = readIntegerInRange(
    raw,
    "nowSeconds",
    path,
    0,
    PLANNER_FIXTURE_LIMITS.maxTimestamp,
    failures
  );
  const timelockBufferSeconds = readIntegerInRange(
    raw,
    "timelockBufferSeconds",
    path,
    0,
    PLANNER_FIXTURE_LIMITS.maxTimelockBufferSeconds,
    failures
  );
  if (nowSeconds === undefined || timelockBufferSeconds === undefined) return null;
  return { nowSeconds, timelockBufferSeconds };
}

function parsePricing(
  raw: unknown,
  path: string,
  failures: PlannerFixtureFailure[]
): ParsedPricing | null {
  if (!isRecord(raw)) {
    failures.push(missing(path, "Missing required object"));
    return null;
  }
  checkKeys(raw, PRICING_KEYS, path, failures);
  const feeBasisPoints = readIntegerInRange(
    raw,
    "feeBasisPoints",
    path,
    0,
    PLANNER_FIXTURE_LIMITS.maxFeeBasisPoints,
    failures
  );
  if (feeBasisPoints === undefined) return null;
  return { feeBasisPoints };
}

function parseDestinationExpected(
  raw: unknown,
  path: string,
  failures: PlannerFixtureFailure[]
): ParsedDestinationExpected | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) {
    failures.push(missing(path, "Must be an object"));
    return undefined;
  }
  checkKeys(raw, DESTINATION_EXPECTED_KEYS, path, failures);
  const parsed: ParsedDestinationExpected = {};
  if (Object.keys(raw).length === 0) {
    failures.push(missing(path, "Must contain at least one expected field"));
    return undefined;
  }

  if (raw.destinationChain !== undefined) {
    if (raw.destinationChain !== "ethereum" && raw.destinationChain !== "stellar") {
      failures.push(missing(`${path}.destinationChain`, "Must be 'ethereum' or 'stellar'"));
    } else {
      parsed.destinationChain = raw.destinationChain;
    }
  }
  for (const key of ["beneficiary", "refundAddress", "token"] as const) {
    if (raw[key] !== undefined) {
      const value = readBoundedString(raw, key, path, failures);
      if (value !== undefined) parsed[key] = value;
    }
  }
  for (const key of ["amount", "safetyDeposit", "timelockSeconds"] as const) {
    if (raw[key] !== undefined) {
      const value = readUintString(raw, key, path, failures);
      if (value !== undefined) parsed[key] = value;
    }
  }
  if (raw.hashlock !== undefined) {
    const value = readHashlock(raw, "hashlock", path, failures);
    if (value !== undefined) parsed.hashlock = value;
  }
  return parsed;
}

function parseExpected(
  raw: unknown,
  path: string,
  failures: PlannerFixtureFailure[]
): ParsedExpected | null {
  if (!isRecord(raw)) {
    failures.push(missing(path, "Missing required object"));
    return null;
  }
  if (raw.ok === undefined) {
    failures.push(missing(`${path}.ok`, "Missing required field"));
    return null;
  }
  if (typeof raw.ok !== "boolean") {
    failures.push(missing(`${path}.ok`, "Must be a boolean"));
    return null;
  }

  if (!raw.ok) {
    checkKeys(raw, ["ok", "errors"], path, failures);
    let errors: string[] | undefined;
    if (raw.errors !== undefined) {
      if (!Array.isArray(raw.errors) || raw.errors.length === 0 || raw.errors.length > 20) {
        failures.push(missing(`${path}.errors`, "Must be a non-empty array with at most 20 items"));
      } else {
        errors = [];
        for (let index = 0; index < raw.errors.length; index += 1) {
          const item = raw.errors[index];
          if (
            typeof item !== "string" ||
            item.length === 0 ||
            item.length > PLANNER_FIXTURE_LIMITS.maxStringLength
          ) {
            failures.push(
              missing(`${path}.errors[${index}]`, "Must be a non-empty bounded string")
            );
          } else {
            errors.push(item);
          }
        }
      }
    }
    return { ok: false, errors };
  }

  checkKeys(raw, ["ok", "direction", "destination"], path, failures);
  let direction: "eth_to_xlm" | "xlm_to_eth" | undefined;
  if (raw.direction !== undefined) {
    if (raw.direction !== "eth_to_xlm" && raw.direction !== "xlm_to_eth") {
      failures.push(missing(`${path}.direction`, "Must be 'eth_to_xlm' or 'xlm_to_eth'"));
    } else {
      direction = raw.direction;
    }
  }
  const destination = parseDestinationExpected(
    raw.destination,
    `${path}.destination`,
    failures
  );
  if (direction === undefined && destination === undefined) {
    failures.push(missing(path, "Expected at least one of direction or destination"));
  }
  return { ok: true, direction, destination };
}

function parseCases(input: unknown): {
  fixtureFailures: PlannerFixtureFailure[];
  cases: ParsedCase[];
} {
  const fixtureFailures: PlannerFixtureFailure[] = [];
  if (!isRecord(input)) {
    fixtureFailures.push(missing("$", "Fixture root must be an object"));
    return { fixtureFailures, cases: [] };
  }
  checkKeys(input, ["version", "description", "cases"], "$", fixtureFailures);

  if (input.version === undefined) {
    fixtureFailures.push(missing("$.version", "Missing required field"));
  } else if (input.version !== PLANNER_FIXTURE_VERSION) {
    fixtureFailures.push(
      missing("$.version", `Unsupported fixture version; expected ${PLANNER_FIXTURE_VERSION}`)
    );
  }
  if (input.description !== undefined) {
    if (
      typeof input.description !== "string" ||
      input.description.length > PLANNER_FIXTURE_LIMITS.maxDescriptionLength
    ) {
      fixtureFailures.push(
        missing(
          "$.description",
          `Must be a string with at most ${PLANNER_FIXTURE_LIMITS.maxDescriptionLength} characters`
        )
      );
    }
  }
  if (!Array.isArray(input.cases)) {
    fixtureFailures.push(missing("$.cases", "Missing required array"));
    return { fixtureFailures, cases: [] };
  }
  if (input.cases.length === 0 || input.cases.length > PLANNER_FIXTURE_LIMITS.maxCases) {
    fixtureFailures.push(
      missing(
        "$.cases",
        `Must contain between 1 and ${PLANNER_FIXTURE_LIMITS.maxCases} cases`
      )
    );
    return { fixtureFailures, cases: [] };
  }

  const cases: ParsedCase[] = [];
  const seenIds = new Set<string>();

  for (let index = 0; index < input.cases.length; index += 1) {
    const casePath = `cases[${index}]`;
    const rawCase = input.cases[index];
    const failures: PlannerFixtureFailure[] = [];
    if (!isRecord(rawCase)) {
      cases.push({
        id: `case-${index}`,
        order: {} as ObservedSourceOrder,
        timing: { nowSeconds: 0, timelockBufferSeconds: 0 },
        pricing: { feeBasisPoints: 0 },
        expected: { ok: false },
        ...({ validationFailures: [missing(casePath, "Case must be an object")] } as object)
      } as ParsedCase & { validationFailures?: PlannerFixtureFailure[] });
      continue;
    }
    checkKeys(rawCase, ["id", "order", "timing", "pricing", "expected"], casePath, failures);

    let id: string | undefined;
    if (rawCase.id === undefined) {
      failures.push(missing(`${casePath}.id`, "Missing required field"));
    } else if (
      typeof rawCase.id !== "string" ||
      rawCase.id.length === 0 ||
      rawCase.id.length > PLANNER_FIXTURE_LIMITS.maxStringLength
    ) {
      failures.push(missing(`${casePath}.id`, "Must be a non-empty bounded string"));
    } else if (seenIds.has(rawCase.id)) {
      failures.push(missing(`${casePath}.id`, "Duplicate case id"));
    } else {
      id = rawCase.id;
      seenIds.add(id);
    }

    const order = parseOrder(rawCase.order, `${casePath}.order`, failures);
    const timing = parseTiming(rawCase.timing, `${casePath}.timing`, failures);
    const pricing = parsePricing(rawCase.pricing, `${casePath}.pricing`, failures);
    const expected = parseExpected(rawCase.expected, `${casePath}.expected`, failures);

    if (
      failures.length > 0 ||
      !id ||
      !order ||
      !timing ||
      !pricing ||
      !expected
    ) {
      cases.push({
        id: id ?? `case-${index}`,
        order: order ?? ({} as ObservedSourceOrder),
        timing: timing ?? { nowSeconds: 0, timelockBufferSeconds: 0 },
        pricing: pricing ?? { feeBasisPoints: 0 },
        expected: expected ?? { ok: false },
        // Store validation failures on a side channel via this property.
        ...({ validationFailures: failures } as object)
      } as ParsedCase & { validationFailures?: PlannerFixtureFailure[] });
      continue;
    }

    cases.push({ id, order, timing, pricing, expected });
  }

  return { fixtureFailures, cases };
}

function actualField(plan: Extract<PlanResult, { ok: true }>["plan"], field: string): string {
  switch (field) {
    case "destinationChain":
      return plan.destination.destinationChain;
    case "beneficiary":
      return plan.destination.beneficiary;
    case "refundAddress":
      return plan.destination.refundAddress;
    case "token":
      return plan.destination.token;
    case "amount":
      return plan.destination.amount.toString();
    case "safetyDeposit":
      return plan.destination.safetyDeposit.toString();
    case "hashlock":
      return plan.destination.hashlock;
    case "timelockSeconds":
      return plan.destination.timelockSeconds.toString();
    default:
      return "";
  }
}

function compareExpected(
  index: number,
  expected: ParsedExpected,
  result: PlanResult
): PlannerFixtureFailure[] {
  const failures: PlannerFixtureFailure[] = [];
  const path = `cases[${index}].expected`;

  if (expected.ok !== result.ok) {
    failures.push({
      path: `${path}.ok`,
      message: "Expected ok mismatch",
      expected: String(expected.ok),
      actual: String(result.ok)
    });
    return failures;
  }

  if (expected.ok && result.ok) {
    if (expected.direction !== undefined && expected.direction !== result.plan.direction) {
      failures.push({
        path: `${path}.direction`,
        message: "Expected field mismatch",
        expected: expected.direction,
        actual: result.plan.direction
      });
    }
    if (expected.destination) {
      for (const [field, expectedValue] of Object.entries(expected.destination)) {
        if (expectedValue === undefined) continue;
        const actualValue = actualField(result.plan, field);
        if (expectedValue !== actualValue) {
          failures.push({
            path: `${path}.destination.${field}`,
            message: "Expected field mismatch",
            expected: expectedValue,
            actual: actualValue
          });
        }
      }
    }
    return failures;
  }

  if (!expected.ok && !result.ok && expected.errors !== undefined) {
    if (JSON.stringify(expected.errors) !== JSON.stringify(result.errors)) {
      failures.push({
        path: `${path}.errors`,
        message: "Expected error list mismatch",
        expected: JSON.stringify(expected.errors),
        actual: JSON.stringify(result.errors)
      });
    }
  }
  return failures;
}

/**
 * Run a fixture document against the existing planner using the local config
 * adapter and deterministic timing/pricing inputs. Never signs or submits.
 */
export function runPlannerFixture(input: unknown): PlannerFixtureRunResult {
  const { fixtureFailures, cases: parsedCases } = parseCases(input);
  if (fixtureFailures.length > 0) {
    return {
      ok: false,
      cases: [],
      fixtureFailures,
      summary: { total: 0, passed: 0, failed: 0 }
    };
  }

  const cases: PlannerFixtureCaseResult[] = parsedCases.map((parsed, index) => {
    const validationFailures = (
      parsed as ParsedCase & { validationFailures?: PlannerFixtureFailure[] }
    ).validationFailures;
    if (validationFailures && validationFailures.length > 0) {
      return {
        index,
        id: parsed.id,
        ok: false,
        failures: validationFailures
      };
    }

    const opts: PlanOptions = {
      dryRun: true,
      nowSeconds: BigInt(parsed.timing.nowSeconds),
      timelockBufferSeconds: BigInt(parsed.timing.timelockBufferSeconds),
      feeBasisPoints: BigInt(parsed.pricing.feeBasisPoints)
    };
    const result = buildPlan(parsed.order, LOCAL_PLANNER_CONFIG, opts);
    const failures = compareExpected(index, parsed.expected, result);
    return {
      index,
      id: parsed.id,
      ok: failures.length === 0,
      failures
    };
  });

  const passed = cases.filter((item) => item.ok).length;
  const failed = cases.length - passed;
  return {
    ok: failed === 0,
    cases,
    fixtureFailures: [],
    summary: { total: cases.length, passed, failed }
  };
}
