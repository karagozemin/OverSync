import { describe, expect, test } from 'vitest';
import {
  MAX_CHECK_HISTORY,
  appendCheck,
  buildPublicSummary,
  classifyHttpStatus,
  historyForNetwork,
  type CheckRecord,
} from './backendDiagnostics';

const T0 = Date.parse('2026-12-21T10:00:00.000Z');

function record(overrides: Partial<CheckRecord> = {}): CheckRecord {
  return { observedAt: T0, network: 'testnet', outcome: 'reachable', reason: 'ok', ...overrides };
}

describe('classifyHttpStatus', () => {
  test('keeps only the class of the status', () => {
    expect(classifyHttpStatus(404)).toBe('http-4xx');
    expect(classifyHttpStatus(429)).toBe('http-4xx');
    expect(classifyHttpStatus(500)).toBe('http-5xx');
    expect(classifyHttpStatus(503)).toBe('http-5xx');
    expect(classifyHttpStatus(302)).toBe('http-other');
    expect(classifyHttpStatus(600)).toBe('http-other');
  });
});

describe('appendCheck', () => {
  test('puts the newest first and keeps at most the retention limit', () => {
    let history: CheckRecord[] = [];
    for (let i = 0; i < MAX_CHECK_HISTORY + 3; i += 1) {
      history = appendCheck(history, record({ observedAt: T0 + i * 1000 }));
    }
    expect(history).toHaveLength(MAX_CHECK_HISTORY);
    expect(history[0].observedAt).toBe(T0 + (MAX_CHECK_HISTORY + 2) * 1000);
    expect(history[MAX_CHECK_HISTORY - 1].observedAt).toBe(T0 + 3 * 1000);
  });

  test('does not mutate the history it is given', () => {
    const before = [record()];
    const after = appendCheck(before, record({ observedAt: T0 + 1 }));
    expect(before).toHaveLength(1);
    expect(after).toHaveLength(2);
  });

  test('a record for another network replaces, not joins, the existing history', () => {
    const history = appendCheck(
      [record({ observedAt: T0 }), record({ observedAt: T0 + 1 })],
      record({ observedAt: T0 + 2, network: 'mainnet' }),
    );
    expect(history.map((entry) => entry.network)).toEqual(['mainnet']);
  });
});

describe('historyForNetwork', () => {
  test('returns only the records of that network', () => {
    const history = [record({ network: 'mainnet' }), record({ network: 'testnet', observedAt: T0 + 1 })];
    expect(historyForNetwork(history, 'testnet').map((entry) => entry.observedAt)).toEqual([T0 + 1]);
    expect(historyForNetwork(history, 'mainnet')).toHaveLength(1);
  });
});

describe('buildPublicSummary', () => {
  const now = Date.parse('2026-12-21T10:05:00.000Z');

  test('lists the network, status and recent checks with their times', () => {
    const summary = buildPublicSummary({
      network: 'testnet',
      status: 'unavailable',
      now,
      history: [
        record({ observedAt: T0 + 60_000, outcome: 'unavailable', reason: 'timeout' }),
        record({ observedAt: T0 }),
      ],
    });

    expect(summary).toBe(
      [
        'OverSync backend diagnostic summary',
        'Network: testnet',
        'Status: unavailable',
        'Generated: 2026-12-21T10:05:00.000Z',
        'Recent checks (newest first, up to 5):',
        '1. 2026-12-21T10:01:00.000Z unavailable timeout',
        '2. 2026-12-21T10:00:00.000Z reachable ok',
      ].join('\n'),
    );
  });

  test('says so when nothing has been recorded', () => {
    const summary = buildPublicSummary({ network: 'mainnet', status: 'checking', now, history: [] });
    expect(summary).toContain('Network: mainnet');
    expect(summary).toContain('Recent checks: none recorded yet');
  });

  test('leaves out records that belong to another network', () => {
    const summary = buildPublicSummary({
      network: 'mainnet',
      status: 'reachable',
      now,
      history: [record({ network: 'testnet', outcome: 'unavailable', reason: 'timeout' })],
    });
    expect(summary).toContain('none recorded yet');
    expect(summary).not.toContain('timeout');
  });

  test('never prints a field that is not one of the known values', () => {
    const hostile = {
      observedAt: 'https://coordinator.internal/health',
      network: 'testnet',
      outcome: 'GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUVW',
      reason: 'connect ECONNREFUSED https://coordinator.internal/health 0xdeadbeefdeadbeef',
    } as unknown as CheckRecord;

    const summary = buildPublicSummary({
      network: 'testnet',
      status: 'https://evil.example' as never,
      now: Number.NaN,
      history: [hostile],
    });

    expect(summary).not.toMatch(/https?:|:\/\/|coordinator\.internal|ECONNREFUSED|0xdead|GABCDEFG|evil\.example/);
    expect(summary).toContain('Status: unknown');
    expect(summary).toContain('Generated: unknown time');
    expect(summary).toContain('1. unknown time unknown unknown');
  });

  test('is the same for the same input', () => {
    const input = { network: 'testnet' as const, status: 'reachable' as const, now, history: [record()] };
    expect(buildPublicSummary(input)).toBe(buildPublicSummary(input));
  });
});
