import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EvaluateRejection,
  FixtureError,
  MAX_FIXTURE_ORDERS,
  evaluateCommand,
  evaluateFixture,
  formatSummary
} from "../src/commands/evaluate.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixturePath = (name: string) => resolve(here, "../fixtures", name);

const REF = 1_767_225_600;
const HASHLOCK = `0x${"ab".repeat(32)}`;
const G1 = `G${"A".repeat(54)}B`;
const G2 = `G${"A".repeat(54)}C`;
const C1 = `C${"A".repeat(54)}D`;

function ethOrder(overrides: Record<string, unknown> = {}) {
  return {
    sourceChain: "ethereum",
    orderId: "1",
    sender: `0x${"11".repeat(20)}`,
    beneficiary: `0x${"22".repeat(20)}`,
    token: `0x${"00".repeat(20)}`,
    amount: "100000000000000000",
    safetyDeposit: "1000000000000000",
    hashlock: HASHLOCK,
    timelock: String(REF + 3600),
    ...overrides
  };
}

function xlmOrder(overrides: Record<string, unknown> = {}) {
  return {
    sourceChain: "stellar",
    orderId: "9",
    sender: G1,
    beneficiary: G2,
    token: C1,
    amount: "10000000000",
    safetyDeposit: "1000000000",
    hashlock: HASHLOCK,
    timelock: String(REF + 3600),
    ...overrides
  };
}

