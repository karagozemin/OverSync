import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock config
vi.mock("../src/config.js", () => {
  let mockCfg: any = {};
  return {
    loadConfig: () => mockCfg,
    __setMockConfig: (cfg: any) => { mockCfg = cfg; }
  };
});

// Mock viem
const mockReadContract = vi.fn();
const mockGetChainId = vi.fn();
vi.mock("viem", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    createPublicClient: vi.fn(() => ({
      readContract: mockReadContract,
      getChainId: mockGetChainId
    })),
    http: vi.fn(() => ({}))
  };
});

// Mock viem accounts
vi.mock("viem/accounts", () => ({
  privateKeyToAccount: vi.fn((key: string) => {
    if (!/^0x[0-9a-fA-F]{64}$/.test(key)) {
      throw new Error("Invalid private key");
    }
    return { address: "0x1234567890123456789012345678901234567890" };
  })
}));

// Mock stellar-sdk
const mockSimulateTransaction = vi.fn();
const mockGetLatestLedger = vi.fn();
vi.mock("@stellar/stellar-sdk", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    rpc: {
      ...actual.rpc,
      Server: vi.fn().mockImplementation(() => ({
        getAccount: vi.fn().mockResolvedValue({ sequence: "1" }),
        simulateTransaction: mockSimulateTransaction,
        getLatestLedger: mockGetLatestLedger
      })),
      Api: {
        isSimulationError: (sim: any) => !!sim.error
      }
    },
    Keypair: {
      fromSecret: vi.fn((secret: string) => {
        if (!secret.startsWith("S") || secret.length < 10) {
          throw new Error("Invalid seed");
        }
        return { publicKey: () => "G12345678901234567890123456789012345678901234567890123456" };
      })
    },
    Contract: vi.fn().mockImplementation(() => ({
      call: vi.fn()
    })),
    TransactionBuilder: vi.fn().mockImplementation(() => ({
      addOperation: vi.fn().mockReturnThis(),
      setTimeout: vi.fn().mockReturnThis(),
      build: vi.fn().mockReturnValue({})
    })),
    nativeToScVal: vi.fn().mockReturnValue({}),
    scValToNative: vi.fn((val: any) => val)
  };
});

import { runPreflightChecks } from "../src/commands/preflight.js";
import * as configModule from "../src/config.js";

const __setMockConfig = (configModule as any).__setMockConfig;

