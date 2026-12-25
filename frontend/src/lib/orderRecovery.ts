export enum OrderStatus {
  Pending = 'pending',
  Escrowed = 'escrowed',
  SecretSubmitted = 'secret_submitted',
  Claimed = 'claimed',
  Completed = 'completed',
  Failed = 'failed',
}

export const STATUS_TO_STEP: Record<OrderStatus, number> = {
  [OrderStatus.Pending]: 0,
  [OrderStatus.Escrowed]: 1,
  [OrderStatus.SecretSubmitted]: 2,
  [OrderStatus.Claimed]: 3,
  [OrderStatus.Completed]: 4,
  [OrderStatus.Failed]: -1,
};

/**
 * Validates that a response for `responseOrderId` should replace current order,
 * ignoring any late response for an older or different order id.
 */
export function isResponseForCurrentOrder(
  currentOrderId: string | null,
  responseOrderId: string
): boolean {
  if (!currentOrderId) return false;
  return currentOrderId.trim().toLowerCase() === responseOrderId.trim().toLowerCase();
}

/**
 * Manages request sequencing and tracks current order id to reject
 * out-of-order or late arriving responses.
 */
export class OrderRecoveryTracker {
  private currentId: string | null = null;
  private sequence: number = 0;

  startRequest(orderId: string): number {
    this.currentId = orderId;
    this.sequence += 1;
    return this.sequence;
  }

  isCurrent(orderId: string, seq?: number): boolean {
    if (!this.currentId) return false;
    if (this.currentId.toLowerCase() !== orderId.toLowerCase()) {
      return false;
    }
    if (seq !== undefined && seq !== this.sequence) {
      return false;
    }
    return true;
  }

  getCurrentId(): string | null {
    return this.currentId;
  }

  reset(): void {
    this.currentId = null;
    this.sequence += 1;
  }
}

export interface Transaction {
  id: string;
  txHash: string;
  fromNetwork: string;
  toNetwork: string;
  fromToken: string;
  toToken: string;
  amount: string;
  estimatedAmount: string;
  status: 'pending' | 'completed' | 'failed' | 'cancelled';
  timestamp: number;
  direction: 'eth-to-xlm' | 'xlm-to-eth';
  ethTxHash?: string;
  stellarTxHash?: string;
  hashlock?: string;
  onChainOrderId?: string;
  htlcContractAddress?: string;
  htlcContractMode?: 'v1-mainnet-htlc' | 'v2-escrow';
  timelockUnixSeconds?: number;
  refundTxHash?: string;
  refundNetwork?: 'ethereum' | 'stellar';
  amountWei?: string;
  networkMode?: 'testnet' | 'mainnet';
  [key: string]: unknown;
}

export interface RecoveredOrder {
  id: string;
  direction: 'eth_to_xlm' | 'xlm_to_eth';
  status: string;
  networkMode?: 'testnet' | 'mainnet';
  src?: {
    chain?: string;
    orderId?: string;
    timelock?: number;
    amount?: string;
  };
  dst?: {
    chain?: string;
    amount?: string;
  };
  [key: string]: unknown;
}

type CoordinatorOrder = {
  id: string;
  direction?: string;
  status?: string;
  hashlock?: string;
  src?: {
    chain?: string;
    amount?: string;
    orderId?: string | null;
    lockTx?: string | null;
    timelock?: number | null;
  };
  dst?: { chain?: string };
  secret?: { revealedTx?: string | null };
  createdAt?: number;
  updatedAt?: number;
};

const FAKE_HASH = /^0x(1234567890abcdef1234567890abcdef12345678|0{40})$/i;

export function isRealHash(hash: string | null | undefined): boolean {
  if (hash === undefined) return true;
  if (!hash) return false;
  if (hash.startsWith('mock_')) return false;
  return !FAKE_HASH.test(hash);
}

export function isRealTransaction(transaction: Transaction): boolean {
  return [
    transaction.txHash,
    transaction.ethTxHash,
    transaction.stellarTxHash,
  ].every((hash) => isRealHash(hash));
}

export function mapCoordinatorOrderToTransaction(order: CoordinatorOrder | Transaction): Transaction {
  if ('fromNetwork' in order && 'toNetwork' in order) return order as Transaction;

  const coordinator = order as CoordinatorOrder;
  const direction = coordinator.direction === 'xlm_to_eth'
    ? 'xlm-to-eth'
    : 'eth-to-xlm';
  const status = coordinator.status === 'refunded' || coordinator.status === 'cancelled'
    ? 'cancelled'
    : coordinator.status === 'completed' || coordinator.status === 'claimed'
      ? 'completed'
      : coordinator.status === 'failed'
        ? 'failed'
        : 'pending';
  const ethTxHash = coordinator.src?.chain === 'ethereum'
    ? coordinator.src.lockTx ?? undefined
    : undefined;
  const stellarTxHash = coordinator.dst?.chain === 'stellar'
    ? undefined
    : undefined;

  return {
    id: coordinator.id,
    txHash: ethTxHash || stellarTxHash || '',
    fromNetwork: direction === 'eth-to-xlm' ? 'ETH Sepolia' : 'Stellar Testnet',
    toNetwork: direction === 'eth-to-xlm' ? 'Stellar Testnet' : 'ETH Sepolia',
    fromToken: direction === 'eth-to-xlm' ? 'ETH' : 'XLM',
    toToken: direction === 'eth-to-xlm' ? 'XLM' : 'ETH',
    amount: coordinator.src?.amount ?? '0',
    estimatedAmount: coordinator.src?.amount ?? '0',
    status,
    timestamp: (coordinator.updatedAt ?? coordinator.createdAt ?? 0) * 1000,
    direction,
    ethTxHash,
    stellarTxHash,
    hashlock: coordinator.hashlock,
    onChainOrderId: coordinator.src?.orderId ?? undefined,
    timelockUnixSeconds: coordinator.src?.timelock ?? undefined,
    refundTxHash: coordinator.status === 'refunded'
      ? coordinator.secret?.revealedTx ?? undefined
      : undefined,
  };
}

