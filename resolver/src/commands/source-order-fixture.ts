import { readFile } from "node:fs/promises";
import {
  observedFromEthereumEvent,
  observedFromSorobanEvent,
} from "../planner/index.js";

export type SourceOrderFixtureErrorCode =
  | "SOURCE_ORDER_UNSUPPORTED_INPUT"
  | "SOURCE_ORDER_MISSING_FIELD"
  | "SOURCE_ORDER_MALFORMED_INTEGER"
  | "SOURCE_ORDER_INVALID_FIELD"
  | "SOURCE_ORDER_INVALID_JSON"
  | "SOURCE_ORDER_FILE_ERROR";

export interface SourceOrderFixtureSummary {
  chain: "ethereum" | "soroban";
  adapter: "observedFromEthereumEvent" | "observedFromSorobanEvent";
  sourceChain: "ethereum" | "stellar";
  orderId: string;
  sender: string;
  beneficiary: string;
  token: string;
  amount: string;
  safetyDeposit: string;
  hashlock: string;
  timelock: string;
  observation: string;
}

export type SourceOrderFixtureResult =
  | { ok: true; summary: SourceOrderFixtureSummary }
  | { ok: false; code: SourceOrderFixtureErrorCode; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function missingField(field: string): SourceOrderFixtureResult {
  return {
    ok: false,
    code: "SOURCE_ORDER_MISSING_FIELD",
    message: `Missing required field: ${field}`,
  };
}

function malformedInteger(field: string): SourceOrderFixtureResult {
  return {
    ok: false,
    code: "SOURCE_ORDER_MALFORMED_INTEGER",
    message: `Field ${field} must be a decimal integer string`,
  };
}

function parseInteger(
  value: unknown,
  field: string,
): bigint | SourceOrderFixtureResult {
  if (value === undefined) return missingField(field);
  if (typeof value !== "string" || !/^(0|[1-9]\d*)$/.test(value)) {
    return malformedInteger(field);
  }
  try {
    return BigInt(value);
  } catch {
    return malformedInteger(field);
  }
}

function requireString(
  record: Record<string, unknown>,
  field: string,
): string | SourceOrderFixtureResult {
  const value = record[field];
  if (value === undefined) return missingField(field);
  if (typeof value !== "string" || value.length === 0) {
    return {
      ok: false,
      code: "SOURCE_ORDER_INVALID_FIELD",
      message: `Field ${field} must be a non-empty string`,
    };
  }
  return value;
}

function invalidField(field: string): SourceOrderFixtureResult {
  return {
    ok: false,
    code: "SOURCE_ORDER_INVALID_FIELD",
    message: `Invalid field: ${field}`,
  };
}

export function parseSourceOrderFixture(
  input: unknown,
): SourceOrderFixtureResult {
  if (!isRecord(input)) {
    return {
      ok: false,
      code: "SOURCE_ORDER_UNSUPPORTED_INPUT",
      message: "Fixture must be a JSON object",
    };
  }

  const chain = input.chain;
  if (chain !== "ethereum" && chain !== "soroban") {
    return {
      ok: false,
      code: "SOURCE_ORDER_UNSUPPORTED_INPUT",
      message: `Unsupported fixture chain: ${String(chain)}`,
    };
  }

  if (chain === "ethereum") {
    const order = input.order;
    if (!isRecord(order)) return missingField("order");

    const orderId = parseInteger(order.orderId, "orderId");
    const sender = requireString(order, "sender");
    const beneficiary = requireString(order, "beneficiary");
    const token = requireString(order, "token");
    const amount = parseInteger(order.amount, "amount");
    const safetyDeposit = parseInteger(order.safetyDeposit, "safetyDeposit");
    const hashlock = requireString(order, "hashlock");
    const timelock = parseInteger(order.timelock, "timelock");
    const blockNumber = parseInteger(order.blockNumber, "blockNumber");

    if (typeof orderId !== "bigint") return orderId;
    if (typeof sender !== "string") return sender;
    if (typeof beneficiary !== "string") return beneficiary;
    if (typeof token !== "string") return token;
    if (typeof amount !== "bigint") return amount;
    if (typeof safetyDeposit !== "bigint") return safetyDeposit;
    if (typeof hashlock !== "string") return hashlock;
    if (typeof timelock !== "bigint") return timelock;
    if (typeof blockNumber !== "bigint") return blockNumber;

    if (
      !/^0x[0-9a-fA-F]{40}$/.test(sender) ||
      !/^0x[0-9a-fA-F]{40}$/.test(beneficiary) ||
      !/^0x[0-9a-fA-F]{40}$/.test(token) ||
      !/^0x[0-9a-fA-F]{64}$/.test(hashlock)
    ) {
      return invalidField("order");
    }

    const observed = observedFromEthereumEvent({
      orderId,
      sender: sender as `0x${string}`,
      beneficiary: beneficiary as `0x${string}`,
      token: token as `0x${string}`,
      amount,
      safetyDeposit,
      hashlock: hashlock as `0x${string}`,
      timelock,
      blockNumber,
    });

    return {
      ok: true,
      summary: {
        chain,
        adapter: "observedFromEthereumEvent",
        sourceChain: observed.sourceChain,
        orderId: observed.orderId,
        sender: observed.sender,
        beneficiary: observed.beneficiary,
        token: observed.token,
        amount: observed.amount.toString(),
        safetyDeposit: observed.safetyDeposit.toString(),
        hashlock: observed.hashlock,
        timelock: observed.timelock.toString(),
        observation: blockNumber.toString(),
      },
    };
  }

  const event = input.event;
  if (!isRecord(event)) return missingField("event");
  if (event.topics === undefined) return missingField("event.topics");
  if (
    !Array.isArray(event.topics) ||
    event.topics.some((topic) => typeof topic !== "string")
  ) {
    return invalidField("event.topics");
  }
  const value = requireString(event, "value");
  const contractId = requireString(event, "contractId");
  const ledger = parseInteger(event.ledger, "event.ledger");
  if (typeof value !== "string") return value;
  if (typeof contractId !== "string") return contractId;
  if (typeof ledger !== "bigint") return ledger;
  if (!Number.isSafeInteger(Number(ledger))) {
    return malformedInteger("event.ledger");
  }

  const observed = observedFromSorobanEvent({
    topics: event.topics,
    value,
    ledger: Number(ledger),
    contractId,
  });
  if (!observed) return invalidField("event");

  return {
    ok: true,
    summary: {
      chain,
      adapter: "observedFromSorobanEvent",
      sourceChain: observed.sourceChain,
      orderId: observed.orderId,
      sender: observed.sender,
      beneficiary: observed.beneficiary,
      token: observed.token,
      amount: observed.amount.toString(),
      safetyDeposit: observed.safetyDeposit.toString(),
      hashlock: observed.hashlock,
      timelock: observed.timelock.toString(),
      observation: ledger.toString(),
    },
  };
}

export async function sourceOrderFixtureCommand(
  fixturePath: string,
  options: { json?: boolean } = {},
): Promise<number> {
  let raw: string;
  try {
    raw = await readFile(fixturePath, "utf8");
  } catch (error) {
    console.error(
      JSON.stringify({
        ok: false,
        code: "SOURCE_ORDER_FILE_ERROR",
        message: error instanceof Error ? error.message : String(error),
      }),
    );
    return 1;
  }

  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    console.error(
      JSON.stringify({
        ok: false,
        code: "SOURCE_ORDER_INVALID_JSON",
        message: "Fixture is not valid JSON",
      }),
    );
    return 1;
  }

  const result = parseSourceOrderFixture(input);
  if (!result.ok) {
    console.error(JSON.stringify(result));
    return 1;
  }

  if (options.json) {
    console.log(JSON.stringify(result.summary));
    return 0;
  }

  const summary = result.summary;
  console.log("=== OverSync Source Order Fixture ===");
  console.log(`Chain        : ${summary.chain}`);
  console.log(`Adapter      : ${summary.adapter}`);
  console.log(`Source chain : ${summary.sourceChain}`);
  console.log(`Order ID     : ${summary.orderId}`);
  console.log(`Sender       : ${summary.sender}`);
  console.log(`Beneficiary  : ${summary.beneficiary}`);
  console.log(`Token        : ${summary.token}`);
  console.log(`Amount       : ${summary.amount}`);
  console.log(`Safety deposit: ${summary.safetyDeposit}`);
  console.log(`Hashlock     : ${summary.hashlock}`);
  console.log(`Deadline     : ${summary.timelock}`);
  console.log(`Observation  : ${summary.observation}`);
  return 0;
}
