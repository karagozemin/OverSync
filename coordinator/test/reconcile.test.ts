import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  MAX_EXPORT_BYTES,
  MAX_EXPORT_ENTRIES,
  ReconcileValidationError,
  parseObservationsExport,
  parseOrdersExport,
  parseReconcileArgs,
  reconcileExports,
  runReconcileFiles
} from "../src/reconcile.js";

const HASHLOCK = "0x" + "a".repeat(64);

function ordersExport(overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    network: "testnet",
    orders: [
      {
        publicId: "order-1",
        hashlock: HASHLOCK,
        src: { chain: "ethereum", txHash: "0xSRC", orderId: "1" },
        dst: { chain: "stellar", txHash: "0xDST", orderId: "5" }
      }
    ],
    ...overrides
  };
}

function observationsExport(overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    network: "testnet",
    observations: [
      {
        chain: "ethereum",
        kind: "lock",
        txHash: "0xsrc",
        blockNumber: 100,
        orderId: "1",
        hashlock: HASHLOCK
      },
      {
        chain: "stellar",
        kind: "lock",
        txHash: "0xdst",
        blockNumber: 200,
        orderId: "5",
        hashlock: HASHLOCK
      }
    ],
    ...overrides
  };
}

function reconcile(orders: unknown, observations: unknown, detail = true) {
  return reconcileExports(
    parseOrdersExport(JSON.stringify(orders)),
    parseObservationsExport(JSON.stringify(observations)),
    { detail }
  );
}

describe("offline reconciliation (#575)", () => {
  it("matches a complete pair within the same network and chain", () => {
    const report = reconcile(ordersExport(), observationsExport());
    expect(report.network).toEqual({ orders: "testnet", observations: "testnet" });
    expect(report.status).toBe("ok");
    expect(report.counts).toEqual({
      orders: 1,
      references: 2,
      observations: 2,
      matchedReferences: 2,
      matchedObservations: 2,
      unmatchedObservations: 0,
      missingReferences: 0,
      ambiguousDuplicates: 0
    });
    expect(report.unmatchedObservations).toEqual([]);
    expect(report.missingReferences).toEqual([]);
    expect(report.ambiguousDuplicates).toEqual([]);
  });

  it("does not match observations from another network (network collision)", () => {
    const report = reconcile(
      ordersExport(),
      observationsExport({ network: "mainnet" })
    );
    expect(report.status).toBe("differences");
    expect(report.counts.matchedObservations).toBe(0);
    expect(report.counts.unmatchedObservations).toBe(2);
    expect(report.counts.missingReferences).toBe(2);
    expect(report.unmatchedObservations?.map((entry) => entry.reason)).toEqual([
      "network_mismatch",
      "network_mismatch"
    ]);
    expect(report.missingReferences?.map((entry) => entry.reason)).toEqual([
      "network_mismatch",
      "network_mismatch"
    ]);
  });

  it("does not match an identical reference on another chain", () => {
    const report = reconcile(
      ordersExport({
        orders: [
          {
            publicId: "order-1",
            hashlock: HASHLOCK,
            src: { chain: "ethereum", txHash: "0xsrc", orderId: "1" },
            dst: { chain: "ethereum", txHash: "0xdst", orderId: "5" }
          }
        ]
      }),
      observationsExport({
        observations: [
          {
            chain: "stellar",
            kind: "lock",
            txHash: "0xsrc",
            orderId: "1",
            hashlock: HASHLOCK
          }
        ]
      })
    );
    expect(report.counts.matchedObservations).toBe(0);
    expect(report.unmatchedObservations?.[0]?.reason).toBe("chain_mismatch");
  });

  it("reports duplicate observations deterministically", () => {
    const duplicate = observationsExport().observations[0]!;
    const report = reconcile(
      ordersExport(),
      observationsExport({
        observations: [duplicate, duplicate]
      })
    );
    expect(report.counts.ambiguousDuplicates).toBe(1);
    expect(report.counts.matchedObservations).toBe(0);
    expect(report.ambiguousDuplicates?.[0]?.reason).toBe("duplicate_observations");
    expect(report.ambiguousDuplicates?.[0]?.observations).toHaveLength(2);
    expect(report.ambiguousDuplicates?.[0]?.references).toHaveLength(1);
    // The duplicate observations are reported once as ambiguous, not also as
    // unmatched observations.
    expect(report.counts.unmatchedObservations).toBe(0);
  });

  it("reports an observation that matches multiple references as ambiguous", () => {
    const report = reconcile(
      ordersExport({
        orders: [
          {
            publicId: "order-1",
            hashlock: HASHLOCK,
            src: { chain: "ethereum", txHash: "0xsrc", orderId: "1" },
            dst: { chain: "stellar", txHash: "0xdst", orderId: "5" }
          },
          {
            publicId: "order-2",
            hashlock: HASHLOCK,
            src: { chain: "ethereum", txHash: "0xsrc", orderId: "1" },
            dst: { chain: "stellar", txHash: "0xdst2", orderId: "6" }
          }
        ]
      }),
      observationsExport({
        observations: [
          {
            chain: "ethereum",
            kind: "lock",
            txHash: "0xsrc",
            orderId: "1",
            hashlock: HASHLOCK
          }
        ]
      })
    );
    expect(
      report.ambiguousDuplicates?.some((entry) => entry.reason === "ambiguous_match")
    ).toBe(true);
  });

  it("orders detail output deterministically regardless of input order", () => {
    const orderA = {
      publicId: "order-b",
      hashlock: "0x" + "b".repeat(64),
      src: { chain: "ethereum", txHash: "0xbbb", orderId: "2" },
      dst: { chain: "stellar", txHash: "0xzzz", orderId: "9" }
    };
    const orderB = {
      publicId: "order-a",
      hashlock: "0x" + "a".repeat(64),
      src: { chain: "ethereum", txHash: "0xaaa", orderId: "1" },
      dst: { chain: "stellar", txHash: "0xyyy", orderId: "8" }
    };
    const obsA = {
      chain: "stellar",
      kind: "lock",
      txHash: "0xzzz",
      blockNumber: 20,
      orderId: "9",
      hashlock: orderA.hashlock
    };
    const obsB = {
      chain: "stellar",
      kind: "lock",
      txHash: "0xyyy",
      blockNumber: 10,
      orderId: "8",
      hashlock: orderB.hashlock
    };

    const forward = reconcile(
      ordersExport({ orders: [orderA, orderB] }),
      observationsExport({ observations: [obsA, obsB] })
    );
    const reversed = reconcile(
      ordersExport({ orders: [orderB, orderA] }),
      observationsExport({ observations: [obsB, obsA] })
    );
    expect(reversed).toEqual(forward);
    expect(forward.missingReferences?.map((entry) => entry.chain)).toEqual([
      "ethereum",
      "ethereum"
    ]);
    expect(
      forward.missingReferences?.map((entry) => entry.publicId)
    ).toEqual(["order-a", "order-b"]);
  });

  it("rejects incomplete exports", () => {
    expect(() =>
      parseOrdersExport(JSON.stringify({ version: 1, network: "testnet" }))
    ).toThrow(ReconcileValidationError);
    expect(() =>
      parseOrdersExport(
        JSON.stringify(
          ordersExport({
            orders: [
              {
                publicId: "order-1",
                src: { chain: "ethereum", txHash: "0xsrc", orderId: "1" },
                dst: { chain: "stellar", txHash: "0xdst", orderId: "5" }
              }
            ]
          })
        )
      )
    ).toThrow(/hashlock/);
    expect(() =>
      parseObservationsExport(
        JSON.stringify(
          observationsExport({
            observations: [{ chain: "ethereum", kind: "lock", orderId: "1" }]
          })
        )
      )
    ).toThrow(/txHash/);
    expect(() => parseOrdersExport(JSON.stringify({ version: 2 }))).toThrow(
      ReconcileValidationError
    );
    expect(() => parseOrdersExport("{not-json")).toThrow(
      ReconcileValidationError
    );
  });

  it("enforces bounds on export size and entry count", () => {
    expect(() => parseOrdersExport("x".repeat(MAX_EXPORT_BYTES + 1))).toThrow(
      /byte limit/
    );
    const tooMany = Array.from({ length: MAX_EXPORT_ENTRIES + 1 }, (_, index) => ({
      publicId: `order-${index}`,
      hashlock: HASHLOCK,
      src: { chain: "ethereum", txHash: `0xsrc${index}`, orderId: String(index) },
      dst: { chain: "stellar", txHash: `0xdst${index}`, orderId: String(index) }
    }));
    expect(() =>
      parseOrdersExport(
        JSON.stringify({ version: 1, network: "testnet", orders: tooMany })
      )
    ).toThrow(ReconcileValidationError);
  });
});