export function mergeTransactions(local: Transaction[], remote: Transaction[]): Transaction[] {
  const sameTransaction = (left: Transaction, right: Transaction): boolean =>
    left.id === right.id ||
    Boolean(left.hashlock && right.hashlock && left.hashlock === right.hashlock) ||
    Boolean(left.onChainOrderId && right.onChainOrderId &&
      left.onChainOrderId === right.onChainOrderId) ||
    Boolean(left.ethTxHash && right.ethTxHash && left.ethTxHash === right.ethTxHash);

  const merged: Transaction[] = [];
  for (const tx of remote) {
    const index = merged.findIndex((existing) => sameTransaction(existing, tx));
    if (index >= 0) merged[index] = tx;
    else merged.push(tx);
  }
  for (const tx of local) {
    if (!merged.some((existing) => sameTransaction(existing, tx))) merged.push(tx);
  }
  return merged.sort((a, b) => b.timestamp - a.timestamp);
}

export async function fetchCoordinatorOrders(
  baseUrl: string,
  addresses: { ethAddress?: string; stellarAddress?: string },
  fetchImpl: typeof fetch = fetch
): Promise<Transaction[]> {
  const values = [addresses.ethAddress, addresses.stellarAddress].filter(
    (value): value is string => Boolean(value)
  );
  if (values.length === 0) return [];

  const results = await Promise.allSettled(
    values.map(async (address) => {
      const response = await fetchImpl(
        `${baseUrl}/api/orders/history?address=${encodeURIComponent(address)}`
      );
      if (!response.ok) throw new Error(`Coordinator request failed: ${response.status}`);
      const body = await response.json() as { transactions?: CoordinatorOrder[] };
      return (body.transactions ?? [])
        .map(mapCoordinatorOrderToTransaction)
        .filter(isRealTransaction);
    })
  );

  const successful = results
    .filter((result): result is PromiseFulfilledResult<Transaction[]> => result.status === 'fulfilled')
    .flatMap((result) => result.value);
  if (successful.length === 0 && results.every((result) => result.status === 'rejected')) {
    throw new Error('All coordinator requests failed');
  }
  return mergeTransactions([], successful);
}

const ACTIVE_ORDER_ID_KEY = 'oversync_active_order_id';
const ACTIVE_ORDER_KEY = 'oversync_active_order';

export function getActiveOrderId(): string | null {
  return typeof window === 'undefined' ? null : window.localStorage.getItem(ACTIVE_ORDER_ID_KEY);
}

export function setActiveOrderId(id: string): void {
  if (typeof window !== 'undefined') window.localStorage.setItem(ACTIVE_ORDER_ID_KEY, id);
}

export function clearActiveOrderId(): void {
  if (typeof window !== 'undefined') window.localStorage.removeItem(ACTIVE_ORDER_ID_KEY);
}

export function getActiveOrder(): RecoveredOrder | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(ACTIVE_ORDER_KEY);
    return raw ? JSON.parse(raw) as RecoveredOrder : null;
  } catch {
    return null;
  }
}

export function setActiveOrder(order: RecoveredOrder): void {
  if (typeof window !== 'undefined') {
    window.localStorage.setItem(ACTIVE_ORDER_KEY, JSON.stringify(order));
  }
}

export function clearActiveOrder(): void {
  if (typeof window !== 'undefined') window.localStorage.removeItem(ACTIVE_ORDER_KEY);
}

export function isResponseForCurrentOrder(requestedId: string | null, responseId: string): boolean {
  return requestedId !== null && requestedId === responseId;
}

export function isOrderStale(order: RecoveredOrder): boolean {
  return String(order.status).toLowerCase() === 'failed';
}

export async function checkOrderFreshness(id: string): Promise<{
  order: RecoveredOrder;
  isStale: boolean;
}> {
  const base = import.meta.env.PROD ? '' : (import.meta.env.VITE_API_BASE_URL || '');
  const response = await fetch(`${base}/api/orders/${encodeURIComponent(id)}`);
  if (!response.ok) throw new Error(`Freshness check failed: ${response.status}`);
  const body = await response.json() as { order?: RecoveredOrder; transaction?: RecoveredOrder };
  const order = body.order ?? body.transaction;
  if (!order) throw new Error('Freshness check returned no order');
  return { order, isStale: isOrderStale(order) };
}
