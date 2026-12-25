import { isTestnet } from '../config/networks';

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
  refundedAt?: number;
  autoRefundFailed?: boolean;
  autoRefundError?: string;
  networkMode?: 'testnet' | 'mainnet';
  [key: string]: unknown;
}

export interface RecoveryAddresses {
  ethAddress?: string;
  stellarAddress?: string;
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

/**
 * Map a raw coordinator order (as serialised by
 * `coordinator/src/server/routes/orders.ts`) into the UI's `Transaction`
 * shape. Locally-created transactions are passed through unchanged (they
 * already have `fromToken`/`fromNetwork`).
 */
export function mapCoordinatorOrderToTransaction(order: any): Transaction {
  if (order.fromToken || order.fromNetwork) {
    return order as Transaction;
  }

  const isEthToXlm = order.direction === 'eth_to_xlm' || order.direction === 'eth-to-xlm';
  const isTestnetMode = isTestnet();

  let status: Transaction['status'] = 'pending';
  if (order.status === 'completed') {
    status = 'completed';
  } else if (order.status === 'failed' || order.status === 'expired') {
    status = 'failed';
  } else if (order.status === 'refunded') {
    status = 'cancelled';
  }

  const srcAmount = order.src?.amount
    ? (isEthToXlm ? parseFloat(order.src.amount) / 1e18 : parseFloat(order.src.amount) / 1e7).toString()
    : '0';
  const dstAmount = order.dst?.amount
    ? (isEthToXlm ? parseFloat(order.dst.amount) / 1e7 : parseFloat(order.dst.amount) / 1e18).toString()
    : '0';

  return {
    id: order.id,
    txHash: order.src?.lockTx || order.id,
    fromNetwork: isEthToXlm
      ? (isTestnetMode ? 'ETH Sepolia' : 'ETH Mainnet')
      : (isTestnetMode ? 'Stellar Testnet' : 'Stellar Mainnet'),
    toNetwork: isEthToXlm
      ? (isTestnetMode ? 'Stellar Testnet' : 'Stellar Mainnet')
      : (isTestnetMode ? 'ETH Sepolia' : 'ETH Mainnet'),
    fromToken: isEthToXlm ? 'ETH' : 'XLM',
    toToken: isEthToXlm ? 'XLM' : 'ETH',
    amount: srcAmount,
    estimatedAmount: dstAmount,
    status,
    timestamp: order.createdAt ? order.createdAt * 1000 : Date.now(),
    ethTxHash: isEthToXlm ? order.src?.lockTx : order.dst?.lockTx,
    stellarTxHash: isEthToXlm ? order.dst?.lockTx : order.src?.lockTx,
    ethAddress: isEthToXlm ? order.src?.address : order.dst?.address,
    stellarAddress: isEthToXlm ? order.dst?.address : order.src?.address,
    direction: isEthToXlm ? 'eth-to-xlm' : 'xlm-to-eth',
    hashlock: order.hashlock,
    onChainOrderId: order.src?.orderId,
    htlcContractAddress: order.src?.chain === 'ethereum' ? order.resolver : undefined,
    htlcContractMode: order.src?.safetyDeposit ? 'v2-escrow' : 'v1-mainnet-htlc',
    timelockUnixSeconds: order.src?.timelock,
    amountWei: order.src?.amount,
    refundTxHash: order.status === 'refunded' ? order.secret?.revealedTx : undefined,
    refundNetwork: isEthToXlm ? 'ethereum' : 'stellar',
    refundedAt: order.status === 'refunded' ? order.updatedAt * 1000 : undefined,
    networkMode: isTestnetMode ? 'testnet' : 'mainnet',
  };
}

/**
 * Fetch every order the coordinator knows about for the connected
 * addresses. Issues one request per address and merges/dedupes the raw
 * results by `id` before mapping them into `Transaction`s.
 */
export async function fetchCoordinatorOrders(
  apiBase: string,
  addresses: RecoveryAddresses,
  fetchImpl: typeof fetch = fetch
): Promise<Transaction[]> {
  const targets = [addresses.ethAddress, addresses.stellarAddress].filter(
    (a): a is string => Boolean(a)
  );
  if (targets.length === 0) return [];

  const settled = await Promise.allSettled(
    targets.map(async (address) => {
      const params = new URLSearchParams({ address, limit: '50' });
      const res = await fetchImpl(`${apiBase}/api/orders/history?${params.toString()}`);
      if (!res.ok) throw new Error(`Coordinator returned ${res.status}`);
      const body = await res.json();
      return Array.isArray(body?.transactions) ? body.transactions : [];
    })
  );

  const failures = settled.filter((s): s is PromiseRejectedResult => s.status === 'rejected');
  if (failures.length === settled.length) {
    throw failures[0].reason;
  }

  const byId = new Map<string, any>();
  for (const result of settled) {
    if (result.status !== 'fulfilled') continue;
    for (const order of result.value) {
      if (order?.id) byId.set(order.id, order);
    }
  }

  return Array.from(byId.values())
    .map(mapCoordinatorOrderToTransaction)
    .filter(isRealTransaction);
}

function transactionSignals(tx: Transaction): string[] {
  const signals: string[] = [`id:${tx.id}`];
  if (tx.hashlock) signals.push(`hashlock:${tx.hashlock.toLowerCase()}`);
  if (tx.onChainOrderId) signals.push(`orderid:${tx.onChainOrderId.toLowerCase()}`);
  if (tx.txHash && isRealHash(tx.txHash)) signals.push(`tx:${tx.txHash.toLowerCase()}`);
  if (tx.ethTxHash && isRealHash(tx.ethTxHash)) signals.push(`tx:${tx.ethTxHash.toLowerCase()}`);
  if (tx.stellarTxHash && isRealHash(tx.stellarTxHash)) signals.push(`tx:${tx.stellarTxHash.toLowerCase()}`);
  return signals;
}

export function mergeTransactions(local: Transaction[], remote: Transaction[]): Transaction[] {
  const merged: Transaction[] = [];
  const signalToIndex = new Map<string, number>();

  const upsert = (tx: Transaction) => {
    const signals = transactionSignals(tx);
    let index = -1;
    for (const signal of signals) {
      const existing = signalToIndex.get(signal);
      if (existing !== undefined) {
        index = existing;
        break;
      }
    }

    if (index === -1) {
      index = merged.length;
      merged.push(tx);
    } else {
      merged[index] = { ...merged[index], ...tx };
    }

    for (const signal of signals) {
      signalToIndex.set(signal, index);
    }
  };

  for (const tx of local) upsert(tx);
  for (const tx of remote) upsert(tx);

  return merged.sort((a, b) => b.timestamp - a.timestamp);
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


export async function fetchOrderById(
  id: string,
  options?: { baseUrl?: string; signal?: AbortSignal }
): Promise<RecoveredOrder | null> {
  const base = (options?.baseUrl ?? (import.meta.env.PROD ? '' : (import.meta.env.VITE_API_BASE_URL || ''))).replace(/\/+$/, '');
  const response = await fetch(`${base}/api/orders/${encodeURIComponent(id)}`, {
    signal: options?.signal,
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Order lookup failed: ${response.status}`);
  const body = await response.json() as { order?: RecoveredOrder; transaction?: RecoveredOrder } & RecoveredOrder;
  return body.order ?? body.transaction ?? (body as RecoveredOrder);
}

export function resolveApiBaseUrl(): string {
  return import.meta.env.PROD ? '' : (import.meta.env.VITE_API_BASE_URL || '');
}

export function isResponseForCurrentOrder(requestedId: string | null, responseId: string): boolean {
  return requestedId !== null && requestedId === responseId;
}
