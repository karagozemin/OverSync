import { describe, test, expect, vi } from 'vitest';
import { buildHtlcReceipt, parseHtlcReceipt } from './parseHtlcReceipt';
import { decodeEventLog } from 'viem';

vi.mock('viem', async () => {
  const actual = await vi.importActual('viem');
  return {
    ...actual,
    decodeEventLog: vi.fn(),
  };
});

describe('parseHtlcReceipt', () => {
  test('returns null for empty logs', () => {
    expect(parseHtlcReceipt([])).toBeNull();
    expect(parseHtlcReceipt(null)).toBeNull();
  });

  describe('buildHtlcReceipt', () => {
    test('renders a partial receipt when one public reference is invalid', () => {
      const stellarTxHash = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b0';
      const receipt = buildHtlcReceipt({
        orderId: '42',
        direction: 'eth-to-xlm',
        amount: '1',
        fromToken: 'ETH',
        toToken: 'XLM',
        estimatedAmount: '1',
        status: 'pending',
        ethTxHash: '0xinvalid',
        stellarTxHash,
      });

      expect(receipt.lockTx).toBeNull();
      expect(receipt.claimTx).toMatchObject({
        hash: stellarTxHash,
        label: 'Stellar Expert',
        url: `https://stellar.expert/explorer/testnet/tx/${stellarTxHash}`,
      });
      expect(receipt.orderId).toBe('42');
    });
  });

  test('parses v2 HTLCEscrow event successfully', () => {
    const mockLog = {
      address: '0xcontract',
      topics: ['0x1', '0x2'],
      data: '0xdata',
    };

    vi.mocked(decodeEventLog).mockReturnValue({
      eventName: 'OrderCreated',
      args: {
        orderId: BigInt(42),
        amount: BigInt(1000),
        timelock: BigInt(1700000000),
      },
    } as any);

    const result = parseHtlcReceipt([mockLog]);

    expect(result).toEqual({
      contractMode: 'v2-escrow',
      contractAddress: '0xcontract',
      orderId: '42',
      amountWei: '1000',
      timelockUnixSeconds: 1700000000,
    });
  });

  test('parses v1 MainnetHTLC event successfully if v2 fails', () => {
    const mockLog = {
      address: '0xcontract',
      topics: ['0x1', '0x2'],
      data: '0xdata',
    };

    // First call (v2) throws
    vi.mocked(decodeEventLog).mockImplementationOnce(() => {
      throw new Error('not v2');
    });

    // Second call (v1) succeeds
    vi.mocked(decodeEventLog).mockReturnValueOnce({
      eventName: 'OrderCreated',
      args: {
        orderId: '0xorderid',
        amount: BigInt(2000),
        timelock: BigInt(1800000000),
      },
    } as any);

    const result = parseHtlcReceipt([mockLog]);

    expect(result).toEqual({
      contractMode: 'v1-mainnet-htlc',
      contractAddress: '0xcontract',
      orderId: '0xorderid',
      amountWei: '2000',
      timelockUnixSeconds: 1800000000,
    });
  });
});
