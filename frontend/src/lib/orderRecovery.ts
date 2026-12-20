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
  networkMode?: 'testnet' | 'mainnet';
  hashlock?: string;
  onChainOrderId?: string;
  ethTxHash?: string;
  stellarTxHash?: string;
  refundTxHash?: string;
  refundNetwork?: 'ethereum' | 'stellar';
  refundedAt?: number;
  timelockUnixSeconds?: number;
  amountWei?: string;
  htlcContractAddress?: string;
  htlcContractMode?: 'v2-escrow' | 'v1-mainnet-htlc';
  autoRefundFailed?: boolean;
  stellarAddress?: string;
  [key: string]: unknown;
}

export interface RecoveredOrder {
  networkMode?: 'testnet' | 'mainnet';
}

interface CoordinatorOrder {
  id: string;
  direction: 'eth_to_xlm' | 'xlm_to_eth';
  status: string;
  hashlock?: string | null;
  src: {
    chain: 'ethereum' | 'stellar';
    address: string;
    asset: string;
    amount: string;
    orderId?: string | null;
    lockTx?: string | null;
    timelock?: number | null;
  };
  dst: {
    chain: 'ethereum' | 'stellar';
    address: string;
    asset: string;
    amount: string;
    orderId?: string | null;
    lockTx?: string | null;
    timelock?: number | null;
  };
  secret?: {
    revealedTx?: string | null;
  };
  createdAt: number;
  updatedAt: number;
}

function formatAtomicAmount(amount: string, decimals: number): string {
  try {
    const value = BigInt(amount);
    const divisor = 10n ** BigInt(decimals);
    const whole = value / divisor;
    const fraction = (value % divisor).toString().padStart(decimals, '0').replace(/0+$/, '');
    return fraction ? `${whole}.${fraction}` : whole.toString();
  } catch {
    return amount;
  }
}

function networkLabel(
  chain: CoordinatorOrder['src']['chain'],
  address: string,
  networkMode: 'testnet' | 'mainnet'
): string {
  if (chain === 'ethereum') return networkMode === 'testnet' ? 'ETH Sepolia' : 'Ethereum Mainnet';
  return networkMode === 'testnet' && address.startsWith('G') ? 'Stellar Testnet' : 'Stellar Mainnet';
}

function assetSymbol(chain: CoordinatorOrder['src']['chain'], asset: string): string {
  if (asset.toLowerCase() === 'native') return chain === 'ethereum' ? 'ETH' : 'XLM';
  return asset.toUpperCase();
}

function isTransaction(value: unknown): value is Transaction {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === 'string' &&
    typeof record.txHash === 'string' &&
    typeof record.amount === 'string' &&
    (record.direction === 'eth-to-xlm' || record.direction === 'xlm-to-eth') &&
    (record.status === 'pending' ||
      record.status === 'completed' ||
      record.status === 'cancelled' ||
      record.status === 'failed')
  );
}

function isCoordinatorOrder(value: unknown): value is CoordinatorOrder {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const legIsValid = (leg: unknown): leg is CoordinatorOrder['src'] => {
    if (leg === null || typeof leg !== 'object' || Array.isArray(leg)) return false;
    const candidate = leg as Record<string, unknown>;
    return (
      (candidate.chain === 'ethereum' || candidate.chain === 'stellar') &&
      typeof candidate.address === 'string' &&
      typeof candidate.asset === 'string' &&
      typeof candidate.amount === 'string'
    );
  };
  return (
    typeof record.id === 'string' &&
    (record.direction === 'eth_to_xlm' || record.direction === 'xlm_to_eth') &&
    typeof record.status === 'string' &&
    legIsValid(record.src) &&
    legIsValid(record.dst) &&
    typeof record.createdAt === 'number' &&
    typeof record.updatedAt === 'number'
  );
}

export function mapCoordinatorOrderToTransaction(
  order: unknown,
  networkMode: 'testnet' | 'mainnet' = 'testnet'
): Transaction {
  if (isTransaction(order)) return order;
  if (!isCoordinatorOrder(order)) {
    throw new Error('Coordinator returned an invalid order.');
  }

  const record = order;
  const srcDecimals = record.src.chain === 'stellar' ? 7 : 18;
  const dstDecimals = record.dst.chain === 'stellar' ? 7 : 18;
  const refunded = record.status === 'refunded';
  const srcTx = record.src.lockTx ?? undefined;
  const dstTx = record.dst.lockTx ?? undefined;
  const tx: Transaction = {
    id: record.id,
    txHash: srcTx ?? dstTx ?? record.id,
    fromNetwork: networkLabel(record.src.chain, record.src.address, networkMode),
    toNetwork: networkLabel(record.dst.chain, record.dst.address, networkMode),
    fromToken: assetSymbol(record.src.chain, record.src.asset),
    toToken: assetSymbol(record.dst.chain, record.dst.asset),
    amount: formatAtomicAmount(record.src.amount, srcDecimals),
    estimatedAmount: formatAtomicAmount(record.dst.amount, dstDecimals),
    status: refunded
      ? 'cancelled'
      : record.status === 'completed'
        ? 'completed'
        : record.status === 'failed' || record.status === 'expired'
          ? 'failed'
          : 'pending',
    timestamp: record.updatedAt * 1000,
    direction: record.direction === 'eth_to_xlm' ? 'eth-to-xlm' : 'xlm-to-eth',
    networkMode,
    hashlock: record.hashlock ?? undefined,
    onChainOrderId: record.src.orderId ?? record.dst.orderId ?? undefined,
    ethTxHash: record.src.chain === 'ethereum' ? srcTx : dstTx,
    stellarTxHash: record.src.chain === 'stellar' ? srcTx : dstTx,
    refundTxHash: refunded ? record.secret?.revealedTx ?? undefined : undefined,
    timelockUnixSeconds: record.src.timelock ?? record.dst.timelock ?? undefined,
    stellarAddress: record.src.chain === 'stellar' ? record.src.address : record.dst.address,
  };
  return tx;
}

