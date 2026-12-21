/**
 * Public transfer receipts (issue #574).
 *
 * A receipt is a *projection*, not a dump of the order. It contains only the
 * fields a user needs to keep for their own records: confirmed on-chain
 * transaction references, the amount on each leg, and the network those
 * references belong to. Order internals, preimages, addresses, API responses
 * and any other private data never enter this type.
 *
 * Explorer URLs come from `../explorers`, so a receipt always points at a
 * network the SDK actually supports. Missing or malformed references are kept
 * as explicit `missing` entries instead of being silently dropped.
 */

import { formatAtomicToDecimal, parseDecimalToAtomic } from "../amounts/index.js";
import {
  ethereumTxUrl,
  stellarTxUrl,
  type EthereumNetwork,
  type StellarNetwork,
} from "../explorers/index.js";

export type TransferDirection = "eth-to-xlm" | "xlm-to-eth";
export type ReceiptChain = "ethereum" | "stellar";
export type ReceiptNetworkMode = "testnet" | "mainnet";
export type PublicReceiptStatus = "pending" | "completed" | "refunded" | "failed";
export type ReceiptReferenceKind = "lock" | "claim" | "refund";
export type ReceiptReferenceStatus = "confirmed" | "missing";
export type ReceiptReferenceReason =
  | "not_provided"
  | "invalid_hash"
  | "unsupported_network"
  | null;

export interface ReceiptNetworkContext {
  mode: ReceiptNetworkMode;
  ethereumNetwork: EthereumNetwork;
  stellarNetwork: StellarNetwork;
  ethereumLabel: string;
  stellarLabel: string;
  sourceLabel: string;
  destinationLabel: string;
}

export interface ReceiptAmount {
  /** Human-readable decimal amount, or `"Unavailable"` when input was invalid. */
  value: string;
  token: string;
  decimals: number;
  exact: boolean;
}

export interface ReceiptLeg {
  chain: ReceiptChain;
  chainLabel: string;
  token: string;
  amount: ReceiptAmount;
}

export interface ReceiptReference {
  kind: ReceiptReferenceKind;
  /** Human label for the receipt row, e.g. `"Lock"`. */
  label: string;
  chain: ReceiptChain;
  chainLabel: string;
  /** Confirmed transaction hash, or `null` when no usable reference exists. */
  hash: string | null;
  explorerLabel: string;
  explorerUrl: string | null;
  status: ReceiptReferenceStatus;
  reason: ReceiptReferenceReason;
}

export type ReceiptIncompleteField =
  | "order_id"
  | "lock_reference"
  | "claim_reference"
  | "refund_reference"
  | "amount";

export interface ReceiptIncompleteState {
  field: ReceiptIncompleteField;
  message: string;
}

export interface PublicTransferReceipt {
  schemaVersion: 1;
  title: string;
  orderId: string | null;
  status: PublicReceiptStatus;
  statusLabel: string;
  direction: TransferDirection;
  network: ReceiptNetworkContext;
  source: ReceiptLeg;
  destination: ReceiptLeg;
  references: ReceiptReference[];
  incomplete: ReceiptIncompleteState[];
  timelockSummary: string;
  nonCustodialExplanation: string;
  generatedAt: string | null;
}

export interface PublicTransferReceiptInput {
  orderId: string;
  direction: TransferDirection;
  status: "pending" | "completed" | "cancelled" | "failed" | "refunded";
  amount: string;
  fromToken: string;
  toToken: string;
  estimatedAmount: string;
  networkMode: ReceiptNetworkMode;
  ethTxHash?: string | null;
  stellarTxHash?: string | null;
  refundTxHash?: string | null;
  refundNetwork?: ReceiptChain | null;
  fromTokenDecimals?: number;
  toTokenDecimals?: number;
  generatedAt?: string | number | Date | null;
}

const ETH_TX_HASH = /^0x[0-9a-fA-F]{64}$/;
const STELLAR_TX_HASH = /^[0-9a-fA-F]{64}$/;
const PUBLIC_ORDER_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,80}$/;
const STELLAR_SECRET = /^S[A-Z2-7]{55}$/;
const TOKEN_SYMBOL = /^[A-Za-z0-9._-]{1,16}$/;

const NON_CUSTODIAL_EXPLANATION =
  "Funds were locked in on-chain HTLC contracts (SHA-256 hashlock + timelock) on both Ethereum and Stellar. " +
  "No intermediary, relayer, or coordinator ever controlled your assets. " +
  "Settlement required a SHA-256 preimage reveal; if the swap failed, each leg refunded to your address " +
  "permissionlessly. There was no state in which your funds were stranded under operator control.";

