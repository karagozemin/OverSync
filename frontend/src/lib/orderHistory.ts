export interface OrderHistoryItem {
  id?: string;
  orderId?: string;
  onChainOrderId?: string;
  hashlock?: string;
  txHash?: string;
  ethTxHash?: string;
  stellarTxHash?: string;
  timestamp: number;
}

function identityAliases(order: OrderHistoryItem): string[] {
  const aliases = [
    order.id,
    order.orderId,
    order.onChainOrderId,
  ]
    .filter((value): value is string => Boolean(value?.trim()))
    .map((value) => `order:${value.trim().toLowerCase()}`);

  if (order.hashlock?.trim()) aliases.push(`hashlock:${order.hashlock.trim().toLowerCase()}`);

  for (const hash of [order.txHash, order.ethTxHash, order.stellarTxHash]) {
    if (hash?.trim()) aliases.push(`tx:${hash.trim().toLowerCase()}`);
  }

  return [...new Set(aliases)];
}

/** Merge coordinator updates with cached rows and collapse rows sharing an order/hash identity. */
export function reconcileOrderHistory<T extends OrderHistoryItem>(
  current: T[],
  updates: T[],
): T[] {
  const allOrders = [...current, ...updates];
  const parents = allOrders.map((_, index) => index);

  const findRoot = (index: number): number => {
    if (parents[index] !== index) parents[index] = findRoot(parents[index]);
    return parents[index];
  };
  const union = (left: number, right: number) => {
    const leftRoot = findRoot(left);
    const rightRoot = findRoot(right);
    if (leftRoot !== rightRoot) parents[rightRoot] = leftRoot;
  };

  const firstByAlias = new Map<string, number>();
  allOrders.forEach((order, index) => {
    for (const alias of identityAliases(order)) {
      const firstIndex = firstByAlias.get(alias);
      if (firstIndex === undefined) firstByAlias.set(alias, index);
      else union(firstIndex, index);
    }
  });

  const groups = new Map<number, T[]>();
  allOrders.forEach((order, index) => {
    const root = findRoot(index);
    const group = groups.get(root);
    if (group) group.push(order);
    else groups.set(root, [order]);
  });

  return [...groups.values()]
    .map((group) => {
      const merged = { ...group[0] };
      for (const order of group.slice(1)) Object.assign(merged, order);
      if (!merged.id) merged.id = group.find((order) => order.id)?.id;
      return merged;
    })
    .sort((left, right) => right.timestamp - left.timestamp);
}
