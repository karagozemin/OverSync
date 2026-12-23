import { describe, expect, test } from 'vitest';
import { reconcileOrderHistory } from './orderHistory';

describe('reconcileOrderHistory', () => {
  test('merges different row ids that share a stable transaction hash', () => {
    const cached = {
      id: 'local-order',
      txHash: '0xAbCd',
      timestamp: 100,
      status: 'pending',
      refundTxHash: '0xrefund',
    };
    const coordinatorUpdate = {
      id: 'coordinator-order',
      txHash: '0xabcd',
      timestamp: 200,
      status: 'completed',
    };

    const orders = reconcileOrderHistory([cached], [coordinatorUpdate]);

    expect(orders).toHaveLength(1);
    expect(orders[0]).toMatchObject({
      id: 'coordinator-order',
      status: 'completed',
      refundTxHash: '0xrefund',
    });
  });

  test('merges different rows that share a hashlock', () => {
    const orders = reconcileOrderHistory(
      [{ id: 'local-order', hashlock: '0xAbCd', timestamp: 100, status: 'pending' }],
      [{ id: 'coordinator-order', hashlock: '0xabcd', timestamp: 200, status: 'completed' }],
    );

    expect(orders).toHaveLength(1);
    expect(orders[0]).toMatchObject({ id: 'coordinator-order', status: 'completed' });
  });

  test('collapses duplicate cache and coordinator rows while retaining separate orders', () => {
    const orders = reconcileOrderHistory(
      [
        { id: 'same-order', txHash: '0x01', timestamp: 100, status: 'pending' },
        { id: 'same-order', txHash: '0x01', timestamp: 101, status: 'pending' },
      ],
      [
        { id: 'same-order', txHash: '0x01', timestamp: 200, status: 'completed' },
        { id: 'other-order', txHash: '0x02', timestamp: 150, status: 'pending' },
      ],
    );

    expect(orders).toHaveLength(2);
    expect(orders[0]).toMatchObject({ id: 'same-order', status: 'completed' });
    expect(orders[1].id).toBe('other-order');
  });
});