const STATUS_LABELS: Record<PublicReceiptStatus, string> = {
  pending: "Pending confirmation",
  completed: "Completed",
  refunded: "Refunded",
  failed: "Failed",
};

function resolveNetwork(mode: ReceiptNetworkMode, direction: TransferDirection): ReceiptNetworkContext {
  const ethereumNetwork: EthereumNetwork = mode === "mainnet" ? "mainnet" : "sepolia";
  const stellarNetwork: StellarNetwork = mode === "mainnet" ? "public" : "testnet";
  const ethereumLabel = mode === "mainnet" ? "Ethereum Mainnet" : "Ethereum Sepolia";
  const stellarLabel = mode === "mainnet" ? "Stellar Mainnet" : "Stellar Testnet";
  const sourceLabel = direction === "eth-to-xlm" ? ethereumLabel : stellarLabel;
  const destinationLabel = direction === "eth-to-xlm" ? stellarLabel : ethereumLabel;

  return {
    mode,
    ethereumNetwork,
    stellarNetwork,
    ethereumLabel,
    stellarLabel,
    sourceLabel,
    destinationLabel,
  };
}

function normalizeOrderId(value: string): string | null {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed) return null;
  if (trimmed.includes("://")) return null;
  if (STELLAR_SECRET.test(trimmed) || /secret|preimage/i.test(trimmed)) return null;
  return PUBLIC_ORDER_ID.test(trimmed) ? trimmed : null;
}

function normalizeHash(chain: ReceiptChain, value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (chain === "ethereum") return ETH_TX_HASH.test(trimmed) ? trimmed : null;
  return STELLAR_TX_HASH.test(trimmed) ? trimmed : null;
}

function publicToken(value: string): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return TOKEN_SYMBOL.test(trimmed) ? trimmed : "TOKEN";
}

function resolveDecimals(
  token: string,
  chain: ReceiptChain,
  override: number | undefined,
): number {
  if (typeof override === "number" && Number.isInteger(override) && override >= 0 && override <= 18) {
    return override;
  }

  switch (token.toUpperCase()) {
    case "ETH":
    case "WETH":
      return 18;
    case "XLM":
      return 7;
    case "USDC":
      return chain === "stellar" ? 7 : 6;
    default:
      return chain === "ethereum" ? 18 : 7;
  }
}

function trimTrailingZeros(value: string): string {
  if (!value.includes(".")) return value;
  return value.replace(/0+$/u, "").replace(/\.$/u, "");
}

function formatAmount(
  raw: string,
  token: string,
  chain: ReceiptChain,
  decimalsOverride: number | undefined,
): ReceiptAmount {
  const decimals = resolveDecimals(token, chain, decimalsOverride);
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) {
    return { value: "Unavailable", token, decimals, exact: false };
  }

  const parsed = parseDecimalToAtomic(trimmed, decimals);
  if (!parsed.ok) {
    return { value: "Unavailable", token, decimals, exact: false };
  }

  return {
    value: trimTrailingZeros(formatAtomicToDecimal(parsed.value, decimals)),
    token,
    decimals,
    exact: true,
  };
}

function resolveStatus(
  status: PublicTransferReceiptInput["status"],
  refundTxHash: string | null | undefined,
): PublicReceiptStatus {
  if (status === "completed") return "completed";
  if (status === "pending") return "pending";
  if (status === "refunded") return "refunded";
  if (status === "cancelled") return refundTxHash ? "refunded" : "failed";
  return "failed";
}

function buildReference(input: {
  kind: ReceiptReferenceKind;
  label: string;
  chain: ReceiptChain;
  rawHash: string | null | undefined;
  network: ReceiptNetworkContext;
}): ReceiptReference {
  const { kind, label, chain, rawHash, network } = input;
  const hash = normalizeHash(chain, rawHash);
  const explorerLabel = chain === "ethereum" ? "Etherscan" : "Stellar Expert";
  const explorerUrl = hash
    ? chain === "ethereum"
      ? ethereumTxUrl(network.ethereumNetwork, hash)
      : stellarTxUrl(network.stellarNetwork, hash)
    : null;
  const chainLabel = chain === "ethereum" ? network.ethereumLabel : network.stellarLabel;

  const reason: ReceiptReferenceReason = hash
    ? explorerUrl
      ? null
      : "unsupported_network"
    : rawHash
      ? "invalid_hash"
      : "not_provided";

  return {
    kind,
    label,
    chain,
    chainLabel,
    hash,
    explorerLabel,
    explorerUrl,
    status: hash && explorerUrl ? "confirmed" : "missing",
    reason,
  };
}

