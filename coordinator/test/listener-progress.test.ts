import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import pino from "pino";
import type { CoordinatorConfig } from "../src/config.js";
import type { OrderService } from "../src/services/order-service.js";
import type { ChainEventProcessor } from "../src/services/chain-events.js";
import { registry } from "../src/metrics.js";
import { ListenerProgress } from "../src/listeners/listener-progress.js";
import { EthereumListener } from "../src/listeners/ethereum-listener.js";
import { SorobanListener } from "../src/listeners/soroban-listener.js";

const mocks = vi.hoisted(() => ({
  ethereum: {
    getBlockNumber: vi.fn(),
    getLogs: vi.fn(),
    watchEvent: vi.fn()
  },
  soroban: {
    getLatestLedger: vi.fn(),
    getEvents: vi.fn()
  }
}));

vi.mock("viem", async (importOriginal) => ({
  ...(await importOriginal<typeof import("viem")>()),
  createPublicClient: () => mocks.ethereum
}));
vi.mock("../src/soroban-rpc.js", () => ({
  createSorobanRpcClient: () => mocks.soroban
}));

const log = pino({ level: "silent" });
const orders = {} as OrderService;
const config = {
  ethereum: {
    chainId: 11155111,
    rpcUrl: "https://ethereum.invalid",
    htlcEscrow: "0x1111111111111111111111111111111111111111"
  },
  soroban: {
    rpcUrl: "https://soroban.invalid",
    networkPassphrase: "Test SDF Network ; September 2015",
    htlcContract: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4"
  },
  maxRpcResponseBytes: 1024,
  pollIntervalMs: 10_000
} as unknown as CoordinatorConfig;

function store(saved: number | null, fail = false) {
  return {
    resume: vi.fn().mockResolvedValue(saved === null ? null : { position: saved, cursor: null }),
    advance: fail
      ? vi.fn().mockRejectedValue(new Error("store unavailable"))
      : vi.fn().mockResolvedValue(undefined),
    processBatch: fail
      ? vi.fn().mockRejectedValue(new Error("store unavailable"))
      : vi.fn().mockResolvedValue({ applied: 0, duplicates: 0, ignored: 0 })
  };
}

async function sample(name: string, chain: "ethereum" | "soroban") {
  const body = await registry.metrics();
  const match = body.match(new RegExp(`^${name}\\{chain="${chain}"\\} ([^\\n]+)$`, "m"));
  return match ? Number(match[1]) : undefined;
}