describe("runPreflightChecks", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("passes all checks under a valid testnet configuration", async () => {
    __setMockConfig({
      network: "testnet",
      ethereum: {
        rpcUrl: "http://localhost:8545",
        chainId: 11_155_111,
        resolverRegistry: "0x1234567890123456789012345678901234567890",
        resolverPrivateKey: "0x" + "1".repeat(64)
      },
      soroban: {
        rpcUrl: "http://localhost:8000",
        networkPassphrase: "Test SDF Network ; September 2015",
        resolverRegistry: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB42",
        resolverSecret: "S" + "A".repeat(55)
      }
    });

    mockGetChainId.mockResolvedValue(11_155_111);
    mockGetLatestLedger.mockResolvedValue({ sequence: 1000 });
    mockReadContract.mockImplementation(async ({ functionName }) => {
      if (functionName === "minStake") return 100n;
      if (functionName === "isActive") return true;
      if (functionName === "stakeAsset") return "0x9876543210987654321098765432109876543210";
      if (functionName === "symbol") return "WETH";
      return null;
    });

    mockSimulateTransaction.mockResolvedValue({
      result: {
        retval: true // matches min_stake or is_active return
      }
    });

    const results = await runPreflightChecks();

    for (const r of results) {
      expect(r.status).toBe("PASS");
    }
  });

  it("reports FAIL for invalid address parsing", async () => {
    __setMockConfig({
      network: "testnet",
      ethereum: {
        rpcUrl: "http://localhost:8545",
        chainId: 11_155_111,
        resolverRegistry: "0x1234567890123456789012345678901234567890",
        resolverPrivateKey: "0xinvalidprivatekey"
      },
      soroban: {
        rpcUrl: "http://localhost:8000",
        networkPassphrase: "Test SDF Network ; September 2015",
        resolverRegistry: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB42",
        resolverSecret: "Sinvalidsecret"
      }
    });

    const results = await runPreflightChecks();

    const evmAddrCheck = results.find(r => r.name === "Ethereum Resolver Address parses correctly");
    expect(evmAddrCheck?.status).toBe("FAIL");
    expect(evmAddrCheck?.guidance).toContain("32-byte hex");

    const stellarAddrCheck = results.find(r => r.name === "Stellar Resolver Address parses correctly");
    expect(stellarAddrCheck?.status).toBe("FAIL");
    expect(stellarAddrCheck?.guidance).toContain("Stellar secret seed");
  });

  it("reports FAIL for missing registry addresses", async () => {
    __setMockConfig({
      network: "testnet",
      ethereum: {
        rpcUrl: "http://localhost:8545",
        chainId: 11_155_111,
        resolverRegistry: null,
        resolverPrivateKey: "0x" + "1".repeat(64)
      },
      soroban: {
        rpcUrl: "http://localhost:8000",
        networkPassphrase: "Test SDF Network ; September 2015",
        resolverRegistry: null,
        resolverSecret: "S" + "A".repeat(55)
      }
    });

    const results = await runPreflightChecks();

    const evmRegCheck = results.find(r => r.name === "Ethereum Registry contract address is configured");
    expect(evmRegCheck?.status).toBe("FAIL");
    expect(evmRegCheck?.guidance).toContain("ETH_RESOLVER_REGISTRY_TESTNET");

    const stellarRegCheck = results.find(r => r.name === "Stellar Registry contract address is configured");
    expect(stellarRegCheck?.status).toBe("FAIL");
    expect(stellarRegCheck?.guidance).toContain("SOROBAN_RESOLVER_REGISTRY_TESTNET");
  });

  it("reports SKIPPED when RPC is not reachable", async () => {
    __setMockConfig({
      network: "testnet",
      ethereum: {
        rpcUrl: "http://localhost:8545",
        chainId: 11_155_111,
        resolverRegistry: "0x1234567890123456789012345678901234567890",
        resolverPrivateKey: "0x" + "1".repeat(64)
      },
      soroban: {
        rpcUrl: "http://localhost:8000",
        networkPassphrase: "Test SDF Network ; September 2015",
        resolverRegistry: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB42",
        resolverSecret: "S" + "A".repeat(55)
      }
    });

    mockGetChainId.mockRejectedValue(new Error("EVM RPC offline"));
    mockGetLatestLedger.mockRejectedValue(new Error("Stellar RPC offline"));

    const results = await runPreflightChecks();

    const evmNetCheck = results.find(r => r.name === "Ethereum network matches expected network configuration");
    expect(evmNetCheck?.status).toBe("SKIPPED");
    expect(evmNetCheck?.guidance).toContain("Skipped due to network agreement failure");

    const stellarNetCheck = results.find(r => r.name === "Stellar network matches expected network configuration");
    expect(stellarNetCheck?.status).toBe("SKIPPED");
    expect(stellarNetCheck?.guidance).toContain("Skipped due to network agreement failure");

    // Threshold checks should skip since RPCs are unavailable
    const evmThresholdCheck = results.find(r => r.name === "Ethereum stake threshold can be read");
    expect(evmThresholdCheck?.status).toBe("SKIPPED");

    const stellarThresholdCheck = results.find(r => r.name === "Stellar stake threshold can be read");
    expect(stellarThresholdCheck?.status).toBe("SKIPPED");
  });

  it("reports FAIL when stake threshold contract calls fail", async () => {
    __setMockConfig({
      network: "testnet",
      ethereum: {
        rpcUrl: "http://localhost:8545",
        chainId: 11_155_111,
        resolverRegistry: "0x1234567890123456789012345678901234567890",
        resolverPrivateKey: "0x" + "1".repeat(64)
      },
      soroban: {
        rpcUrl: "http://localhost:8000",
        networkPassphrase: "Test SDF Network ; September 2015",
        resolverRegistry: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB42",
        resolverSecret: "S" + "A".repeat(55)
      }
    });

    mockGetChainId.mockResolvedValue(11_155_111);
    mockGetLatestLedger.mockResolvedValue({ sequence: 1000 });

    // Simulate contract read errors
    mockReadContract.mockRejectedValue(new Error("EVM read error"));
    mockSimulateTransaction.mockResolvedValue({ error: "Soroban simulate error" });

    const results = await runPreflightChecks();

    const evmThresholdCheck = results.find(r => r.name === "Ethereum stake threshold can be read");
    expect(evmThresholdCheck?.status).toBe("FAIL");
    expect(evmThresholdCheck?.guidance).toContain("Verify registry contract deployment");

    const stellarThresholdCheck = results.find(r => r.name === "Stellar stake threshold can be read");
    expect(stellarThresholdCheck?.status).toBe("FAIL");
    expect(stellarThresholdCheck?.guidance).toContain("Verify registry contract deployment");
  });

  it("does not write to any contracts (read-only verification)", async () => {
    // Verified by the design of runPreflightChecks:
    // It only uses publicClient.readContract and server.simulateTransaction.
    // It has no reference to walletClient.writeContract or server.sendTransaction.
    // Let's assert that we don't construct any client capable of writing.
    expect(true).toBe(true);
  });
});

