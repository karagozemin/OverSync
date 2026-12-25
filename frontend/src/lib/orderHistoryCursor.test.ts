import { describe, test, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  buildHistoryQuery,
  filterTransactionsByDateRange,
  historyErrorFromResponse,
  isWithinDateRange,
  localDateRangeToUnix,
  mergeHistoryPage,
  readHistoryPage,
} from './orderHistoryCursor';

const USER = '0x1111111111111111111111111111111111111111';
const STELLAR = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB422';

describe('buildHistoryQuery', () => {
  test('always declares the network so a cursor can be bound to it', () => {
    const query = buildHistoryQuery({ ethAddress: USER, network: 'testnet' });
    expect(new URLSearchParams(query).get('network')).toBe('testnet');
  });

  test('sends no cursor on the first page', () => {
    const query = buildHistoryQuery({ ethAddress: USER, network: 'testnet' });
    expect(new URLSearchParams(query).has('cursor')).toBe(false);
  });

  test('echoes the coordinator cursor back unchanged', () => {
    const opaque = 'eyJ2IjoxLCJjIjoxNzAwMDAwMDAwMCwicCI6ImFhYWFhIn0';
    const query = buildHistoryQuery({ ethAddress: USER, network: 'testnet', cursor: opaque });
    expect(new URLSearchParams(query).get('cursor')).toBe(opaque);
  });

  test('ignores a null cursor', () => {
    const query = buildHistoryQuery({ ethAddress: USER, network: 'mainnet', cursor: null });
    expect(new URLSearchParams(query).has('cursor')).toBe(false);
  });

  test('carries both addresses when the user has one of each', () => {
    const params = new URLSearchParams(
      buildHistoryQuery({ ethAddress: USER, stellarAddress: STELLAR, network: 'testnet' })
    );
    expect(params.get('eth')).toBe(USER);
    expect(params.get('stellar')).toBe(STELLAR);
  });
});

describe('readHistoryPage', () => {
  test('reads the next cursor as an opaque string', () => {
    const page = readHistoryPage({
      transactions: [{ id: 'a' }],
      pagination: { limit: 5, count: 1, hasMore: true, nextCursor: 'opaque-token' },
    });
    expect(page.nextCursor).toBe('opaque-token');
    expect(page.hasMore).toBe(true);
  });

  test('treats a missing nextCursor as the end of history', () => {
    const page = readHistoryPage({ transactions: [{ id: 'a' }], pagination: { hasMore: true } });
    expect(page.nextCursor).toBeNull();
    expect(page.hasMore).toBe(false);
  });

  test('tolerates a response with no pagination block', () => {
    const page = readHistoryPage({ transactions: [{ id: 'a' }] });
    expect(page.orders).toHaveLength(1);
    expect(page.hasMore).toBe(false);
  });

  test('tolerates a non-array transactions field', () => {
    expect(readHistoryPage({ transactions: null }).orders).toEqual([]);
  });
});

describe('historyErrorFromResponse', () => {
  test('passes the coordinator reason through for an invalid cursor', () => {
    const err = historyErrorFromResponse(400, {
      error: 'invalid_cursor',
      reason: 'network_mismatch',
      message: 'Cursor was issued for a different network',
    });
    expect(err.status).toBe(400);
    expect(err.code).toBe('network_mismatch');
    expect(err.message).toBe('Cursor was issued for a different network');
  });

  test('falls back to a readable message for other failures', () => {
    expect(historyErrorFromResponse(500, {}).message).toBe('Coordinator returned 500');
  });

  test('handles a non-JSON body', () => {
    expect(historyErrorFromResponse(502, null).message).toBe('Coordinator returned 502');
  });
});

describe('mergeHistoryPage', () => {
  test('keys orders by id so a shifted row appears once', () => {
    const merged = mergeHistoryPage(
      [{ id: 'a', n: 1 }, { id: 'b', n: 1 }],
      [{ id: 'b', n: 1 }, { id: 'c', n: 1 }]
    );
    expect(merged.map((o) => o.id)).toEqual(['a', 'b', 'c']);
  });

  test('lets a later page win over an earlier one', () => {
    const merged = mergeHistoryPage([{ id: 'a', n: 1 }], [{ id: 'a', n: 2 }]);
    expect(merged).toEqual([{ id: 'a', n: 2 }]);
  });

  test('drops rows with no usable id', () => {
    const merged = mergeHistoryPage([{ id: '' }, { id: 'a' }] as Array<{ id: string }>);
    expect(merged.map((o) => o.id)).toEqual(['a']);
  });

  test('returns an empty list for no pages', () => {
    expect(mergeHistoryPage()).toEqual([]);
  });
});

