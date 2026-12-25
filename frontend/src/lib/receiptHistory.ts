import { formatAtomicToDecimal, ETHEREUM_DECIMALS, STELLAR_DECIMALS } from '@oversync/sdk';
import type { ReceiptAmountSide } from './receiptAmountComparison';

// History shape and legacy hash filters from the original history adapter (c00b6fb).
export interface Transaction {
  id: string;
  txHash: string;
  fromNetwork: string;
  toNetwork: string;
  fromToken: string;
  toToken: string;
  amount: string;
  estimatedAmount: string;
  recordedAmount?: ReceiptAmountSide | null;
  status: 'pending' | 'completed' | 'cancelled' | 'failed';
  timestamp: number;
  ethTxHash?: string;
  stellarTxHash?: string;
  ethAddress?: string;
  stellarAddress?: string;
  direction: 'eth-to-xlm' | 'xlm-to-eth';
  /** sha256 hashlock as returned by the coordinator, when known. */
  hashlock?: string;
  // Refund support
  // ETH-side refund metadata (eth-to-xlm; populated when ETH is locked on-chain)
  onChainOrderId?: string; // bytes32 hex (v1) or uint256 string (v2)
  htlcContractAddress?: string; // contract holding the locked ETH
  htlcContractMode?: 'v1-mainnet-htlc' | 'v2-escrow';
  timelockUnixSeconds?: number;
  amountWei?: string;
  // Generic refund tracking (works for both directions)
  refundTxHash?: string;
  refundNetwork?: 'ethereum' | 'stellar'; // which chain the refund lives on
  refundedAt?: number;
  autoRefundFailed?: boolean;
  autoRefundError?: string;
  networkMode?: 'mainnet' | 'testnet';
  [key: string]: unknown;
}

// Hash patterns that indicate fabricated/demo data, used to filter out legacy
// entries persisted by older builds. New entries can never match these
// because v2 only stores real on-chain hashes returned from the coordinator.
const KNOWN_FAKE_HASHES = new Set([
  '0x1234567890abcdef1234567890abcdef12345678',
  '0xabcdef1234567890abcdef1234567890abcdef12',
  '0x9876543210fedcba9876543210fedcba98765432',
  '0x0000000000000000000000000000000000000000000000000000000000000000',
  '0x0000000000000000000000000000000000000000',
]);

export function isRealHash(hash?: string): boolean {
  if (!hash) return true;
  if (KNOWN_FAKE_HASHES.has(hash)) return false;
  if (hash.startsWith('mock_')) return false;
  if (hash.startsWith('placeholder')) return false;
  if (/^0x0+$/.test(hash)) return false;
  return true;
}

export function isRealTransaction(tx: Transaction): boolean {
  return isRealHash(tx.txHash) && isRealHash(tx.ethTxHash) && isRealHash(tx.stellarTxHash);
}


type Network = 'mainnet' | 'testnet';
type Leg = {
  amount?: string;
  chain?: string;
  asset?: string;
  orderId?: string;
  lockTx?: string;
  address?: string;
  timelock?: number;
};

function displayAmount(value: unknown, decimals: number): string | undefined {
  return typeof value === 'string' && /^\d+$/.test(value)
    ? formatAtomicToDecimal(BigInt(value), decimals)
    : undefined;
}

/** Drop the padding of a fixed-precision amount: `1.000` reads `1`, `0.250` reads `0.25`. */
function trimAmount(value: string | undefined): string | undefined {
  return value?.includes('.') ? value.replace(/\.?0+$/, '') : value;
}

// Only the local history row can supply the original estimate. A coordinator
// destination amount is a recorded order value, not evidence of payment.
export function historyTransaction(raw: unknown, network: Network, local?: Transaction): Transaction {
  const order = raw as {
    id: string; direction: string; src?: Leg; dst?: Leg;
    createdAt: number; status: string; hashlock?: string;
  };
  if (!order?.id || !['eth_to_xlm', 'xlm_to_eth', 'eth-to-xlm', 'xlm-to-eth'].includes(order.direction)) {
    throw new Error('Invalid history order identity or direction');
  }
  const toStellar = order.direction.replace(/_/g, '-') === 'eth-to-xlm';
  const direction = toStellar ? 'eth-to-xlm' : 'xlm-to-eth';
  const toToken = toStellar ? 'XLM' : 'ETH';
  const eth = network === 'testnet' ? 'ETH Sepolia' : 'ETH Mainnet';
  const stellar = network === 'testnet' ? 'Stellar Testnet' : 'Stellar Mainnet';
  const toNetwork = toStellar ? stellar : eth;
  const saved = local && local.id === order.id && local.direction === direction &&
    local.toToken === toToken && local.toNetwork === toNetwork &&
    (!local.networkMode || local.networkMode === network) &&
    (!local.onChainOrderId || !order.src?.orderId || local.onChainOrderId === order.src.orderId)
    ? local : undefined;
  const destination = displayAmount(order.dst?.amount, toStellar ? STELLAR_DECIMALS : ETHEREUM_DECIMALS);
  const scopeMatches = order.dst?.chain === (toStellar ? 'stellar' : 'ethereum') &&
    (order.dst.asset === 'native' || order.dst.asset === toToken);
  const status = order.status === 'completed' ? 'completed'
    : order.status === 'refunded' ? 'cancelled'
    : ['expired', 'failed'].includes(order.status) ? 'failed' : 'pending';
  const onChainOrderId = order.src?.orderId || saved?.onChainOrderId;
  return {
    ...saved,
    id: order.id, direction, status, toToken, toNetwork, onChainOrderId,
    networkMode: network,
    fromToken: toStellar ? 'ETH' : 'XLM',
    fromNetwork: toStellar ? eth : stellar,
    amount: trimAmount(displayAmount(order.src?.amount, toStellar ? ETHEREUM_DECIMALS : STELLAR_DECIMALS)) ?? '—',
    estimatedAmount: saved?.estimatedAmount ?? '',
    recordedAmount: scopeMatches && destination !== undefined ? {
      orderId: onChainOrderId || order.id, amount: destination, asset: toToken, network: toNetwork,
    } : null,
    timestamp: order.createdAt * 1000,
    hashlock: order.hashlock,
    txHash: order.src?.lockTx || saved?.txHash || order.id,
    ethTxHash: (toStellar ? order.src : order.dst)?.lockTx || saved?.ethTxHash,
    stellarTxHash: (toStellar ? order.dst : order.src)?.lockTx || saved?.stellarTxHash,
    ethAddress: (toStellar ? order.src : order.dst)?.address,
    stellarAddress: (toStellar ? order.dst : order.src)?.address,
    timelockUnixSeconds: order.src?.timelock ?? saved?.timelockUnixSeconds,
  };
}