function toIsoTimestamp(value: PublicTransferReceiptInput["generatedAt"]): string | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/**
 * Builds the public receipt projection.
 *
 * Only the fields listed in `PublicTransferReceipt` are read from `input`; any
 * extra properties a caller passes (preimages, notes, API payloads, and so on)
 * are ignored by construction.
 */
export function buildPublicTransferReceipt(
  input: PublicTransferReceiptInput,
): PublicTransferReceipt {
  const network = resolveNetwork(input.networkMode, input.direction);
  const sourceChain: ReceiptChain = input.direction === "eth-to-xlm" ? "ethereum" : "stellar";
  const destinationChain: ReceiptChain = input.direction === "eth-to-xlm" ? "stellar" : "ethereum";

  const sourceToken = publicToken(input.fromToken);
  const destinationToken = publicToken(input.toToken);
  const sourceAmount = formatAmount(input.amount, sourceToken, sourceChain, input.fromTokenDecimals);
  const destinationAmount = formatAmount(
    input.estimatedAmount,
    destinationToken,
    destinationChain,
    input.toTokenDecimals,
  );

  const orderId = normalizeOrderId(input.orderId);
  const status = resolveStatus(input.status, input.refundTxHash);
  const sourceHash = input.direction === "eth-to-xlm" ? input.ethTxHash : input.stellarTxHash;
  const destinationHash = input.direction === "eth-to-xlm" ? input.stellarTxHash : input.ethTxHash;

  const references: ReceiptReference[] = [
    buildReference({ kind: "lock", label: "Lock", chain: sourceChain, rawHash: sourceHash, network }),
    buildReference({
      kind: "claim",
      label: "Claim",
      chain: destinationChain,
      rawHash: destinationHash,
      network,
    }),
  ];

  const includeRefund =
    Boolean(input.refundTxHash) || status === "refunded" || status === "failed";
  if (includeRefund) {
    const refundChain: ReceiptChain =
      input.refundNetwork ??
      (typeof input.refundTxHash === "string" && input.refundTxHash.trim().startsWith("0x")
        ? "ethereum"
        : input.direction === "eth-to-xlm"
          ? "ethereum"
          : "stellar");
    references.push(
      buildReference({
        kind: "refund",
        label: "Refund",
        chain: refundChain,
        rawHash: input.refundTxHash,
        network,
      }),
    );
  }

  const incomplete: ReceiptIncompleteState[] = [];
  if (!orderId) {
    incomplete.push({
      field: "order_id",
      message: "Order reference is unavailable on this public receipt.",
    });
  }
  for (const reference of references) {
    if (reference.status === "missing") {
      incomplete.push({
        field: `${reference.kind}_reference` as ReceiptIncompleteField,
        message:
          reference.reason === "invalid_hash"
            ? `${reference.label} transaction reference is not a valid ${reference.chainLabel} hash.`
            : `${reference.label} transaction reference is not available yet.`,
      });
    }
  }
  if (!sourceAmount.exact) {
    incomplete.push({
      field: "amount",
      message: "Source amount could not be formatted from the recorded value.",
    });
  }
  if (!destinationAmount.exact) {
    incomplete.push({
      field: "amount",
      message: "Destination amount could not be formatted from the recorded value.",
    });
  }

  return {
    schemaVersion: 1,
    title: "OverSync transfer receipt",
    orderId,
    status,
    statusLabel: STATUS_LABELS[status],
    direction: input.direction,
    network,
    source: {
      chain: sourceChain,
      chainLabel: network.sourceLabel,
      token: sourceToken,
      amount: sourceAmount,
    },
    destination: {
      chain: destinationChain,
      chainLabel: network.destinationLabel,
      token: destinationToken,
      amount: destinationAmount,
    },
    references,
    incomplete,
    timelockSummary:
      input.direction === "eth-to-xlm"
        ? "ETH locked under 24h timelock on Ethereum — XLM locked under 12h timelock on Stellar"
        : "XLM locked under 12h timelock on Stellar — ETH locked under 24h timelock on Ethereum",
    nonCustodialExplanation: NON_CUSTODIAL_EXPLANATION,
    generatedAt: toIsoTimestamp(input.generatedAt),
  };
}
