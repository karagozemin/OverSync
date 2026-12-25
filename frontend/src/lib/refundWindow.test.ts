import { describe, it, expect } from "vitest";
import {
  classifyRefundWindowTx,
  groupPendingRefunds,
  type RefundWindowTx
} from "./refundWindow.js";

const NOW = 1_700_000_000_000; // ms

function tx(overrides: Partial<RefundWindowTx> = {}): RefundWindowTx {
  return {
    id: "tx-1",
    status: "pending",
    direction: "eth-to-xlm",
    timelockUnixSeconds: Math.floor(NOW / 1000) + 3600, // 1 hour in the future
    ...overrides
  };
}

describe("classifyRefundWindowTx", () => {
  it("classifies both directions with expired timelocks as currently-eligible", () => {
    const ethToXlm = classifyRefundWindowTx(
      tx({ direction: "eth-to-xlm", timelockUnixSeconds: Math.floor(NOW / 1000) - 1 }),
      NOW
    );
    const xlmToEth = classifyRefundWindowTx(
      tx({ direction: "xlm-to-eth", timelockUnixSeconds: Math.floor(NOW / 1000) - 1 }),
      NOW
    );
    expect(ethToXlm).toBe("currently-eligible");
    expect(xlmToEth).toBe("currently-eligible");
  });

  it("classifies both directions with future timelocks as upcoming", () => {
    const ethToXlm = classifyRefundWindowTx(
      tx({ direction: "eth-to-xlm", timelockUnixSeconds: Math.floor(NOW / 1000) + 3600 }),
      NOW
    );
    const xlmToEth = classifyRefundWindowTx(
      tx({ direction: "xlm-to-eth", timelockUnixSeconds: Math.floor(NOW / 1000) + 3600 }),
      NOW
    );
    expect(ethToXlm).toBe("upcoming");
    expect(xlmToEth).toBe("upcoming");
  });

  it("is upcoming at the exact timelock second", () => {
    const result = classifyRefundWindowTx(
      tx({ timelockUnixSeconds: Math.floor(NOW / 1000) }),
      NOW
    );
    expect(result).toBe("upcoming");
  });

  it("is currently-eligible one second after the timelock expires", () => {
    const result = classifyRefundWindowTx(
      tx({ timelockUnixSeconds: Math.floor(NOW / 1000) - 1 }),
      NOW
    );
    expect(result).toBe("currently-eligible");
  });

  it("is unknown when the timelock is missing", () => {
    expect(classifyRefundWindowTx(tx({ timelockUnixSeconds: null }), NOW)).toBe(
      "unknown"
    );
    expect(classifyRefundWindowTx(tx({ timelockUnixSeconds: undefined }), NOW)).toBe(
      "unknown"
    );
  });
});

describe("groupPendingRefunds", () => {
  it("excludes terminal rows and groups only pending orders", () => {
    const now = NOW;
    const groups = groupPendingRefunds(
      [
        tx({ id: "a", status: "pending", timelockUnixSeconds: Math.floor(now / 1000) - 1 }),
        tx({ id: "b", status: "completed", timelockUnixSeconds: Math.floor(now / 1000) - 1 }),
        tx({ id: "c", status: "cancelled", timelockUnixSeconds: Math.floor(now / 1000) - 1 }),
        tx({ id: "d", status: "failed", timelockUnixSeconds: Math.floor(now / 1000) - 1 })
      ],
      now
    );

    expect(groups["currently-eligible"].map((i) => i.txId)).toEqual(["a"]);
    expect(groups.upcoming).toEqual([]);
    expect(groups.unknown).toEqual([]);
  });

  it("updates groups as the fake clock passes deadlines", () => {
    const timelock = Math.floor(NOW / 1000) + 60; // 1 minute in the future
    const groupsBefore = groupPendingRefunds([tx({ id: "a", timelockUnixSeconds: timelock })], NOW);
    expect(groupsBefore.upcoming.map((i) => i.txId)).toEqual(["a"]);
    expect(groupsBefore["currently-eligible"]).toEqual([]);

    // Advance the clock past the deadline.
    const groupsAfter = groupPendingRefunds([tx({ id: "a", timelockUnixSeconds: timelock })], NOW + 61_000);
    expect(groupsAfter.upcoming).toEqual([]);
    expect(groupsAfter["currently-eligible"].map((i) => i.txId)).toEqual(["a"]);
  });

  it("links each result to its existing history row via txId", () => {
    const groups = groupPendingRefunds([tx({ id: "history-row-42" })], NOW);
    const item = groups.upcoming[0];
    expect(item.txId).toBe("history-row-42");
    expect(item.direction).toBe("eth-to-xlm");
  });

  it("mixed-direction fixtures are grouped together regardless of direction", () => {
    const groups = groupPendingRefunds(
      [
        tx({ id: "a", direction: "eth-to-xlm", timelockUnixSeconds: Math.floor(NOW / 1000) - 1 }),
        tx({ id: "b", direction: "xlm-to-eth", timelockUnixSeconds: Math.floor(NOW / 1000) - 1 }),
        tx({ id: "c", direction: "eth-to-xlm", timelockUnixSeconds: Math.floor(NOW / 1000) + 3600 })
      ],
      NOW
    );

    expect(groups["currently-eligible"].map((i) => i.txId).sort()).toEqual(["a", "b"]);
    expect(groups.upcoming.map((i) => i.txId)).toEqual(["c"]);
  });

  it("resets on account changes: different pending orders yield different groups", () => {
    const accountA = groupPendingRefunds([tx({ id: "acct-a-tx" })], NOW);
    const accountB = groupPendingRefunds([tx({ id: "acct-b-tx" })], NOW);

    expect(accountA.upcoming.map((i) => i.txId)).toEqual(["acct-a-tx"]);
    expect(accountB.upcoming.map((i) => i.txId)).toEqual(["acct-b-tx"]);
    expect(accountA).not.toEqual(accountB);
  });
});
