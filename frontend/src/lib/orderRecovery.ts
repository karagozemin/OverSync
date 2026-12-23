import { reconcileOrderHistory } from './orderHistory';

export type OrderStatus = string;

export const STATUS_TO_STEP: Record<string, number> = {
  pending: 0,
  src_locked: 1,
  escrowed: 1,
  dst_locked: 2,
  secret_revealed: 3,
  claimed: 3,
  completed: 4,
  failed: -1,
  refunded: -1,
};

export interface Transaction {
  id: string;
  txHash: string;
  fromNetwork: string;
  toNetwork: string;
  fromToken: string;
  toToken: string;
  amount: string;
  estimatedAmount: string;
  status: 'pending' | 'completed' | 'cancelled' | 'failed';
  timestamp: number;
  direction: 'eth-to-xlm' | 'xlm-to-eth';
  ethTxHash?: string;
  stellarTxHash?: string;
  ethAddress?: string;
  stellarAddress?: string;
  hashlock?: string;
  onChainOrderId?: string;
  htlcContractAddress?: string;
  htlcContractMode?: 'v1-mainnet-htlc' | 'v2-escrow';
  timelockUnixSeconds?: number;
  amountWei?: string;
  refundTxHash?: string;
  refundNetwork?: 'ethereum' | 'stellar';
  refundedAt?: number;
  autoRefundFailed?: boolean;
  autoRefundError?: string;
  networkMode?: 'mainnet' | 'testnet';
}

export type RecoveredOrder = Transaction;

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTransaction(value: unknown): value is Transaction {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.txHash === 'string' &&
    typeof value.fromNetwork === 'string' &&
    typeof value.toNetwork === 'string' &&
    (value.direction === 'eth-to-xlm' || value.direction === 'xlm-to-eth')
  );
}

function orderStatus(status: unknown): Transaction['status'] {
  if (status === 'completed' || status === 'claimed') return 'completed';
  if (status === 'refunded' || status === 'cancelled') return 'cancelled';
  if (status === 'failed' || status === 'expired') return 'failed';
  return 'pending';
}

function readableAmount(value: unknown, asset: unknown): string {
  if (typeof value !== 'string' && typeof value !== 'number') return '0';
  const raw = String(value);
  if (!/^\d+$/.test(raw)) return raw;
  const token = typeof asset === 'string' ? asset.toUpperCase() : '';
  const decimals = token === 'XLM' ? 7 : token === 'USDC' || token === 'USDT' ? 6 : 18;
  const padded = raw.padStart(decimals + 1, '0');
  const integer = padded.slice(0, -decimals);
  const fraction = padded.slice(-decimals).replace(/0+$/, '');
  return fraction ? `${integer}.${fraction}` : integer;
}

function isEthereumChain(chain: unknown): boolean {
  return typeof chain === 'string' && /ethereum|evm/i.test(chain);
}

function isStellarChain(chain: unknown): boolean {
  return typeof chain === 'string' && /stellar|xlm/i.test(chain);
}

function networkLabel(chain: unknown, networkMode: 'mainnet' | 'testnet'): string {
  if (isEthereumChain(chain)) return networkMode === 'testnet' ? 'ETH Sepolia' : 'Ethereum Mainnet';
  if (isStellarChain(chain)) return networkMode === 'testnet' ? 'Stellar Testnet' : 'Stellar';
  return typeof chain === 'string' ? chain : 'Unknown network';
}

