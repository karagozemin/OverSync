import { describe, it, expect } from 'vitest';
import type { FillExecution } from '../src/partial-fills.js';
import {
  buildOrderPartialFillProgressReport,
  buildPartialFillProgressReports
} from '../src/partial-fill-report.js';

function makeExecution(overrides: Partial<FillExecution> = {}): FillExecution {
  return {
    fillId: 'fill-1',
    orderId: 'order-a',
    fragmentIndex: 0,
    resolver: '0xSECRET_RESOLVER_ADDRESS_SHOULD_NOT_LEAK',
    fillAmount: '1000',
    auctionPrice: '1000',
    gasCost: '100',
    secretHash: '0xPRIVATE_SECRET_HASH_SHOULD_NOT_LEAK',
    merkleProof: ['0xPROOF_NODE_1_SHOULD_NOT_LEAK', '0xPROOF_NODE_2'],
    status: 'executed',
    ...overrides
  };
}

describe('partial fill progress report (#553)', () => {
  it('counts only confirmed amount when a failed attempt is followed by success', () => {
    const report = buildOrderPartialFillProgressReport(
      'order-a',
      [
        makeExecution({ fillId: 'attempt-1', fragmentIndex: 0, fillAmount: '500', status: 'failed' }),
        makeExecution({ fillId: 'attempt-2', fragmentIndex: 0, fillAmount: '500', status: 'executed' })
      ],
      '1000'
    );

    expect(report.confirmedFilledAmount).toBe('500');
    expect(report.remainingAmount).toBe('500');
    expect(report.statusCounts).toEqual({
      pending: 0,
      executed: 1,
      failed: 1,
      cancelled: 0
    });
    expect(report.fragments[0]?.status).toBe('confirmed');
    expect(report.conflicts).toEqual([]);
    expect(report.duplicateDeliveries).toEqual([]);
    expect(report.hasDiscrepancies).toBe(false);
  });

  it('deduplicates identical deliveries and records duplicateDeliveries explicitly', () => {
    const exec = makeExecution({ fillId: 'dup-1', fragmentIndex: 1, fillAmount: '250', status: 'executed' });
    const report = buildOrderPartialFillProgressReport('order-a', [exec, { ...exec }, { ...exec }], '1000');

    expect(report.confirmedFilledAmount).toBe('250');
    expect(report.remainingAmount).toBe('750');
    expect(report.statusCounts.executed).toBe(1);
    expect(report.duplicateDeliveries).toEqual([
      {
        orderId: 'order-a',
        fragmentIndex: 1,
        attemptId: 'dup-1',
        status: 'executed',
        fillAmount: '250',
        duplicateCount: 2
      }
    ]);
    expect(report.hasDiscrepancies).toBe(true);
  });

  it('reports conflicting successes for the same fragment without summing them', () => {
    const report = buildOrderPartialFillProgressReport(
      'order-a',
      [
        makeExecution({ fillId: 'exec-a', fragmentIndex: 0, fillAmount: '300', status: 'executed' }),
        makeExecution({ fillId: 'exec-b', fragmentIndex: 0, fillAmount: '350', status: 'executed' }),
        makeExecution({ fillId: 'exec-ok', fragmentIndex: 1, fillAmount: '200', status: 'executed' })
      ],
      '1000'
    );

    expect(report.confirmedFilledAmount).toBe('200');
    expect(report.remainingAmount).toBe('800');
    expect(report.fragments[0]?.status).toBe('conflicting');
    expect(report.fragments[0]?.confirmedAmount).toBe('0');
    expect(report.conflicts).toHaveLength(1);
    expect(report.conflicts[0]?.code).toBe('CONFLICTING_FRAGMENT_SUCCESSES');
    expect(report.conflicts[0]?.attemptIds).toEqual(['exec-a', 'exec-b']);
  });

  it('flags conflicting deliveries for the same fillId and excludes them from totals', () => {
    const report = buildOrderPartialFillProgressReport('order-a', [
      makeExecution({ fillId: 'same-id', fragmentIndex: 0, fillAmount: '100', status: 'executed' }),
      makeExecution({ fillId: 'same-id', fragmentIndex: 0, fillAmount: '120', status: 'executed' })
    ]);

    expect(report.confirmedFilledAmount).toBe('0');
    expect(report.conflicts).toHaveLength(1);
    expect(report.conflicts[0]?.code).toBe('CONFLICTING_ATTEMPT_RECORD');
  });

  it('preserves precision above 2^53 across two separate orders and excludes proofs/resolver fields', () => {
    const a1 = '9007199254740993000000001';
    const a2 = '9007199254740993000000002';
    const totalA = '18014398509481986000000003';
    const b1 = '99999999999999999999999999';

    const reports = buildPartialFillProgressReports(
      [
        makeExecution({ orderId: 'order-2', fillId: 'b-1', fragmentIndex: 0, fillAmount: b1 }),
        makeExecution({ orderId: 'order-1', fillId: 'a-1', fragmentIndex: 0, fillAmount: a1 }),
        makeExecution({ orderId: 'order-1', fillId: 'a-2', fragmentIndex: 1, fillAmount: a2 })
      ],
      {
        expectedTotalsByOrderId: {
          'order-1': totalA,
          'order-2': '100000000000000000000000000'
        }
      }
    );

    expect(reports.map((r) => r.orderId)).toEqual(['order-1', 'order-2']);
    expect(reports[0]?.confirmedFilledAmount).toBe(totalA);
    expect(reports[0]?.remainingAmount).toBe('0');
    expect(reports[1]?.confirmedFilledAmount).toBe(b1);
    expect(reports[1]?.remainingAmount).toBe('1');

    const serialized = JSON.stringify(reports);
    expect(serialized).not.toMatch(
      /0xSECRET_RESOLVER_ADDRESS_SHOULD_NOT_LEAK|0xPRIVATE_SECRET_HASH_SHOULD_NOT_LEAK|0xPROOF_NODE_1_SHOULD_NOT_LEAK|merkleProof|secretHash|resolver/
    );
  });
});
