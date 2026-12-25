import { describe, expect, it } from "vitest";
import pino from "pino";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { openDatabase } from "../src/persistence/db.js";
import { OrdersRepository } from "../src/persistence/orders-repo.js";
import {
  OrderService,
  OrderValidationError,
  StaleOrderEventError
} from "../src/services/order-service.js";
import { ORDER_FAILURE_CODES } from "../src/state-machine/order-machine.js";

const log = pino({ level: "silent" });
const ETH_ADDR = "0x1111111111111111111111111111111111111111";
const STELLAR_ADDR = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB422";
const PREIMAGE = "0x" + "d".repeat(64);

async function makeService(): Promise<OrderService> {
  const dir = mkdtempSync(resolve(tmpdir(), "oversync-safety-test-"));
  const db = await openDatabase(`file:${dir}/test.db`);
  return new OrderService(new OrdersRepository(db), log);
}

function validAnnounce(hashlock = "0x" + "a".repeat(64)) {
  return {
    direction: "eth_to_xlm" as const,
    hashlock,
    srcChain: "ethereum" as const,
    srcAddress: ETH_ADDR,
    srcAsset: "native",
    srcAmount: "100",
    srcSafetyDeposit: "10",
    dstChain: "stellar" as const,
    dstAddress: STELLAR_ADDR,
    dstAsset: "native",
    dstAmount: "100"
  };
}

async function completeOrder(orders: OrderService, hashlock: string) {
  const order = await orders.announce(validAnnounce(hashlock));
  await orders.recordSrcLock({
    publicId: order.publicId,
    orderId: "src-1",
    txHash: "0xsrc",
    blockNumber: 1,
    timelock: 10_000
  });
  await orders.recordDstLock({
    publicId: order.publicId,
    orderId: "dst-1",
    txHash: "0xdst",
    blockNumber: 2,
    timelock: 9_000,
    resolver: null
  });
  await orders.recordSecret(order.publicId, PREIMAGE, "0xsecret");
  await orders.recordClaim({ publicId: order.publicId, txHash: "0xclaim" });
  return order;
}

describe("OrderService announce validation and replay safety", () => {
  it("rejects a direction that does not match its chain pair without creating an order", async () => {
    const orders = await makeService();

    await expect(orders.announce({
      ...validAnnounce(),
      srcChain: "stellar",
      dstChain: "ethereum"
    })).rejects.toBeInstanceOf(OrderValidationError);

    expect((await orders.getOrderMetrics()).totalOrders).toBe(0);
  });

  it("rejects invalid source and destination addresses without creating an order", async () => {
    const orders = await makeService();

    await expect(orders.announce({
      ...validAnnounce("0x" + "b".repeat(64)),
      srcAddress: "0x1234"
    })).rejects.toThrow(/valid Ethereum address/);

    await expect(orders.announce({
      ...validAnnounce("0x" + "c".repeat(64)),
      dstAddress: "not-a-stellar-account"
    })).rejects.toThrow(/valid Stellar account/);

    expect((await orders.getOrderMetrics()).totalOrders).toBe(0);
  });

  it("normalises the hashlock casing so the same hashlock cannot create a second order", async () => {
    const orders = await makeService();
    const lower = "0x" + "ab".repeat(32);
    const upper = "0x" + "AB".repeat(32);

    const first = await orders.announce(validAnnounce(lower));

    await expect(orders.announce(validAnnounce(upper))).rejects.toThrow(/already exists/);

    expect((await orders.get(first.publicId))?.hashlock).toBe(lower);
    expect((await orders.getOrderMetrics()).totalOrders).toBe(1);
  });

  it("does not create an extra order or transition when a settled claim is replayed", async () => {
    const orders = await makeService();
    const hashlock = "0x" + "e".repeat(64);
    const order = await completeOrder(orders, hashlock);
    const transitionsBefore = await orders.getTransitions(order.publicId);

    await expect(
      orders.recordClaim({ publicId: order.publicId, txHash: "0xclaim-replay" })
    ).resolves.toBeUndefined();

    expect((await orders.get(order.publicId))?.status).toBe("completed");
    expect(await orders.getTransitions(order.publicId)).toHaveLength(transitionsBefore.length);
    expect((await orders.getOrderMetrics()).totalOrders).toBe(1);
    expect((await orders.getOrderMetrics()).completedOrders).toBe(1);

    const rejected = await orders.getRejectedTransitions(order.publicId);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toMatchObject({
      code: ORDER_FAILURE_CODES.REPEATED_STEP,
      txHash: "0xclaim-replay"
    });

    await expect(orders.announce(validAnnounce(hashlock))).rejects.toThrow(/already exists/);
    expect((await orders.getOrderMetrics()).totalOrders).toBe(1);
  });

  it("refuses a conflicting secret replay after settlement without changing state", async () => {
    const orders = await makeService();
    const order = await completeOrder(orders, "0x" + "f".repeat(64));

    await expect(
      orders.recordSecret(order.publicId, "0x" + "1".repeat(64), "0xafter")
    ).rejects.toBeInstanceOf(StaleOrderEventError);

    expect((await orders.get(order.publicId))?.status).toBe("completed");
    expect((await orders.getOrderMetrics()).totalOrders).toBe(1);
  });
});