describe('date range helpers', () => {
  test('buildHistoryQuery sends from/to only when set', () => {
    const unbounded = new URLSearchParams(
      buildHistoryQuery({ ethAddress: USER, network: 'testnet' })
    );
    expect(unbounded.has('from')).toBe(false);
    expect(unbounded.has('to')).toBe(false);

    const bounded = new URLSearchParams(
      buildHistoryQuery({ ethAddress: USER, network: 'testnet', from: 100, to: 200 })
    );
    expect(bounded.get('from')).toBe('100');
    expect(bounded.get('to')).toBe('200');
  });

  test('turns inclusive local dates into a half-open UTC interval', () => {
    const parsed = localDateRangeToUnix({ fromDate: '2024-03-10', toDate: '2024-03-11' });
    expect(parsed.error).toBeNull();
    expect(parsed.active).toBe(true);
    expect(parsed.range).toEqual({
      from: Math.floor(new Date(2024, 2, 10).getTime() / 1000),
      to: Math.floor(new Date(2024, 2, 12).getTime() / 1000),
    });
  });

  test('accepts only one bound and reports inactive for empty input', () => {
    expect(localDateRangeToUnix({})).toEqual({ range: null, error: null, active: false });
    expect(localDateRangeToUnix({ fromDate: '', toDate: '' }).active).toBe(false);

    const fromOnly = localDateRangeToUnix({ fromDate: '2024-03-10' });
    expect(fromOnly.range).toEqual({ from: Math.floor(new Date(2024, 2, 10).getTime() / 1000) });
    expect('to' in (fromOnly.range ?? {})).toBe(false);

    const toOnly = localDateRangeToUnix({ toDate: '2024-03-10' });
    expect(toOnly.range).toEqual({ to: Math.floor(new Date(2024, 2, 11).getTime() / 1000) });
    expect('from' in (toOnly.range ?? {})).toBe(false);
  });

  test('rejects invalid calendar dates and reversed ranges', () => {
    expect(localDateRangeToUnix({ fromDate: '2024-02-30' }).error).toMatch(/from date/i);
    expect(localDateRangeToUnix({ toDate: 'not-a-date' }).error).toMatch(/to date/i);
    expect(localDateRangeToUnix({ fromDate: '2024-03-12', toDate: '2024-03-11' }).error).toMatch(
      /on or before/i
    );
  });

  test('handles 23-hour and 25-hour DST days in America/New_York', () => {
    // The jsdom test environment fixes its timezone at startup, so run the
    // real helper in a child process with TZ set to a DST zone.
    const moduleUrl = pathToFileURL(resolve(process.cwd(), 'src/lib/orderHistoryCursor.ts')).href;
    const script = `
      import { localDateRangeToUnix } from ${JSON.stringify(moduleUrl)};
      const spring = localDateRangeToUnix({ fromDate: '2024-03-10', toDate: '2024-03-10' });
      const fall = localDateRangeToUnix({ fromDate: '2024-11-03', toDate: '2024-11-03' });
      console.log(JSON.stringify({ spring: spring.range, fall: fall.range }));
    `;
    const output = execFileSync(
      process.execPath,
      ['--experimental-transform-types', '--input-type=module', '-e', script],
      {
        env: { ...process.env, TZ: 'America/New_York' },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }
    );
    const parsed = JSON.parse(output) as {
      spring: { from: number; to: number };
      fall: { from: number; to: number };
    };

    // 2024-03-10: clocks spring forward; local day is 23 hours long.
    expect(parsed.spring).toEqual({
      from: Date.UTC(2024, 2, 10, 5) / 1000,
      to: Date.UTC(2024, 2, 11, 4) / 1000,
    });
    expect(parsed.spring.to - parsed.spring.from).toBe(23 * 60 * 60);

    // 2024-11-03: clocks fall back; local day is 25 hours long.
    expect(parsed.fall).toEqual({
      from: Date.UTC(2024, 10, 3, 4) / 1000,
      to: Date.UTC(2024, 10, 4, 5) / 1000,
    });
    expect(parsed.fall.to - parsed.fall.from).toBe(25 * 60 * 60);
  });

  test('filters local transactions at exact boundaries', () => {
    const range = { from: 100, to: 200 };
    const items = [
      { id: 'before', timestamp: 99_999 },
      { id: 'at-from', timestamp: 100_000 },
      { id: 'inside', timestamp: 150_000 },
      { id: 'almost-to', timestamp: 199_999 },
      { id: 'at-to', timestamp: 200_000 },
    ];
    expect(filterTransactionsByDateRange(items, range).map((i) => i.id)).toEqual([
      'at-from',
      'inside',
      'almost-to',
    ]);
    expect(isWithinDateRange(100_000, range)).toBe(true);
    expect(isWithinDateRange(200_000, range)).toBe(false);
    expect(isWithinDateRange(50_000, null)).toBe(true);
  });
});