describe("reconcile CLI", () => {
  it("parses summary and detail modes", () => {
    expect(
      parseReconcileArgs([
        "--orders",
        "orders.json",
        "--observations",
        "observations.json"
      ])
    ).toEqual({
      ordersPath: "orders.json",
      observationsPath: "observations.json",
      mode: "summary"
    });
    expect(
      parseReconcileArgs([
        "--orders=orders.json",
        "--observations=observations.json",
        "--mode=detail"
      ])
    ).toEqual({
      ordersPath: "orders.json",
      observationsPath: "observations.json",
      mode: "detail"
    });
    expect(() => parseReconcileArgs(["--orders=orders.json"])).toThrow(
      ReconcileValidationError
    );
    expect(() =>
      parseReconcileArgs([
        "--orders=orders.json",
        "--observations=observations.json",
        "--mode=bogus"
      ])
    ).toThrow(ReconcileValidationError);
  });

  it("returns summary counts without detail arrays and detail arrays on request", () => {
    const dir = mkdtempSync(resolve(tmpdir(), "oversync-reconcile-"));
    const ordersPath = resolve(dir, "orders.json");
    const observationsPath = resolve(dir, "observations.json");
    writeFileSync(ordersPath, JSON.stringify(ordersExport(), null, 2));
    writeFileSync(
      observationsPath,
      JSON.stringify(
        observationsExport({
          observations: [observationsExport().observations[0]!]
        }),
        null,
        2
      )
    );

    const summary = runReconcileFiles({
      ordersPath,
      observationsPath,
      mode: "summary"
    });
    expect(summary.counts.matchedObservations).toBe(1);
    expect(summary.counts.missingReferences).toBe(1);
    expect(summary.unmatchedObservations).toBeUndefined();
    expect(summary.missingReferences).toBeUndefined();
    expect(summary.ambiguousDuplicates).toBeUndefined();

    const detail = runReconcileFiles({
      ordersPath,
      observationsPath,
      mode: "detail"
    });
    expect(detail.counts).toEqual(summary.counts);
    expect(detail.missingReferences).toHaveLength(1);
    expect(detail.missingReferences?.[0]?.chain).toBe("stellar");
  });
});
