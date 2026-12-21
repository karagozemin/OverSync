import type { PreflightCheckResult } from "./preflight.js";

/**
 * Machine-readable preflight report (schema version 1).
 *
 * The projection deliberately omits each check's `detail` and raw
 * `guidance`: details can contain derived addresses and guidance can embed
 * provider error messages. Remediation hints below are static, safe text
 * keyed by the stable check ID. Skipped checks stay distinct from failures;
 * the exit code is 1 when any check failed and 0 otherwise (including when
 * checks were skipped), matching the human-readable command.
 */
export const PREFLIGHT_REPORT_VERSION = 1;

const CHECK_IDS: Record<string, string> = {
  "EVM and Soroban networks agree with configured network": "network-agreement",
  "Ethereum Resolver Address parses correctly": "ethereum-resolver-address",
  "Ethereum Registry contract address is configured": "ethereum-registry-address",
  "Ethereum network matches expected network configuration": "ethereum-network",
  "Ethereum stake threshold can be read": "ethereum-stake-threshold",
  "Ethereum resolver status can be queried": "ethereum-resolver-status",
  "Stellar Resolver Address parses correctly": "stellar-resolver-address",
  "Stellar Registry contract address is configured": "stellar-registry-address",
  "Stellar network matches expected network configuration": "stellar-network",
  "Stellar stake threshold can be read": "stellar-stake-threshold",
  "Stellar resolver status can be queried": "stellar-resolver-status",
};

const REMEDIATION: Record<string, string> = {
  "network-agreement":
    "Ensure both RPC endpoints target the same network (testnet or mainnet) as NETWORK_MODE.",
  "ethereum-resolver-address":
    "Configure RESOLVER_ETH_PRIVATE_KEY with a valid 0x-prefixed 32-byte hex private key.",
  "ethereum-registry-address":
    "Configure ETH_RESOLVER_REGISTRY_TESTNET with a valid 0x-prefixed 20-byte address.",
  "ethereum-network":
    "Configure RPC_URL for the expected Ethereum network and verify RPC reachability.",
  "ethereum-stake-threshold":
    "Configure ETH_RESOLVER_REGISTRY_TESTNET and a reachable Ethereum RPC_URL, and verify the registry deployment.",
  "ethereum-resolver-status":
    "Configure RESOLVER_ETH_PRIVATE_KEY and the registry, register the resolver if needed, and verify RPC reachability.",
  "stellar-resolver-address":
    "Configure RESOLVER_STELLAR_SECRET with a valid Stellar secret seed (starts with 'S', 56 chars).",
  "stellar-registry-address":
    "Configure SOROBAN_RESOLVER_REGISTRY_TESTNET with a valid Stellar contract ID (starts with 'C', 56 chars).",
  "stellar-network":
    "Configure SOROBAN_RPC_URL and the network passphrase for the expected Stellar network, and verify RPC reachability.",
  "stellar-stake-threshold":
    "Configure SOROBAN_RESOLVER_REGISTRY_TESTNET and a reachable SOROBAN_RPC_URL, and verify the registry deployment.",
  "stellar-resolver-status":
    "Configure RESOLVER_STELLAR_SECRET and the registry, register the resolver if needed, and verify RPC reachability.",
};

export interface PreflightReportCheck {
  id: string;
  name: string;
  status: "pass" | "fail" | "skipped";
  remediation?: string;
}

export interface PreflightReport {
  version: typeof PREFLIGHT_REPORT_VERSION;
  command: "preflight";
  ok: boolean;
  exitCode: 0 | 1;
  summary: { total: number; passed: number; failed: number; skipped: number };
  checks: PreflightReportCheck[];
}

function slugify(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "unknown-check";
}

export function buildPreflightReport(results: readonly PreflightCheckResult[]): PreflightReport {
  const checks = results.map((result) => {
    const id = CHECK_IDS[result.name] ?? slugify(result.name);
    const status = result.status.toLowerCase() as PreflightReportCheck["status"];
    const check: PreflightReportCheck = { id, name: result.name, status };
    if (status !== "pass") {
      check.remediation = REMEDIATION[id] ?? "Review this check in the human-readable preflight output.";
    }
    return check;
  });
  const failed = checks.filter((c) => c.status === "fail").length;
  return {
    version: PREFLIGHT_REPORT_VERSION,
    command: "preflight",
    ok: failed === 0,
    exitCode: failed === 0 ? 0 : 1,
    summary: {
      total: checks.length,
      passed: checks.filter((c) => c.status === "pass").length,
      failed,
      skipped: checks.filter((c) => c.status === "skipped").length,
    },
    checks,
  };
}

/** Print exactly one JSON document; returns the documented exit code. */
export function printPreflightJson(
  results: readonly PreflightCheckResult[],
  write: (text: string) => void = (text) => process.stdout.write(text),
): number {
  const report = buildPreflightReport(results);
  write(`${JSON.stringify(report)}\n`);
  return report.exitCode;
}