export function mapCoordinatorOrderToTransaction(
  value: unknown,
  networkMode: 'mainnet' | 'testnet' = 'testnet',
): Transaction {
  if (isTransaction(value)) return value;
  if (!isRecord(value) || typeof value.id !== 'string') {
    throw new Error('Coordinator returned an invalid order.');
  }

  const src = isRecord(value.src) ? value.src : {};
  const dst = isRecord(value.dst) ? value.dst : {};
  const secret = isRecord(value.secret) ? value.secret : {};
  if (
    value.direction !== 'eth_to_xlm' &&
    value.direction !== 'xlm_to_eth' &&
    value.direction !== 'eth-to-xlm' &&
    value.direction !== 'xlm-to-eth'
  ) {
    throw new Error('Coordinator returned an order with an unsupported direction.');
  }
  const direction: Transaction['direction'] =
    value.direction === 'xlm_to_eth' || value.direction === 'xlm-to-eth'
      ? 'xlm-to-eth'
      : 'eth-to-xlm';
  const sourceIsEthereum = isEthereumChain(src.chain);
  const destinationIsEthereum = isEthereumChain(dst.chain);
  const ethLeg = sourceIsEthereum ? src : destinationIsEthereum ? dst : {};
  const stellarLeg = isStellarChain(src.chain) ? src : isStellarChain(dst.chain) ? dst : {};
  const ethTxHash = typeof ethLeg.lockTx === 'string' ? ethLeg.lockTx : undefined;
  const stellarTxHash = typeof stellarLeg.lockTx === 'string' ? stellarLeg.lockTx : undefined;
  const sourceChain = direction === 'eth-to-xlm' ? src : dst;
  const destinationChain = direction === 'eth-to-xlm' ? dst : src;
  const sourceAsset = direction === 'eth-to-xlm' ? src.asset : dst.asset;
  const destinationAsset = direction === 'eth-to-xlm' ? dst.asset : src.asset;
  const lockHash = (direction === 'eth-to-xlm' ? ethTxHash : stellarTxHash) ?? ethTxHash ?? stellarTxHash;
  const createdAt = typeof value.createdAt === 'number' ? value.createdAt : Date.now();
  const updatedAt = typeof value.updatedAt === 'number' ? value.updatedAt : createdAt;
  const timestamp = updatedAt < 1_000_000_000_000 ? updatedAt * 1_000 : updatedAt;
  const revealedTx = typeof secret.revealedTx === 'string' ? secret.revealedTx : undefined;
  const actualNetworkMode =
    value.networkMode === 'mainnet' || value.networkMode === 'testnet' ? value.networkMode : networkMode;

  return {
    id: value.id,
    txHash: lockHash ?? value.id,
    fromNetwork: networkLabel(sourceChain.chain, actualNetworkMode),
    toNetwork: networkLabel(destinationChain.chain, actualNetworkMode),
    fromToken: typeof sourceAsset === 'string' ? sourceAsset : 'Unknown',
    toToken: typeof destinationAsset === 'string' ? destinationAsset : 'Unknown',
    amount: readableAmount(sourceChain.amount, sourceAsset),
    estimatedAmount: readableAmount(destinationChain.amount, destinationAsset),
    status: orderStatus(value.status),
    timestamp,
    direction,
    ethTxHash,
    stellarTxHash,
    ethAddress: typeof ethLeg.address === 'string' ? ethLeg.address : undefined,
    stellarAddress: typeof stellarLeg.address === 'string' ? stellarLeg.address : undefined,
    hashlock: typeof value.hashlock === 'string' ? value.hashlock : undefined,
    onChainOrderId:
      (typeof ethLeg.orderId === 'string' && ethLeg.orderId) ||
      (typeof stellarLeg.orderId === 'string' && stellarLeg.orderId) ||
      undefined,
    timelockUnixSeconds:
      typeof sourceChain.timelock === 'number' ? sourceChain.timelock : undefined,
    refundTxHash: revealedTx,
    refundNetwork: revealedTx ? (revealedTx.startsWith('0x') ? 'ethereum' : 'stellar') : undefined,
    networkMode: actualNetworkMode,
  };
}

export function isRealHash(hash: string | null | undefined): boolean {
  if (!hash) return true;
  const normalized = hash.toLowerCase();
  return (
    !normalized.startsWith('mock_') &&
    !normalized.startsWith('demo_') &&
    normalized !== '0x1234567890abcdef1234567890abcdef12345678' &&
    !/^0x0+$/.test(normalized)
  );
}

export function isRealTransaction(value: unknown): value is Transaction {
  if (!isTransaction(value)) return false;
  return [value.txHash, value.ethTxHash, value.stellarTxHash, value.refundTxHash].every(
    (hash) => typeof hash !== 'string' || isRealHash(hash),
  );
}

export function mergeTransactions(local: Transaction[], remote: Transaction[]): Transaction[] {
  return reconcileOrderHistory(local, remote);
}

export function shouldAdvanceTimeline(currentStep: number, newStatus: OrderStatus): boolean {
  const newStep = STATUS_TO_STEP[newStatus];
  return newStep !== undefined && newStep > currentStep;
}

export function getStepFromStatus(status: OrderStatus): number | undefined {
  return STATUS_TO_STEP[status];
}

export async function fetchCoordinatorOrders(
  apiBaseUrl: string,
  addresses: { ethAddress?: string; stellarAddress?: string },
  fetchImpl: typeof fetch = fetch,
): Promise<Transaction[]> {
  const connectedAddresses = [addresses.ethAddress, addresses.stellarAddress].filter(
    (address): address is string => Boolean(address),
  );
  const results: Transaction[][] = [];
  const errors: unknown[] = [];

  for (const address of connectedAddresses) {
    try {
      const params = new URLSearchParams({ address });
      const response = await fetchImpl(`${apiBaseUrl}/api/orders/history?${params}`);
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) throw new Error(`Coordinator returned ${response.status}`);
      const orders = isRecord(body) && Array.isArray(body.transactions) ? body.transactions : [];
      results.push(
        orders
          .map((order) => mapCoordinatorOrderToTransaction(order))
          .filter(isRealTransaction),
      );
    } catch (error) {
      errors.push(error);
    }
  }

  if (results.length === 0 && errors.length > 0) {
    throw new Error('Could not recover transaction history from the coordinator.');
  }
  const byId = new Map<string, Transaction>();
  for (const transaction of results.flat()) byId.set(transaction.id, transaction);
  return [...byId.values()].sort((left, right) => right.timestamp - left.timestamp);
}
