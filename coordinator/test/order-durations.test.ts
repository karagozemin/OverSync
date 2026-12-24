import { describe, it, expect } from "vitest";
import request from "supertest";
import express from "express";
import pino from "pino";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { openDatabase } from "../src/persistence/db.js";
import {
  OrdersRepository,
  type OrderStatus,
  type OrderTransitionSummary
} from "../src/persistence/orders-repo.js";
import { OrderService } from "../src/services/order-service.js";
import { reduceOrderStateDurations } from "../src/services/order-durations.js";
import { ordersRoutes } from "../src/server/routes/orders.js";

const log = pino({ level: "silent" });
const VALID_HASHLOCK = "0x" + "a".repeat(64);
const VALID_ETH_ADDR = "0x1111111111111111111111111111111111111111";
const VALID_STELLAR_ADDR = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB422";

async function freshDb() {
  const dir = mkdtempSync(resolve(tmpdir(), "oversync-durations-test-"));
  return openDatabase(`file:${dir}/test.db`);
}

function buildOrderService(db: Awaited<ReturnType<typeof freshDb>>) {
  return new OrderService(new OrdersRepository(db), log);
}

function buildApp(orders: OrderService) {
  const app = express();
  app.use(express.json());
  app.use("/api", ordersRoutes(orders));
  return app;
}

function transition(
  to: OrderStatus,
  timestamp: number,
  from: OrderStatus | null = null
): OrderTransitionSummary {
  return {
    from,
    to,
    timestamp,
    txHash: null,
    category: to
  };
}

async function announceOrder(orders: OrderService, seed = "a") {
  return orders.announce({
    direction: "eth_to_xlm",
    hashlock: "0x" + seed.repeat(64),
    srcChain: "ethereum",
    srcAddress: VALID_ETH_ADDR,
    srcAsset: "native",
    srcAmount: "100",
    srcSafetyDeposit: "10",
    dstChain: "stellar",
    dstAddress: VALID_STELLAR_ADDR,
    dstAsset: "native",
    dstAmount: "100"
  });
}

describe("reduceOrderStateDurations", () => {
  it("treats repeated timestamps as zero-duration completed intervals", () => {
    const result = reduceOrderStateDurations(
      [
        transition("announced", 100),
        transition("src_locked", 100, "announced"),
        transition("dst_locked", 130, "src_locked")
      ],
      150
    );

    expect(result.completedIntervals).toEqual([
      {
        state: "announced",
        enteredAt: 100,
        exitedAt: 100,
        durationSeconds: 0
      },
      {
        state: "src_locked",
        enteredAt: 100,
        exitedAt: 130,
        durationSeconds: 30
      }
    ]);
    expect(result.currentState).toBe("dst_locked");
    expect(result.currentStateEnteredAt).toBe(130);
    expect(result.currentStateAgeSeconds).toBe(20);
    expect(result.gaps).toEqual([]);
  });

  it("computes current state age for an ongoing transfer", () => {
    const result = reduceOrderStateDurations(
      [
        transition("announced", 100),
        transition("src_locked", 160, "announced")
      ],
      260
    );

    expect(result.currentState).toBe("src_locked");
    expect(result.completedIntervals).toEqual([
      {
        state: "announced",
        enteredAt: 100,
        exitedAt: 160,
        durationSeconds: 60
      }
    ]);
    expect(result.currentStateAgeSeconds).toBe(100);
    expect(result.gaps).toEqual([]);
  });

  it("keeps completed intervals for an expired order later refunded", () => {
    const result = reduceOrderStateDurations(
      [
        transition("announced", 100),
        transition("src_locked", 120, "announced"),
        transition("expired", 300, "src_locked"),
        transition("refunded", 360, "expired")
      ],
      400
    );

    expect(result.completedIntervals).toEqual([
      { state: "announced", enteredAt: 100, exitedAt: 120, durationSeconds: 20 },
      { state: "src_locked", enteredAt: 120, exitedAt: 300, durationSeconds: 180 },
      { state: "expired", enteredAt: 300, exitedAt: 360, durationSeconds: 60 }
    ]);
    expect(result.currentState).toBe("refunded");
    expect(result.currentStateAgeSeconds).toBe(40);
    expect(result.gaps).toEqual([]);
  });

  it("records explicit gaps for timestamps before the previous transition", () => {
    const result = reduceOrderStateDurations(
      [
        transition("announced", 100),
        transition("src_locked", 90, "announced")
      ],
      200
    );

    expect(result.completedIntervals).toEqual([]);
    expect(result.currentState).toBe("src_locked");
    expect(result.currentStateAgeSeconds).toBeNull();
    expect(result.gaps).toHaveLength(1);
    expect(result.gaps[0]).toMatchObject({
      index: 1,
      state: "src_locked",
      previousState: "announced",
      timestamp: 90,
      previousTimestamp: 100,
      reason: "timestamp_regressed"
    });
  });

  it("records explicit gaps for timestamps after the reference timestamp", () => {
    const result = reduceOrderStateDurations(
      [
        transition("announced", 100),
        transition("src_locked", 250, "announced")
      ],
      200
    );

    expect(result.completedIntervals).toEqual([]);
    expect(result.currentState).toBe("src_locked");
    expect(result.currentStateAgeSeconds).toBeNull();
    expect(result.gaps).toHaveLength(1);
    expect(result.gaps[0]).toMatchObject({
      index: 1,
      state: "src_locked",
      timestamp: 250,
      referenceTimestamp: 200,
      reason: "timestamp_after_reference"
    });
  });

  it("reports missing transitions explicitly", () => {
    const result = reduceOrderStateDurations([], 200);

    expect(result.currentState).toBeNull();
    expect(result.currentStateAgeSeconds).toBeNull();
    expect(result.completedIntervals).toEqual([]);
    expect(result.gaps).toHaveLength(1);
    expect(result.gaps[0]).toMatchObject({
      index: -1,
      reason: "missing_transitions"
    });
  });
});

