import { isTestnet } from '../config/networks';

export interface OrderLeg {
  chain: 'ethereum' | 'stellar';
  address: string;
  asset: string;
  amount: string;
  safetyDeposit?: string;
  orderId?: string | null;
  lockTx?: string | null;
  lockBlock?: number | null;
  timelock?: number | null;
}

export type RecoveredOrderStatus =
  | 'announced'
  | 'src_locked'
  | 'dst_locked'
  | 'secret_revealed'
  | 'completed'
  | 'refunded'
  | 'failed'
  | 'expired';

export interface RecoveredOrder {
  id: string;
  direction: 'eth_to_xlm' | 'xlm_to_eth';
  status: RecoveredOrderStatus;
  hashlock: string;
  src: OrderLeg;
  dst: OrderLeg;
  secret?: {
    revealed: boolean;
    preimage: string | null;
    revealedTx?: string | null;
  };
  resolver?: string | null;
  createdAt: number;
  updatedAt: number;
  networkMode?: 'testnet' | 'mainnet';
  isStale?: boolean;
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
  status: 'pending' | 'completed' | 'cancelled' | 'failed';
  timestamp: number;
  ethTxHash?: string;
  stellarTxHash?: string;
  ethAddress?: string;
  stellarAddress?: string;
  direction: 'eth-to-xlm' | 'xlm-to-eth';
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

export interface RecoveryAddresses {
  ethAddress?: string;
  stellarAddress?: string;
}

export const ACTIVE_ORDER_ID_KEY = 'oversync_active_order_id';
export const ACTIVE_ORDER_DATA_KEY = 'oversync_active_order_data';

const PRODUCTION_API_BASE_URL = 'https://oversync-k36vx.ondigitalocean.app';
const KNOWN_FAKE_HASHES = new Set([
  '0x1234567890abcdef1234567890abcdef12345678',
  '0xabcdef1234567890abcdef1234567890abcdef12',
  '0x9876543210fedcba9876543210fedcba98765432',
  '0x0000000000000000000000000000000000000000000000000000000000000000',
  '0x0000000000000000000000000000000000000000',
]);

export function resolveApiBaseUrl(): string {
  if (typeof import.meta !== 'undefined' && (import.meta as ImportMeta & { env?: Record<string, unknown> }).env) {
    const env = (import.meta as ImportMeta & { env: Record<string, unknown> }).env;
    if (env.PROD) return '';
    if (typeof env.VITE_API_BASE_URL === 'string') return env.VITE_API_BASE_URL;
  }
  return PRODUCTION_API_BASE_URL;
}

export function getActiveOrderId(): string | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage.getItem(ACTIVE_ORDER_ID_KEY);
  } catch {
    return null;
  }
}

export function setActiveOrderId(id: string | null): void {
  try {
    if (typeof localStorage === 'undefined') return;
    if (id) localStorage.setItem(ACTIVE_ORDER_ID_KEY, id);
    else localStorage.removeItem(ACTIVE_ORDER_ID_KEY);
  } catch {
    return;
  }
}

export function clearActiveOrderId(): void {
  setActiveOrderId(null);
}

export function getActiveOrder(): RecoveredOrder | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(ACTIVE_ORDER_DATA_KEY);
    return raw ? (JSON.parse(raw) as RecoveredOrder) : null;
  } catch {
    return null;
  }
}

export function setActiveOrder(order: RecoveredOrder | null): void {
  try {
    if (typeof localStorage === 'undefined') return;
    if (order) {
      localStorage.setItem(ACTIVE_ORDER_DATA_KEY, JSON.stringify(order));
      localStorage.setItem(ACTIVE_ORDER_ID_KEY, order.id);
    } else {
      localStorage.removeItem(ACTIVE_ORDER_DATA_KEY);
    }
  } catch {
    return;
  }
}

export function clearActiveOrder(): void {
  setActiveOrder(null);
  clearActiveOrderId();
}