export function isRealHash(hash: string | undefined): boolean {
  if (hash === undefined || hash === '') return true;
  const normalized = hash.toLowerCase();
  return (
    !normalized.startsWith('mock_') &&
    !/^0x0+$/.test(normalized) &&
    normalized !== '0x1234567890abcdef1234567890abcdef12345678'
  );
}

export function isRealTransaction(transaction: Transaction): boolean {
  return [transaction.txHash, transaction.ethTxHash, transaction.stellarTxHash, transaction.refundTxHash]
    .every((hash) => isRealHash(hash));
}

function transactionKeys(transaction: Transaction): Set<string> {
  return new Set(
    [
      transaction.id,
      transaction.hashlock,
      transaction.onChainOrderId,
      transaction.txHash,
      transaction.ethTxHash,
      transaction.stellarTxHash,
    ]
      .filter((value): value is string => Boolean(value))
      .map((value) => value.toLowerCase())
  );
}

export function mergeTransactions(local: Transaction[], remote: Transaction[]): Transaction[] {
  const merged: Transaction[] = [];
  for (const transaction of [...local, ...remote]) {
    const keys = transactionKeys(transaction);
    const duplicates: number[] = [];
    merged.forEach((current, index) => {
      if ([...transactionKeys(current)].some((key) => keys.has(key))) duplicates.push(index);
    });

    if (duplicates.length === 0) {
      merged.push(transaction);
      continue;
    }

    const insertAt = duplicates[0];
    for (const index of duplicates.reverse()) merged.splice(index, 1);
    merged.splice(insertAt, 0, transaction);
  }

  return merged.sort((a, b) => b.timestamp - a.timestamp);
}

export function mergeCoordinatorHistory(
  cached: Transaction[],
  remote: Transaction[]
): Transaction[] {
  const remoteKeys = new Set(remote.flatMap((transaction) => [...transactionKeys(transaction)]));
  const unmatchedCache = cached.filter(
    (transaction) => ![...transactionKeys(transaction)].some((key) => remoteKeys.has(key))
  );
  const byId = new Map<string, Transaction>();
  for (const transaction of [...unmatchedCache, ...remote]) {
    byId.set(transaction.id, transaction);
  }
  return Array.from(byId.values()).sort((a, b) => b.timestamp - a.timestamp);
}

export async function fetchCoordinatorOrders(
  apiBaseUrl: string,
  addresses: { ethAddress?: string; stellarAddress?: string },
  fetchImpl: typeof fetch = fetch
): Promise<Transaction[]> {
  const entries = [
    addresses.ethAddress,
    addresses.stellarAddress,
  ].filter((address): address is string => Boolean(address));
  if (entries.length === 0) return [];

  const outcomes = await Promise.allSettled(
    entries.map(async (address) => {
      const url = new URL('/api/orders/history', apiBaseUrl);
      url.searchParams.set('address', address);
      const response = await fetchImpl(url.toString());
      const body = await response.json().catch(() => null);
      if (!response.ok) {
        throw new Error(
          typeof (body as { message?: unknown } | null)?.message === 'string'
            ? (body as { message: string }).message
            : `Coordinator returned ${response.status}`
        );
      }
      const orders = (body as { transactions?: unknown } | null)?.transactions;
      return Array.isArray(orders)
        ? orders.map((order) => mapCoordinatorOrderToTransaction(order)).filter(isRealTransaction)
        : [];
    })
  );

  const successful = outcomes.filter(
    (outcome): outcome is PromiseFulfilledResult<Transaction[]> => outcome.status === 'fulfilled'
  );
  if (successful.length === 0) {
    const failure = outcomes.find(
      (outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected'
    );
    throw failure?.reason ?? new Error('Coordinator history is unavailable.');
  }
  const byId = new Map<string, Transaction>();
  for (const transaction of successful.flatMap((outcome) => outcome.value)) {
    byId.set(transaction.id, transaction);
  }
  return Array.from(byId.values()).sort((a, b) => b.timestamp - a.timestamp);
}

export const STATUS_TO_STEP: Record<string, number> = {
  pending: 0,
  escrowed: 1,
  secret_submitted: 2,
  claimed: 3,
  completed: 4,
  failed: -1,
};

/**
 * Determines if a status transition should advance the timeline
 * @param currentStep - Current timeline step
 * @param newStatus - New coordinator status
 * @returns true if the timeline should advance
 */
export function shouldAdvanceTimeline(currentStep: number, newStatus: string): boolean {
  const newStep = STATUS_TO_STEP[newStatus];
  return newStep !== undefined && newStep > currentStep;
}

/**
 * Gets the current step from a coordinator status
 * @param status - Coordinator status
 * @returns Timeline step or undefined for unknown statuses
 */
export function getStepFromStatus(status: string): number | undefined {
  return STATUS_TO_STEP[status];
}