function fixture(orders: unknown[], referenceTime: unknown = String(REF)) {
  return JSON.stringify({ referenceTime, orders });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("evaluateFixture", () => {
  it("returns ordered per-row outcomes for mixed valid and invalid rows", () => {
    const report = evaluateFixture(
      fixture([
        ethOrder({ orderId: "a" }),
        xlmOrder({ orderId: "b", amount: "0" }),
        ethOrder({ orderId: "c", hashlock: "0x12" }),
        "not an object",
        xlmOrder({ orderId: "e" })
      ])
    );
    expect(report.rows.map((r) => r.index)).toEqual([0, 1, 2, 3, 4]);
    expect(report.rows.map((r) => r.status)).toEqual([
      "accepted",
      "rejected",
      "rejected",
      "rejected",
      "accepted"
    ]);
    const [a, b, c, d, e] = report.rows;
    expect(a).toMatchObject({ direction: "eth_to_xlm", destinationChain: "stellar" });
    expect(e).toMatchObject({ direction: "xlm_to_eth", destinationChain: "ethereum" });
    expect(b).toMatchObject({ code: EvaluateRejection.DestinationAmountNotPositive });
    expect(c).toMatchObject({ code: EvaluateRejection.InvalidField });
    expect(d).toMatchObject({ code: EvaluateRejection.InvalidRow });
    expect(report).toMatchObject({ total: 5, accepted: 2, rejected: 3 });
  });

  it("applies the planner fee and timelock rules at the fixed reference time", () => {
    const report = evaluateFixture(fixture([ethOrder()]));
    expect(report.rows[0]).toMatchObject({
      status: "accepted",
      // 0.1 ETH less the default 10 bps fee.
      destinationAmount: "99900000000000000",
      // 3600 s remaining minus the default 600 s buffer.
      timelockSeconds: "3000"
    });
  });

  it("treats the deadline boundary exactly: equal is expired, one second later is accepted", () => {
    const report = evaluateFixture(
      fixture([
        ethOrder({ orderId: "before", timelock: String(REF - 1) }),
        ethOrder({ orderId: "equal", timelock: String(REF) }),
        ethOrder({ orderId: "after", timelock: String(REF + 1) })
      ])
    );
    expect(report.rows.map((r) => (r.status === "rejected" ? r.code : r.status))).toEqual([
      EvaluateRejection.OrderExpired,
      EvaluateRejection.OrderExpired,
      "accepted"
    ]);
  });

  it("keeps amounts above Number.MAX_SAFE_INTEGER exact", () => {
    const amount = "9007199254740993"; // 2^53 + 1, not representable as a double
    const report = evaluateFixture(
      fixture([ethOrder({ amount }), xlmOrder({ amount: "123456789012345678901234567890" })])
    );
    expect(report.rows[0]).toMatchObject({
      status: "accepted",
      destinationAmount: (BigInt(amount) - (BigInt(amount) * 10n) / 10000n).toString()
    });
    expect(report.rows[1]).toMatchObject({
      status: "accepted",
      destinationAmount: (123456789012345678901234567890n - (123456789012345678901234567890n * 10n) / 10000n).toString()
    });
  });

  it("rejects a JSON number that cannot be exact instead of rounding it", () => {
    const text = `{"referenceTime":"${REF}","orders":[${JSON.stringify(ethOrder({ amount: "1" })).replace(
      '"amount":"1"',
      '"amount":9007199254740993'
    )}]}`;
    const report = evaluateFixture(text);
    expect(report.rows[0]).toMatchObject({ status: "rejected", code: EvaluateRejection.InvalidField });
  });

  it("rejects malformed numeric strings", () => {
    const report = evaluateFixture(
      fixture([
        ethOrder({ amount: "1.5" }),
        ethOrder({ amount: "-1" }),
        ethOrder({ amount: "0x10" }),
        ethOrder({ timelock: "soon" })
      ])
    );
    expect(report.rows.every((r) => r.status === "rejected" && r.code === EvaluateRejection.InvalidField)).toBe(true);
  });

  it("is deterministic and does not depend on the wall clock", () => {
    const text = fixture([ethOrder(), xlmOrder({ amount: "0" })]);
    const first = JSON.stringify(evaluateFixture(text));
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2040-01-01T00:00:00Z"));
    const second = JSON.stringify(evaluateFixture(text));
    vi.useRealTimers();
    expect(second).toBe(first);
  });

  it("makes no network calls", () => {
    const fetchSpy = vi.fn(() => {
      throw new Error("network access attempted");
    });
    vi.stubGlobal("fetch", fetchSpy);
    evaluateFixture(fixture([ethOrder(), xlmOrder()]));
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("rejects an unusable fixture as a whole", () => {
    expect(() => evaluateFixture("{")).toThrow(FixtureError);
    expect(() => evaluateFixture("[]")).toThrow(FixtureError);
    expect(() => evaluateFixture(fixture([], "nope"))).toThrow(FixtureError);
    expect(() => evaluateFixture(JSON.stringify({ referenceTime: "1" }))).toThrow(/orders must be an array/);
  });

  it("bounds the fixture size and row count", () => {
    const rows = Array.from({ length: MAX_FIXTURE_ORDERS + 1 }, () => 0);
    expect(() => evaluateFixture(fixture(rows))).toThrow(/limit is/);
    expect(() => evaluateFixture("x".repeat(1_048_577))).toThrow(/exceeds/);
  });

  it("honours fee and buffer options", () => {
    const report = evaluateFixture(fixture([ethOrder()]), {
      feeBasisPoints: 0n,
      timelockBufferSeconds: 0n
    });
    expect(report.rows[0]).toMatchObject({ destinationAmount: "100000000000000000", timelockSeconds: "3600" });
  });
});

describe("evaluateCommand", () => {
  function run(file: string, options: Parameters<typeof evaluateCommand>[1] = {}) {
    const out: string[] = [];
    const err: string[] = [];
    const code = evaluateCommand(file, { ...options, out: (t) => out.push(t), err: (t) => err.push(t) });
    return { code, out: out.join("\n"), err: err.join("\n") };
  }

  it("exits 1 when any row is rejected and 2 for an unreadable fixture", () => {
    expect(run(fixturePath("evaluate-ethereum.json")).code).toBe(1);
    const missing = run(fixturePath("does-not-exist.json"));
    expect(missing.code).toBe(2);
    expect(missing.err).toContain("cannot read fixture");
  });

  it("emits the same report as JSON", () => {
    const result = run(fixturePath("evaluate-stellar.json"), { json: true });
    const parsed = JSON.parse(result.out);
    expect(parsed).toEqual(evaluateFixture(readFileSync(fixturePath("evaluate-stellar.json"), "utf8")));
  });

  it("prints a readable summary for the sample of each direction", () => {
    const eth = run(fixturePath("evaluate-ethereum.json")).out;
    expect(eth).toContain("eth_to_xlm  ACCEPTED");
    expect(eth).toContain("ORDER_EXPIRED");
    const xlm = run(fixturePath("evaluate-stellar.json")).out;
    expect(xlm).toContain("xlm_to_eth  ACCEPTED");
    expect(xlm).toContain("INVALID_FIELD");
    expect(formatSummary(evaluateFixture(readFileSync(fixturePath("evaluate-stellar.json"), "utf8")))).toBe(xlm);
  });

  it("rejects invalid option values with exit 2", () => {
    expect(run(fixturePath("evaluate-ethereum.json"), { feeBps: "abc" }).code).toBe(2);
  });
});
