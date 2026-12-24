import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import HtlcReceiptCard from './HtlcReceiptCard';
import { buildHtlcReceipt, type HtlcReceiptData } from '../lib/parseHtlcReceipt';

const ETH_TX = '0x' + 'a'.repeat(64);
const STELLAR_TX = 'b'.repeat(64);
const ETH_REFUND = '0x' + 'c'.repeat(64);

function receipt(overrides: Partial<Parameters<typeof buildHtlcReceipt>[0]> = {}): HtlcReceiptData {
  return buildHtlcReceipt({
    orderId: 'order-123',
    direction: 'eth-to-xlm',
    amount: '1.5',
    fromToken: 'ETH',
    toToken: 'XLM',
    estimatedAmount: '15000',
    status: 'completed',
    ethTxHash: ETH_TX,
    stellarTxHash: STELLAR_TX,
    generatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  });
}

afterEach(() => {
  document.body.classList.remove('receipt-print-mode');
  vi.restoreAllMocks();
});

describe('HtlcReceiptCard public receipt', () => {
  it('renders both directions with labelled chain references and explorer links', () => {
    const ethToXlm = render(<HtlcReceiptCard receipt={receipt()} />);

    expect(screen.getByText('Public Transfer Receipt')).toBeInTheDocument();
    expect(screen.getByTestId('receipt-status')).toHaveTextContent('Completed');
    expect(screen.getByText('1.5 ETH')).toBeInTheDocument();
    expect(screen.getByText('15000 XLM')).toBeInTheDocument();
    expect(screen.getByText('Lock')).toBeInTheDocument();
    expect(screen.getByText('Claim')).toBeInTheDocument();
    expect(screen.getByTestId('receipt-lock-hash')).toHaveTextContent(ETH_TX);
    expect(screen.getByTestId('receipt-claim-hash')).toHaveTextContent(STELLAR_TX);

    const lockLink = ethToXlm.container.querySelector(
      `a[href="https://sepolia.etherscan.io/tx/${ETH_TX}"]`,
    );
    const claimLink = ethToXlm.container.querySelector(
      `a[href="https://stellar.expert/explorer/testnet/tx/${STELLAR_TX}"]`,
    );
    expect(lockLink).toHaveTextContent('Etherscan');
    expect(claimLink).toHaveTextContent('Stellar Expert');

    ethToXlm.unmount();

    const xlmToEth = render(
      <HtlcReceiptCard
        receipt={receipt({
          direction: 'xlm-to-eth',
          amount: '250.25',
          fromToken: 'XLM',
          toToken: 'ETH',
          estimatedAmount: '0.025',
        })}
      />,
    );

    expect(screen.getByText('250.25 XLM')).toBeInTheDocument();
    expect(screen.getByText('0.025 ETH')).toBeInTheDocument();
    expect(screen.getByTestId('receipt-lock-hash')).toHaveTextContent(STELLAR_TX);
    expect(screen.getByTestId('receipt-claim-hash')).toHaveTextContent(ETH_TX);
    expect(
      xlmToEth.container.querySelector(`a[href="https://stellar.expert/explorer/testnet/tx/${STELLAR_TX}"]`),
    ).toHaveTextContent('Stellar Expert');
    expect(
      xlmToEth.container.querySelector(`a[href="https://sepolia.etherscan.io/tx/${ETH_TX}"]`),
    ).toHaveTextContent('Etherscan');
  });

  it('shows explicit incomplete states when references are missing', () => {
    render(
      <HtlcReceiptCard
        receipt={receipt({
          status: 'pending',
          ethTxHash: undefined,
          stellarTxHash: undefined,
        })}
      />,
    );

    expect(screen.getByTestId('receipt-status')).toHaveTextContent('Pending confirmation');
    expect(screen.getByTestId('receipt-lock-missing')).toHaveTextContent('Reference not available');
    expect(screen.getByTestId('receipt-claim-missing')).toHaveTextContent('Reference not available');
    expect(screen.getByText('Incomplete details')).toBeInTheDocument();
    expect(screen.getByText(/Lock transaction reference is not available yet/i)).toBeInTheDocument();
    expect(screen.getByText(/Claim transaction reference is not available yet/i)).toBeInTheDocument();
  });

  it('renders a refund reference for refunded transfers', () => {
    const { container } = render(
      <HtlcReceiptCard
        receipt={receipt({
          status: 'cancelled',
          refundTxHash: ETH_REFUND,
          refundNetwork: 'ethereum',
        })}
      />,
    );

    expect(screen.getByTestId('receipt-status')).toHaveTextContent('Refunded');
    expect(screen.getByTestId('receipt-refund-hash')).toHaveTextContent(ETH_REFUND);
    expect(
      container.querySelector(`a[href="https://sepolia.etherscan.io/tx/${ETH_REFUND}"]`),
    ).toHaveTextContent('Etherscan');
  });

  it('renders long references and amounts without truncating the public data', () => {
    const longOrderId = 'o'.repeat(80);
    const longEthAmount = '1234567890123456789012345678901234567890.123456789012345678';
    const longXlmAmount = '98765432109876543210.1234567';

    render(
      <HtlcReceiptCard
        receipt={receipt({
          orderId: longOrderId,
          amount: longEthAmount,
          estimatedAmount: longXlmAmount,
        })}
      />,
    );

    expect(screen.getByText(longOrderId)).toBeInTheDocument();
    expect(screen.getByText(`${longEthAmount} ETH`)).toBeInTheDocument();
    expect(screen.getByText(`${longXlmAmount} XLM`)).toBeInTheDocument();
    expect(screen.getByTestId('receipt-lock-hash')).toHaveTextContent(ETH_TX);
  });

  it('never renders secrets or private fields passed alongside the public data', () => {
    const secret = 'S' + 'A'.repeat(55);
    const preimage = '0xdeadbeefpreimage';
    const privateNote = 'internal-support-note';
    const params = {
      orderId: 'order-123',
      direction: 'eth-to-xlm' as const,
      amount: '1.5',
      fromToken: 'ETH',
      toToken: 'XLM',
      estimatedAmount: '15000',
      status: 'completed' as const,
      ethTxHash: ETH_TX,
      stellarTxHash: STELLAR_TX,
      secret,
      preimage,
      privateNote,
      rawResponse: 'raw-coordinator-payload',
    };

    const { container } = render(<HtlcReceiptCard receipt={buildHtlcReceipt(params as never)} />);
    const text = container.textContent ?? '';

    expect(text).not.toContain(secret);
    expect(text).not.toContain(preimage);
    expect(text).not.toContain(privateNote);
    expect(text).not.toContain('raw-coordinator-payload');
  });

  it('refuses to print a secret-shaped order reference', () => {
    const secret = 'S' + 'A'.repeat(55);
    const { container } = render(<HtlcReceiptCard receipt={receipt({ orderId: secret })} />);

    expect(container.textContent).not.toContain(secret);
    expect(screen.getByText('Unavailable on this public receipt')).toBeInTheDocument();
    expect(screen.getByText(/Order reference is unavailable/i)).toBeInTheDocument();
  });

  it('isolates the receipt for printing and restores the page afterwards', async () => {
    const printSpy = vi.spyOn(window, 'print').mockImplementation(() => {});
    render(
      <div>
        <p>Unrelated page content</p>
        <HtlcReceiptCard receipt={receipt()} />
      </div>,
    );

    expect(screen.getByText('Unrelated page content')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Print receipt' }));

    expect(printSpy).toHaveBeenCalledTimes(1);
    expect(document.body).toHaveClass('receipt-print-mode');
    expect(screen.getByTestId('htlc-receipt')).toHaveClass('receipt-print-active');

    act(() => {
      window.dispatchEvent(new Event('afterprint'));
    });

    expect(document.body).not.toHaveClass('receipt-print-mode');
    expect(screen.getByTestId('htlc-receipt')).not.toHaveClass('receipt-print-active');
  });
});

describe('HtlcReceiptCard amount comparison (#554)', () => {
  it('shows exact breakdown and clears it when switching selected transfer', () => {
    const first = buildHtlcReceipt({
      orderId: 'order-a',
      direction: 'eth-to-xlm',
      amount: '1',
      fromToken: 'ETH',
      toToken: 'XLM',
      estimatedAmount: '100.0000001',
      destinationNetwork: 'stellar-testnet',
      status: 'completed',
      ethTxHash: '0x' + '1'.repeat(64),
      stellarTxHash: '2'.repeat(64),
      savedEstimate: {
        orderId: 'order-a',
        asset: 'XLM',
        network: 'stellar-testnet',
        amount: '100.0000001',
      },
      recordedAmount: {
        orderId: 'order-a',
        asset: 'XLM',
        network: 'stellar-testnet',
        amount: '100.0000000',
      },
    });

    const { rerender } = render(<HtlcReceiptCard receipt={first} />);
    expect(screen.getByText('Below estimate')).toBeInTheDocument();
    expect(screen.getByText('-0.0000001 XLM')).toBeInTheDocument();

    const second = buildHtlcReceipt({
      orderId: 'order-b',
      direction: 'xlm-to-eth',
      amount: '50',
      fromToken: 'XLM',
      toToken: 'ETH',
      estimatedAmount: '0.5',
      destinationNetwork: 'ethereum-sepolia',
      status: 'completed',
      ethTxHash: '0x' + '3'.repeat(64),
      stellarTxHash: '4'.repeat(64),
      savedEstimate: null,
      recordedAmount: {
        orderId: 'order-b',
        asset: 'ETH',
        network: 'ethereum-sepolia',
        amount: '0.500000000000000000',
      },
    });

    rerender(<HtlcReceiptCard receipt={second} />);
    expect(screen.getByText('Comparison unavailable')).toBeInTheDocument();
    expect(screen.queryByText('-0.0000001 XLM')).not.toBeInTheDocument();
    expect(screen.queryByText('Below estimate')).not.toBeInTheDocument();
  });
});