export async function fetchOrderById(
  id: string,
  options?: { baseUrl?: string; signal?: AbortSignal },
): Promise<RecoveredOrder | null> {
  const baseUrl = options?.baseUrl ?? resolveApiBaseUrl();
  const response = await fetch(`${baseUrl}/api/orders/${encodeURIComponent(id)}`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal: options?.signal,
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Coordinator returned error status ${response.status}`);
  return (await response.json()) as RecoveredOrder;
}

export function isResponseForCurrentOrder(
  currentOrderId: string | null,
  responseOrderId: string,
): boolean {
  return Boolean(currentOrderId) &&
    currentOrderId!.trim().toLowerCase() === responseOrderId.trim().toLowerCase();
}

export class OrderRecoveryTracker {
  private currentId: string | null = null;
  private sequence = 0;

  startRequest(orderId: string): number {
    this.currentId = orderId;
    this.sequence += 1;
    return this.sequence;
  }

  isCurrent(orderId: string, seq?: number): boolean {
    return Boolean(this.currentId) &&
      this.currentId!.toLowerCase() === orderId.toLowerCase() &&
      (seq === undefined || seq === this.sequence);
  }

  getCurrentId(): string | null {
    return this.currentId;
  }

  reset(): void {
    this.currentId = null;
    this.sequence += 1;
  }
}

export function isRealHash(hash?: string): boolean {
  if (!hash) return true;
  if (KNOWN_FAKE_HASHES.has(hash)) return false;
  if (hash.startsWith('mock_') || hash.startsWith('placeholder')) return false;
  return !/^0x0+$/.test(hash);
}

export function isRealTransaction(tx: Transaction): boolean {
  return isRealHash(tx.txHash) && isRealHash(tx.ethTxHash) && isRealHash(tx.stellarTxHash);
}

export function mapCoordinatorOrderToTransaction(order: any): Transaction {
  if (order.fromToken || order.fromNetwork) return order as Transaction;

  const isEthToXlm = order.direction === 'eth_to_xlm' || order.direction === 'eth-to-xlm';
  const isTestnetMode = isTestnet();
  let status: Transaction['status'] = 'pending';
  if (order.status === 'completed') status = 'completed';
  else if (order.status === 'failed' || order.status === 'expired') status = 'failed';
  else if (order.status === 'refunded') status = 'cancelled';

  const srcAmount = order.src?.amount
    ? (isEthToXlm ? Number.parseFloat(order.src.amount) / 1e18 : Number.parseFloat(order.src.amount) / 1e7).toString()
    : '0';
  const dstAmount = order.dst?.amount
    ? (isEthToXlm ? Number.parseFloat(order.dst.amount) / 1e7 : Number.parseFloat(order.dst.amount) / 1e18).toString()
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

export async function fetchCoordinatorOrders(
  apiBase: string,
  addresses: RecoveryAddresses,
  fetchImpl: typeof fetch = fetch,
): Promise<Transaction[]> {
  const targets = [addresses.ethAddress, addresses.stellarAddress].filter(
    (address): address is string => Boolean(address),
  );
  if (targets.length === 0) return [];

  const settled = await Promise.allSettled(targets.map(async (address) => {
    const params = new URLSearchParams({ address, limit: '50' });
    const response = await fetchImpl(`${apiBase}/api/orders/history?${params.toString()}`);
    if (!response.ok) throw new Error(`Coordinator returned ${response.status}`);
    const body = await response.json();
    return Array.isArray(body?.transactions) ? body.transactions : [];
  }));
  const failures = settled.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
  if (failures.length === settled.length) throw failures[0].reason;

  const byId = new Map<string, any>();
  for (const result of settled) {
    if (result.status !== 'fulfilled') continue;
    for (const order of result.value) {
      if (order?.id) byId.set(order.id, order);
    }
  }
  return Array.from(byId.values()).map(mapCoordinatorOrderToTransaction).filter(isRealTransaction);
}

function transactionSignals(tx: Transaction): string[] {
  const signals = [`id:${tx.id}`];
  if (tx.hashlock) signals.push(`hashlock:${tx.hashlock}`);
  if (tx.onChainOrderId) signals.push(`orderid:${tx.onChainOrderId}`);
  if (tx.txHash && isRealHash(tx.txHash)) signals.push(`tx:${tx.txHash}`);
  if (tx.ethTxHash && isRealHash(tx.ethTxHash)) signals.push(`tx:${tx.ethTxHash}`);
  if (tx.stellarTxHash && isRealHash(tx.stellarTxHash)) signals.push(`tx:${tx.stellarTxHash}`);
  return signals;
}

export function mergeTransactions(local: Transaction[], remote: Transaction[]): Transaction[] {
  const merged: Transaction[] = [];
  const signalToIndex = new Map<string, number>();
  const upsert = (tx: Transaction) => {
    const signals = transactionSignals(tx);
    const index = signals.map((signal) => signalToIndex.get(signal))
      .find((existing): existing is number => existing !== undefined) ?? -1;
    const targetIndex = index === -1 ? merged.length : index;
    if (index === -1) merged.push(tx);
    else merged[index] = { ...merged[index], ...tx };
    for (const signal of signals) signalToIndex.set(signal, targetIndex);
  };
  for (const tx of local) upsert(tx);
  for (const tx of remote) upsert(tx);
  return merged.sort((a, b) => b.timestamp - a.timestamp);
}
