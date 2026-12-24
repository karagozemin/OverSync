import { Address, Keypair, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { parseSourceOrderFixture } from "../src/commands/source-order-fixture.js";
import {
  observedFromEthereumEvent,
  observedFromSorobanEvent,
} from "../src/planner/index.js";

const ETH_SENDER = "0x1111111111111111111111111111111111111111";
const ETH_BENEFICIARY = "0x2222222222222222222222222222222222222222";
const ETH_TOKEN = "0x3333333333333333333333333333333333333333";
const HASHLOCK = "0x" + "ab".repeat(32);

describe("source order fixtures", () => {
  it("reconstructs an Ethereum fixture through the existing adapter", () => {
    const fixture = {
      chain: "ethereum",
      order: {
        orderId: "42",
        sender: ETH_SENDER,
        beneficiary: ETH_BENEFICIARY,
        token: ETH_TOKEN,
        amount: "9007199254740993",
        safetyDeposit: "7",
        hashlock: HASHLOCK,
        timelock: "1700000000001",
        blockNumber: "123",
      },
    };

    const result = parseSourceOrderFixture(fixture);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const direct = observedFromEthereumEvent({
      orderId: 42n,
      sender: ETH_SENDER as `0x${string}`,
      beneficiary: ETH_BENEFICIARY as `0x${string}`,
      token: ETH_TOKEN as `0x${string}`,
      amount: 9007199254740993n,
      safetyDeposit: 7n,
      hashlock: HASHLOCK as `0x${string}`,
      timelock: 1700000000001n,
      blockNumber: 123n,
    });
    expect(result.summary).toMatchObject({
      adapter: "observedFromEthereumEvent",
      sourceChain: direct.sourceChain,
      orderId: direct.orderId,
      amount: direct.amount.toString(),
      timelock: direct.timelock.toString(),
    });
  });

  it("reconstructs a Soroban fixture through the existing adapter", () => {
    const sender = Keypair.random().publicKey();
    const beneficiary = Keypair.random().publicKey();
    const contractId =
      "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
    const topics = [
      nativeToScVal("created", { type: "symbol" }),
      new Address(sender).toScVal(),
      new Address(beneficiary).toScVal(),
      nativeToScVal(Buffer.from(HASHLOCK.slice(2), "hex")),
    ];
    const value = nativeToScVal([
      nativeToScVal(42n, { type: "u64" }),
      nativeToScVal("native"),
      nativeToScVal(9007199254740993n),
      nativeToScVal(7n),
      nativeToScVal(1700000000001n, { type: "u64" }),
    ]);
    const rawEvent = {
      topics: topics.map((topic: xdr.ScVal) => topic.toXDR("base64")),
      value: value.toXDR("base64"),
      ledger: 123,
      contractId,
    };
    const fixture = {
      chain: "soroban",
      event: {
        topics: rawEvent.topics,
        value: rawEvent.value,
        ledger: "123",
        contractId,
      },
    };

    const result = parseSourceOrderFixture(fixture);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const direct = observedFromSorobanEvent(rawEvent);
    expect(direct).not.toBeNull();
    expect(result.summary).toMatchObject({
      adapter: "observedFromSorobanEvent",
      sourceChain: direct?.sourceChain,
      orderId: direct?.orderId,
      amount: direct?.amount.toString(),
      timelock: direct?.timelock.toString(),
    });
    expect(result.summary.amount).toBe("9007199254740993");
    expect(result.summary.timelock).toBe("1700000000001");
  });

  it("returns a stable missing-field code", () => {
    const result = parseSourceOrderFixture({
      chain: "ethereum",
      order: {
        orderId: "1",
        beneficiary: ETH_BENEFICIARY,
        token: ETH_TOKEN,
        amount: "1",
        safetyDeposit: "0",
        hashlock: HASHLOCK,
        timelock: "1700000000",
        blockNumber: "1",
      },
    });

    expect(result).toMatchObject({
      ok: false,
      code: "SOURCE_ORDER_MISSING_FIELD",
    });
  });

  it("returns a stable malformed-integer code", () => {
    const result = parseSourceOrderFixture({
      chain: "ethereum",
      order: {
        orderId: "1",
        sender: ETH_SENDER,
        beneficiary: ETH_BENEFICIARY,
        token: ETH_TOKEN,
        amount: "9007199254740993.5",
        safetyDeposit: "0",
        hashlock: HASHLOCK,
        timelock: "1700000000",
        blockNumber: "1",
      },
    });

    expect(result).toMatchObject({
      ok: false,
      code: "SOURCE_ORDER_MALFORMED_INTEGER",
    });
  });

  it("returns a stable unsupported-input code", () => {
    expect(parseSourceOrderFixture({ chain: "bitcoin" })).toMatchObject({
      ok: false,
      code: "SOURCE_ORDER_UNSUPPORTED_INPUT",
    });
  });
});
