import { describe, expect, it } from 'vitest';
import {
  acceptHistoryPage,
  historyScopeKey,
  resetHistory,
  summarizeHistory,
  type SummaryOrder,
} from './historySummary';

function order(id: string, overrides: Partial<SummaryOrder> = {}): SummaryOrder {
  return { id, direction: 'eth-to-xlm', fromToken: 'ETH', amount: '1', status: 'completed', ...overrides };
}

function find(summary: ReturnType<typeof summarizeHistory>, asset: string, direction: string, outcome: string) {
  return summary.groups.find((g) => g.asset === asset && g.direction === direction && g.outcome === outcome);
}

describe('summarizeHistory', () => {
  it('groups by asset, direction and outcome without mixing assets', () => {
    const s = summarizeHistory(
      [
        order('1', { amount: '1.5' }),
        order('2', { amount: '0.25' }),
        order('3', { fromToken: 'XLM', direction: 'xlm-to-eth', amount: '100' }),
        order('4', { status: 'pending', amount: '2' }),
        order('5', { status: 'cancelled', amount: '3' }),
      ],
      false
    );
    expect(find(s, 'ETH', 'eth-to-xlm', 'completed')).toMatchObject({ count: 2, total: '1.750000000000000000' });
    expect(find(s, 'XLM', 'xlm-to-eth', 'completed')).toMatchObject({ count: 1, total: '100.0000000' });
    expect(find(s, 'ETH', 'eth-to-xlm', 'pending')?.total).toBe('2.000000000000000000');
    expect(find(s, 'ETH', 'eth-to-xlm', 'refunded')?.total).toBe('3.000000000000000000');
    expect(s).toMatchObject({ counted: 5, malformed: 0, duplicates: 0, incomplete: false });
  });

  it('keeps completed volume apart from pending and refunded amounts', () => {
    const s = summarizeHistory(
      [order('1', { amount: '5' }), order('2', { amount: '7', status: 'pending' }), order('3', { amount: '9', status: 'cancelled' })],
      false
    );
    expect(find(s, 'ETH', 'eth-to-xlm', 'completed')?.atomic).toBe(5n * 10n ** 18n);
  });

  it('handles mixed token precisions exactly', () => {
    const s = summarizeHistory(
      [
        order('1', { fromToken: 'USDC', amount: '0.000001' }),
        order('2', { fromToken: 'USDC', amount: '0.000002' }),
        order('3', { fromToken: 'WBTC', amount: '0.00000001' }),
        order('4', { fromToken: 'XLM', direction: 'xlm-to-eth', amount: '0.0000001' }),
      ],
      false
    );
    expect(find(s, 'USDC', 'eth-to-xlm', 'completed')).toMatchObject({ atomic: 3n, total: '0.000003' });
    expect(find(s, 'WBTC', 'eth-to-xlm', 'completed')?.atomic).toBe(1n);
    expect(find(s, 'XLM', 'xlm-to-eth', 'completed')?.atomic).toBe(1n);
  });

  it('sums very large amounts without rounding', () => {
    const big = '123456789012345678901234567890.123456789012345678';
    const s = summarizeHistory([order('1', { amount: big }), order('2', { amount: '0.000000000000000001' })], false);
    expect(find(s, 'ETH', 'eth-to-xlm', 'completed')?.total).toBe('123456789012345678901234567890.123456789012345679');
  });

  it('excludes malformed amounts and unknown assets from totals and counts them', () => {
    const s = summarizeHistory(
      [
        order('1', { amount: '1' }),
        order('2', { amount: 'abc' }),
        order('3', { amount: '-5' }),
        order('4', { amount: '1e-7' }),
        order('5', { amount: '0.0000001', fromToken: 'USDC' }), // finer than USDC allows
        order('6', { fromToken: 'DOGE' }),
        order('7', { amount: undefined as unknown as string }),
      ],
      false
    );
    expect(s.counted).toBe(1);
    expect(s.malformed).toBe(6);
    expect(find(s, 'ETH', 'eth-to-xlm', 'completed')?.total).toBe('1.000000000000000000');
  });

  it('counts an order once when pages overlap', () => {
    const s = summarizeHistory([order('1'), order('2'), order('2'), order('3'), order('1')], false);
    expect(s).toMatchObject({ counted: 3, duplicates: 2 });
    expect(find(s, 'ETH', 'eth-to-xlm', 'completed')?.count).toBe(3);
  });

  it('marks the summary incomplete while another page exists', () => {
    expect(summarizeHistory([order('1')], true).incomplete).toBe(true);
    expect(summarizeHistory([order('1')], false).incomplete).toBe(false);
  });

  it('is deterministic regardless of input order', () => {
    const rows = [order('1', { fromToken: 'XLM', direction: 'xlm-to-eth' }), order('2'), order('3', { status: 'pending' })];
    const a = summarizeHistory(rows, false);
    const b = summarizeHistory([...rows].reverse(), false);
    expect(a.groups.map((g) => [g.asset, g.direction, g.outcome])).toEqual(
      b.groups.map((g) => [g.asset, g.direction, g.outcome])
    );
  });

  it('treats an inherited property name as an unknown asset', () => {
    expect(summarizeHistory([order('1', { fromToken: 'constructor' })], false).malformed).toBe(1);
  });
});

describe('page accumulation', () => {
  const scopeA = historyScopeKey({ ethAddress: '0xAbC', stellarAddress: 'G1', network: 'testnet' });
  const scopeB = historyScopeKey({ ethAddress: '0xDEF', stellarAddress: 'G1', network: 'testnet' });

  it('derives a different scope for another wallet or network', () => {
    expect(scopeA).not.toBe(scopeB);
    expect(scopeA).not.toBe(historyScopeKey({ ethAddress: '0xAbC', stellarAddress: 'G1', network: 'mainnet' }));
    expect(scopeA).toBe(historyScopeKey({ ethAddress: '0xabc', stellarAddress: 'G1', network: 'testnet' }));
  });

  it('appends later pages and replaces on a refresh', () => {
    let h = resetHistory(scopeA);
    h = acceptHistoryPage(h, { scope: scopeA, orders: [order('1'), order('2')], hasMore: true, replace: true });
    h = acceptHistoryPage(h, { scope: scopeA, orders: [order('2'), order('3')], hasMore: false, replace: false });
    expect(h.orders.map((o) => o.id)).toEqual(['1', '2', '3']);
    expect(h.hasMore).toBe(false);
    h = acceptHistoryPage(h, { scope: scopeA, orders: [order('1')], hasMore: true, replace: true });
    expect(h.orders.map((o) => o.id)).toEqual(['1']);
  });

  it('drops a page that resolves after the wallet changed during loading', () => {
    let h = resetHistory(scopeA);
    const slow = { scope: scopeA, orders: [order('a1', { amount: '50' })], hasMore: false, replace: true };
    h = resetHistory(scopeB); // wallet switched while the request was in flight
    h = acceptHistoryPage(h, slow);
    expect(h.orders).toEqual([]);
    expect(summarizeHistory(h.orders, h.hasMore).counted).toBe(0);
    h = acceptHistoryPage(h, { scope: scopeB, orders: [order('b1')], hasMore: false, replace: true });
    expect(h.orders.map((o) => o.id)).toEqual(['b1']);
  });

  it('starts empty after a reset so no previous totals survive', () => {
    expect(resetHistory(scopeA)).toEqual({ scope: scopeA, orders: [], hasMore: false });
  });
});
