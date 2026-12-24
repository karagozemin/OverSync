import { decodeEventLog, type Hex } from "viem";
import {
  buildPublicTransferReceipt,
  type PublicTransferReceipt,
  type ReceiptReferenceKind,
} from "@oversync/sdk/receipts";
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
  finalState: 'pending' | 'completed' | 'refunded' | 'failed';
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
  networkMode: 'testnet' | 'mainnet';
  ethTxHash: string | null;
  stellarTxHash: string | null;
  refundTxHash: string | null;
  refundNetwork: 'ethereum' | 'stellar' | null;
  generatedAt: string | null;
  /** Typed, public-only projection rendered by the receipt card. */
  publicReceipt: PublicTransferReceipt;
}

function toExplorerLink(
  publicReceipt: PublicTransferReceipt,
  kind: ReceiptReferenceKind,
): ReceiptExplorerLink | null {
  const reference = publicReceipt.references.find((entry) => entry.kind === kind);
  if (!reference || reference.status !== 'confirmed' || !reference.hash || !reference.explorerUrl) {
    return null;
  }
  return {
    label: reference.explorerLabel,
    url: reference.explorerUrl,
    hash: reference.hash,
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
  networkMode?: 'testnet' | 'mainnet';
  ethTxHash?: string;
  stellarTxHash?: string;
  refundTxHash?: string;
  refundNetwork?: 'ethereum' | 'stellar';
  timelockUnixSeconds?: number;
  generatedAt?: string | number | Date | null;
  savedEstimate?: ReceiptAmountSide | null;
  recordedAmount?: ReceiptAmountSide | null;
  destinationNetwork?: string;
}): HtlcReceiptData {
  const networkMode = params.networkMode ?? 'testnet';
  const publicReceipt = buildPublicTransferReceipt({
    orderId: params.orderId,
    direction: params.direction,
    status: params.status,
    amount: params.amount,
    fromToken: params.fromToken,
    toToken: params.toToken,
    estimatedAmount: params.estimatedAmount,
    networkMode,
    ethTxHash: params.ethTxHash ?? null,
    stellarTxHash: params.stellarTxHash ?? null,
    refundTxHash: params.refundTxHash ?? null,
    refundNetwork: params.refundNetwork ?? null,
    generatedAt: params.generatedAt ?? null,
  });

  return {
    orderId: publicReceipt.orderId ?? '',
    sourceChain: publicReceipt.network.sourceLabel,
    destinationChain: publicReceipt.network.destinationLabel,
    lockTx: toExplorerLink(publicReceipt, 'lock'),
    claimTx: toExplorerLink(publicReceipt, 'claim'),
    refundTx: toExplorerLink(publicReceipt, 'refund'),
    finalState: publicReceipt.status,
    timelockSummary: publicReceipt.timelockSummary,
    nonCustodialExplanation: publicReceipt.nonCustodialExplanation,
    direction: params.direction,
    amount: publicReceipt.source.amount.value,
    fromToken: publicReceipt.source.token,
    toToken: publicReceipt.destination.token,
    estimatedAmount: publicReceipt.destination.amount.value,
    networkMode,
    ethTxHash: params.ethTxHash ?? null,
    stellarTxHash: params.stellarTxHash ?? null,
    refundTxHash: params.refundTxHash ?? null,
    refundNetwork: params.refundNetwork ?? null,
    generatedAt: publicReceipt.generatedAt,
    ...(params.savedEstimate !== undefined ? { savedEstimate: params.savedEstimate } : {}),
    ...(params.recordedAmount !== undefined ? { recordedAmount: params.recordedAmount } : {}),
    ...(params.destinationNetwork !== undefined
      ? { destinationNetwork: params.destinationNetwork }
      : {}),
    publicReceipt,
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
