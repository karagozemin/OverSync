import { decodeEventLog, type Hex } from "viem";
import {
  buildExplorerLinkBundle,
  type ExplorerNetwork,
  type ExplorerLink,
} from "@oversync/sdk";
import type { ReceiptAmountSide } from "./receiptAmountComparison";

/**
 * ABI fragments for the two HTLC versions OverSync currently supports.
 *
 * v1 `MainnetHTLC.OrderCreated` keys the order by a bytes32 hash, while
 * v2 `HTLCEscrow.OrderCreated` uses a monotonic uint256 id. We try both
 * decodes so a single helper works regardless of which contract the
 * relayer happens to deploy ETH into.
 */
const V1_HTLC_ABI = [
  {
    type: "event",
    name: "OrderCreated",
    inputs: [
      { name: "orderId", type: "bytes32", indexed: true },
      { name: "sender", type: "address", indexed: true },
      { name: "beneficiary", type: "address", indexed: true },
      { name: "token", type: "address", indexed: false },
      { name: "amount", type: "uint256", indexed: false },
      { name: "hashLock", type: "bytes32", indexed: false },
      { name: "timelock", type: "uint256", indexed: false },
    ],
  },
] as const;

const V2_HTLC_ABI = [
  {
    type: "event",
    name: "OrderCreated",
    inputs: [
      { name: "orderId", type: "uint256", indexed: true },
      { name: "sender", type: "address", indexed: true },
      { name: "beneficiary", type: "address", indexed: true },
      { name: "token", type: "address", indexed: false },
      { name: "amount", type: "uint256", indexed: false },
      { name: "safetyDeposit", type: "uint256", indexed: false },
      { name: "hashlock", type: "bytes32", indexed: false },
      { name: "timelock", type: "uint64", indexed: false },
    ],
  },
] as const;

export interface ParsedHtlcOrder {
  contractMode: "v1-mainnet-htlc" | "v2-escrow";
  contractAddress: string;
  /** Decimal string for v2 (uint256) or 0x-prefixed bytes32 hex for v1. */
  orderId: string;
  amountWei: string;
  timelockUnixSeconds: number;
}

interface RawLog {
  address: string;
  topics: string[];
  data: string;
}

function toLogInput(log: RawLog) {
  return {
    address: log.address as `0x${string}`,
    topics: log.topics as [Hex, ...Hex[]],
    data: log.data as Hex,
  };
}

// ─── Read-only receipt data for completed/refunded swaps ──────────────────────

export interface ReceiptExplorerLink {
  label: string;
  url: string;
  hash: string;
}

export interface HtlcReceiptData {
  orderId: string;
  sourceChain: string;
  destinationChain: string;
  lockTx: ReceiptExplorerLink | null;
  claimTx: ReceiptExplorerLink | null;
  refundTx: ReceiptExplorerLink | null;
  finalState: 'completed' | 'refunded' | 'failed';
  timelockSummary: string;
  nonCustodialExplanation: string;
  direction: 'eth-to-xlm' | 'xlm-to-eth';
  amount: string;
  fromToken: string;
  toToken: string;
  estimatedAmount: string;
  /** Optional saved destination estimate scoped to order, asset and network. */
  savedEstimate?: ReceiptAmountSide | null;
  /** Optional recorded destination amount scoped to order, asset and network. */
  recordedAmount?: ReceiptAmountSide | null;
  /** Optional destination network identifier for strict comparison scoping. */
  destinationNetwork?: string;
}

function receiptLink(
  hash: string,
  chain: 'ethereum' | 'stellar',
  network: ExplorerNetwork,
): ReceiptExplorerLink | null {
  const bundle = buildExplorerLinkBundle(network, {
    [chain]: { source: hash },
  });
  const link = bundle.links.find(
    (entry) => entry.chain === chain && entry.leg === 'source',
  );
  if (!link || link.status !== 'available' || !link.url) return null;
  return {
    hash,
    url: link.url,
    label: chain === 'ethereum' ? 'Etherscan' : 'Stellar Expert',
  };
}

function receiptLinkForLeg(
  link: ExplorerLink | undefined,
): ReceiptExplorerLink | null {
  if (!link || link.status !== 'available' || !link.url || !link.reference) {
    return null;
  }
  return {
    hash: link.reference,
    url: link.url,
    label: link.chain === 'ethereum' ? 'Etherscan' : 'Stellar Expert',
  };
}