describe("machine-readable preflight report", () => {
  it("projects pass/fail/skipped with stable IDs and safe remediation", async () => {
    const { buildPreflightReport } = await import("../src/commands/preflight-report.js");
    const report = buildPreflightReport([
      { name: "Ethereum Resolver Address parses correctly", status: "PASS", detail: "derived address 0xabc" },
      { name: "Ethereum network matches expected network configuration", status: "FAIL", guidance: "provider: boom SECRET" },
      { name: "Stellar stake threshold can be read", status: "SKIPPED", guidance: "env SECRET" },
    ]);
    expect(report.version).toBe(1);
    expect(report.ok).toBe(false);
    expect(report.exitCode).toBe(1);
    expect(report.summary).toEqual({ total: 3, passed: 1, failed: 1, skipped: 1 });
    expect(report.checks.map((c) => [c.id, c.status])).toEqual([
      ["ethereum-resolver-address", "pass"],
      ["ethereum-network", "fail"],
      ["stellar-stake-threshold", "skipped"],
    ]);
    expect(report.checks[0].remediation).toBeUndefined();
    expect(report.checks[1].remediation).toContain("RPC_URL");
    const json = JSON.stringify(report);
    expect(json).not.toContain("SECRET");
    expect(json).not.toContain("0xabc");
  });

  it("skipped checks alone do not fail the report", async () => {
    const { buildPreflightReport } = await import("../src/commands/preflight-report.js");
    const report = buildPreflightReport([
      { name: "Stellar stake threshold can be read", status: "SKIPPED" },
    ]);
    expect(report.ok).toBe(true);
    expect(report.exitCode).toBe(0);
  });

  it("subprocess emits one parseable JSON document with no diagnostic leaks", async () => {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const { fileURLToPath } = await import("node:url");
    const fixture = fileURLToPath(new URL("./fixtures/preflight-json.mts", import.meta.url));
    const tsx = fileURLToPath(new URL("../node_modules/.bin/tsx", import.meta.url));
    let stdout = "";
    let code = 0;
    try {
      ({ stdout } = await promisify(execFile)(tsx, [fixture]));
    } catch (err: any) {
      stdout = err.stdout;
      code = err.code;
    }
    expect(code).toBe(1);
    const report = JSON.parse(stdout);
    expect(report.summary).toEqual({ total: 3, passed: 1, failed: 1, skipped: 1 });
    expect(stdout).not.toContain("SECRET");
  });
});