describe("OrderService.getDurations", () => {
  it("returns an ongoing transfer breakdown and excludes refused attempts", async () => {
    const db = await freshDb();
    const orders = buildOrderService(db);
    const order = await announceOrder(orders, "b");

    await orders.recordSrcLock({
      publicId: order.publicId,
      orderId: "src-1",
      txHash: "0xsrc",
      blockNumber: 1,
      timelock: 10_000
    });

    // Refused: claim before the secret is recorded. It must not affect elapsed
    // time or appear in the public breakdown.
    await expect(
      orders.recordClaim({ publicId: order.publicId, txHash: "0xbad" })
    ).rejects.toThrow();

    const transitions = await orders.getTransitions(order.publicId);
    const lastTimestamp = transitions[transitions.length - 1]!.timestamp;
    const referenceTimestamp = lastTimestamp + 75;

    const breakdown = await orders.getDurations(order.publicId, referenceTimestamp);

    expect(breakdown).not.toBeNull();
    expect(breakdown!.orderId).toBe(order.publicId);
    expect(breakdown!.currentState).toBe("src_locked");
    expect(breakdown!.currentStateEnteredAt).toBe(lastTimestamp);
    expect(breakdown!.currentStateAgeSeconds).toBe(75);
    expect(breakdown!.completedIntervals.map((interval) => interval.state)).toEqual([
      "announced"
    ]);
    expect(breakdown!.gaps).toEqual([]);
    expect(breakdown!.completedIntervals.every((interval) => interval.durationSeconds >= 0)).toBe(true);

    // Only public state and duration fields are returned.
    expect(Object.keys(breakdown!).sort()).toEqual([
      "completedIntervals",
      "currentState",
      "currentStateAgeSeconds",
      "currentStateEnteredAt",
      "gaps",
      "orderId",
      "referenceTimestamp"
    ]);
    expect(JSON.stringify(breakdown)).not.toContain("txHash");
    expect(JSON.stringify(breakdown)).not.toContain("preimage");
    expect(JSON.stringify(breakdown)).not.toContain("category");
  });

  it("handles an expired order that was later refunded", async () => {
    const db = await freshDb();
    const orders = buildOrderService(db);
    const order = await announceOrder(orders, "c");

    await orders.recordSrcLock({
      publicId: order.publicId,
      orderId: "src-1",
      txHash: "0xsrc",
      blockNumber: 1,
      timelock: 10_000
    });
    await orders.markStatus(order.publicId, "expired");
    await orders.markStatus(order.publicId, "refunded");

    const transitions = await orders.getTransitions(order.publicId);
    const lastTimestamp = transitions[transitions.length - 1]!.timestamp;
    const breakdown = await orders.getDurations(order.publicId, lastTimestamp + 30);

    expect(breakdown!.currentState).toBe("refunded");
    expect(breakdown!.currentStateAgeSeconds).toBe(30);
    expect(breakdown!.completedIntervals.map((interval) => interval.state)).toEqual([
      "announced",
      "src_locked",
      "expired"
    ]);
    expect(breakdown!.completedIntervals.every((interval) => interval.durationSeconds >= 0)).toBe(true);
    expect(breakdown!.gaps).toEqual([]);
  });

  it("returns null for a missing order", async () => {
    const db = await freshDb();
    const orders = buildOrderService(db);

    await expect(orders.getDurations("missing-id", 1000)).resolves.toBeNull();
  });
});

describe("GET /api/orders/:id/durations", () => {
  it("returns the public duration breakdown with a caller-supplied reference timestamp", async () => {
    const db = await freshDb();
    const orders = buildOrderService(db);
    const app = buildApp(orders);
    const order = await announceOrder(orders, "d");

    await orders.recordSrcLock({
      publicId: order.publicId,
      orderId: "src-1",
      txHash: "0xsrc",
      blockNumber: 1,
      timelock: 10_000
    });

    const transitions = await orders.getTransitions(order.publicId);
    const lastTimestamp = transitions[transitions.length - 1]!.timestamp;
    const res = await request(app)
      .get(`/api/orders/${order.publicId}/durations`)
      .query({ referenceTimestamp: String(lastTimestamp + 45) })
      .expect(200);

    expect(res.body.orderId).toBe(order.publicId);
    expect(res.body.currentState).toBe("src_locked");
    expect(res.body.currentStateAgeSeconds).toBe(45);
    expect(res.body.completedIntervals).toHaveLength(1);
    expect(res.body.gaps).toEqual([]);
    expect(Object.keys(res.body).sort()).toEqual([
      "completedIntervals",
      "currentState",
      "currentStateAgeSeconds",
      "currentStateEnteredAt",
      "gaps",
      "orderId",
      "referenceTimestamp"
    ]);
    expect(JSON.stringify(res.body)).not.toContain("preimage");
  });

  it("returns 404 for a missing order", async () => {
    const db = await freshDb();
    const orders = buildOrderService(db);
    const app = buildApp(orders);

    const res = await request(app).get("/api/orders/missing/durations").expect(404);
    expect(res.body).toEqual({ error: "not_found" });
  });

  it("rejects an invalid reference timestamp", async () => {
    const db = await freshDb();
    const orders = buildOrderService(db);
    const app = buildApp(orders);

    const res = await request(app)
      .get("/api/orders/any/durations")
      .query({ referenceTimestamp: "-5" })
      .expect(400);
    expect(res.body.error).toBe("invalid_reference_timestamp");
  });
});