export function buildHtlcReceipt(params: {
  orderId: string;
  direction: 'eth-to-xlm' | 'xlm-to-eth';
  amount: string;
  fromToken: string;
  toToken: string;
  estimatedAmount: string;
  status: 'pending' | 'completed' | 'cancelled' | 'failed';
  ethTxHash?: string;
  stellarTxHash?: string;
  refundTxHash?: string;
  refundNetwork?: 'ethereum' | 'stellar';
  timelockUnixSeconds?: number;
  network?: ExplorerNetwork;
  savedEstimate?: ReceiptAmountSide | null;
  recordedAmount?: ReceiptAmountSide | null;
  destinationNetwork?: string;
}): HtlcReceiptData {
  const isEthToXlm = params.direction === 'eth-to-xlm';
  const network = params.network ?? 'testnet';
  const sourceChain = isEthToXlm
    ? (network === 'testnet' ? 'Ethereum Sepolia' : 'Ethereum Mainnet')
    : (network === 'testnet' ? 'Stellar Testnet' : 'Stellar Public');
  const destChain = isEthToXlm
    ? (network === 'testnet' ? 'Stellar Testnet' : 'Stellar Public')
    : (network === 'testnet' ? 'Ethereum Sepolia' : 'Ethereum Mainnet');

  const bundle = buildExplorerLinkBundle(network, {
    ethereum: isEthToXlm
      ? { source: params.ethTxHash }
      : { destination: params.ethTxHash },
    stellar: isEthToXlm
      ? { destination: params.stellarTxHash }
      : { source: params.stellarTxHash },
  });
  const lockLink = bundle.links.find(
    (link) =>
      link.leg === 'source' &&
      link.chain === (isEthToXlm ? 'ethereum' : 'stellar'),
  );
  const claimLink = bundle.links.find(
    (link) =>
      link.leg === 'destination' &&
      link.chain === (isEthToXlm ? 'stellar' : 'ethereum'),
  );

  const finalState: HtlcReceiptData['finalState'] =
    params.status === 'completed' ? 'completed'
    : params.status === 'pending' ? 'failed'
    : params.refundTxHash ? 'refunded'
    : 'failed';

  const refundLink: ReceiptExplorerLink | null =
    params.refundTxHash
      ? (() => {
          const rn = params.refundNetwork ?? (params.refundTxHash.startsWith('0x') ? 'ethereum' : 'stellar');
          return receiptLink(params.refundTxHash, rn, network);
        })()
      : null;

  const timelockSummary = isEthToXlm
    ? `ETH locked under 24h timelock on Ethereum — XLM locked under 12h timelock on Stellar`
    : `XLM locked under 12h timelock on Stellar — ETH locked under 24h timelock on Ethereum`;

  const nonCustodialExplanation =
    `Funds were locked in on-chain HTLC contracts (SHA-256 hashlock + timelock) on both Ethereum and Stellar. ` +
    `No intermediary, relayer, or coordinator ever controlled your assets. ` +
    `Settlement required a SHA-256 preimage reveal; if the swap failed, each leg refunded to your address ` +
    `permissionlessly. There was no state in which your funds were stranded under operator control.`;

  return {
    orderId: params.orderId,
    sourceChain,
    destinationChain: destChain,
    lockTx: receiptLinkForLeg(lockLink),
    claimTx: receiptLinkForLeg(claimLink),
    refundTx: refundLink,
    finalState,
    timelockSummary,
    nonCustodialExplanation,
    direction: params.direction,
    amount: params.amount,
    fromToken: params.fromToken,
    toToken: params.toToken,
    estimatedAmount: params.estimatedAmount,
    ...(params.savedEstimate !== undefined ? { savedEstimate: params.savedEstimate } : {}),
    ...(params.recordedAmount !== undefined ? { recordedAmount: params.recordedAmount } : {}),
    ...(params.destinationNetwork !== undefined
      ? { destinationNetwork: params.destinationNetwork }
      : {}),
  };
}

export function parseHtlcReceipt(logs: RawLog[] | undefined | null): ParsedHtlcOrder | null {
  if (!logs || logs.length === 0) return null;

  for (const raw of logs) {
    if (!raw?.topics?.length || !raw.data) continue;
    const input = toLogInput(raw);

    // v2 first — it's the active deployment for testnet today and the
    // forward-looking format for mainnet at v2 launch.
    try {
      const decoded = decodeEventLog({ abi: V2_HTLC_ABI, ...input });
      if (decoded.eventName === "OrderCreated") {
        const args = decoded.args as {
          orderId: bigint;
          amount: bigint;
          timelock: bigint;
        };
        return {
          contractMode: "v2-escrow",
          contractAddress: raw.address,
          orderId: args.orderId.toString(),
          amountWei: args.amount.toString(),
          timelockUnixSeconds: Number(args.timelock),
        };
      }
    } catch {
      // fall through to v1
    }

    try {
      const decoded = decodeEventLog({ abi: V1_HTLC_ABI, ...input });
      if (decoded.eventName === "OrderCreated") {
        const args = decoded.args as {
          orderId: `0x${string}`;
          amount: bigint;
          timelock: bigint;
        };
        return {
          contractMode: "v1-mainnet-htlc",
          contractAddress: raw.address,
          orderId: args.orderId,
          amountWei: args.amount.toString(),
          timelockUnixSeconds: Number(args.timelock),
        };
      }
    } catch {
      // not an HTLC OrderCreated log; keep scanning
    }
  }

  return null;
}