async function flush() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.ethereum.getLogs.mockResolvedValue([]);
  mocks.ethereum.watchEvent.mockReturnValue(() => {});
  mocks.soroban.getEvents.mockResolvedValue({ events: [], cursor: "next" });
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("listener progress", () => {
  it("keeps unavailable values absent and clamps a head below the saved position", async () => {
    const ethereum = new ListenerProgress("ethereum");
    const soroban = new ListenerProgress("soroban");
    expect(await sample("coordinator_listener_lag", "ethereum")).toBeUndefined();
    ethereum.resume(120);
    expect(await sample("coordinator_listener_lag", "ethereum")).toBeUndefined();
    ethereum.observeHead(100);
    expect(await sample("coordinator_listener_lag", "ethereum")).toBe(0);
    expect(await sample("coordinator_listener_checkpoint_position", "ethereum")).toBe(120);
    expect(await sample("coordinator_listener_lag", "soroban")).toBeUndefined();
    expect(
      await sample("coordinator_listener_last_checkpoint_timestamp_seconds", "ethereum")
    ).toBeUndefined();
    soroban.observeHead(130);
    soroban.checkpoint(125);
    expect(await sample("coordinator_listener_lag", "soroban")).toBe(5);
  });

  it("checkpoints Ethereum startup at the observed head without extra RPCs", async () => {
    mocks.ethereum.getBlockNumber.mockResolvedValue(105n);
    const events = store(null);
    const listener = new EthereumListener(
      config,
      orders,
      log,
      events as unknown as ChainEventProcessor
    );
    await listener.start();
    listener.stop();
    expect(mocks.ethereum.getBlockNumber).toHaveBeenCalledTimes(1);
    expect(mocks.ethereum.getLogs).not.toHaveBeenCalled();
    expect(events.advance).toHaveBeenCalledWith("ethereum", "ethereum:11155111", 105);
    expect(await sample("coordinator_listener_observed_head", "ethereum")).toBe(105);
    expect(await sample("coordinator_listener_checkpoint_position", "ethereum")).toBe(105);
    expect(await sample("coordinator_listener_lag", "ethereum")).toBe(0);
    expect(await sample("coordinator_listener_last_checkpoint_timestamp_seconds", "ethereum")).toBe(
      1_767_225_600
    );
  });

  it("reports Ethereum catch-up only after the empty batch succeeds", async () => {
    mocks.ethereum.getBlockNumber.mockResolvedValue(105n);
    const events = store(100);
    const listener = new EthereumListener(
      config,
      orders,
      log,
      events as unknown as ChainEventProcessor
    );
    await listener.start();
    listener.stop();
    expect(mocks.ethereum.getBlockNumber).toHaveBeenCalledTimes(1);
    expect(mocks.ethereum.getLogs).toHaveBeenCalledTimes(3);
    expect(events.processBatch).toHaveBeenCalledWith("ethereum:11155111", "ethereum", [], 105);
    expect(await sample("coordinator_listener_lag", "ethereum")).toBe(0);
    expect(
      await sample("coordinator_listener_last_checkpoint_timestamp_seconds", "ethereum")
    ).toBeDefined();
  });

  it("keeps the saved Ethereum position when catch-up fails or the head is behind", async () => {
    mocks.ethereum.getBlockNumber.mockResolvedValueOnce(105n).mockResolvedValueOnce(100n);
    const failed = store(100, true);
    await expect(
      new EthereumListener(config, orders, log, failed as unknown as ChainEventProcessor).start()
    ).rejects.toThrow("store unavailable");
    expect(await sample("coordinator_listener_checkpoint_position", "ethereum")).toBe(100);
    expect(await sample("coordinator_listener_lag", "ethereum")).toBe(5);
    expect(
      await sample("coordinator_listener_last_checkpoint_timestamp_seconds", "ethereum")
    ).toBeUndefined();
    const behind = store(120);
    const listener = new EthereumListener(
      config,
      orders,
      log,
      behind as unknown as ChainEventProcessor
    );
    await listener.start();
    listener.stop();
    expect(behind.processBatch).not.toHaveBeenCalled();
    expect(await sample("coordinator_listener_lag", "ethereum")).toBe(0);
    expect(
      await sample("coordinator_listener_last_checkpoint_timestamp_seconds", "ethereum")
    ).toBeUndefined();
    expect(mocks.ethereum.getBlockNumber).toHaveBeenCalledTimes(2);
    expect(mocks.ethereum.getLogs).toHaveBeenCalledTimes(3);
  });

  it("reports Soroban empty-scan progress after a successful cursor write", async () => {
    mocks.soroban.getLatestLedger.mockResolvedValue({ sequence: 105 });
    const events = store(100);
    const listener = new SorobanListener(
      config,
      orders,
      log,
      events as unknown as ChainEventProcessor
    );
    await listener.start();
    await flush();
    listener.stop();
    expect(mocks.soroban.getLatestLedger).toHaveBeenCalledTimes(1);
    expect(mocks.soroban.getEvents).toHaveBeenCalledTimes(1);
    expect(events.advance).toHaveBeenCalledWith(
      "soroban",
      config.soroban.networkPassphrase,
      105,
      "next"
    );
    expect(await sample("coordinator_listener_lag", "soroban")).toBe(0);
    expect(
      await sample("coordinator_listener_last_checkpoint_timestamp_seconds", "soroban")
    ).toBeDefined();
  });

  it("does not advance Soroban metrics after a failed checkpoint", async () => {
    mocks.soroban.getLatestLedger.mockResolvedValue({ sequence: 105 });
    const events = store(100, true);
    const listener = new SorobanListener(
      config,
      orders,
      log,
      events as unknown as ChainEventProcessor
    );
    await listener.start();
    await flush();
    listener.stop();
    expect(mocks.soroban.getLatestLedger).toHaveBeenCalledTimes(1);
    expect(mocks.soroban.getEvents).toHaveBeenCalledTimes(1);
    expect(await sample("coordinator_listener_checkpoint_position", "soroban")).toBe(100);
    expect(await sample("coordinator_listener_lag", "soroban")).toBe(5);
    expect(
      await sample("coordinator_listener_last_checkpoint_timestamp_seconds", "soroban")
    ).toBeUndefined();
  });
});
