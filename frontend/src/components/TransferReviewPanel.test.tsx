import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import TransferReviewPanel from './TransferReviewPanel';
import {
  acceptQuote,
  cancelReview,
  confirmReview,
  initialReviewState,
  receiveQuote,
  startReview,
  submissionFailed,
  type TransferDraft,
  type TransferReviewState,
} from '../lib/transferReview';

const draft: TransferDraft = { route: 'eth_to_xlm', amount: '1.5', ethAddress: '0xabc', stellarAddress: 'GAAA' };

/** A small harness wiring the panel to the state machine the way the form does. */
function Harness({ submit, initial }: { submit: () => void; initial?: TransferReviewState }) {
  const [state, setState] = useState(initial ?? startReview(initialReviewState(draft), { valid: true, estimatedAmount: '4000' }));
  return (
    <>
      <TransferReviewPanel
        state={state}
        onConfirm={() => {
          const r = confirmReview(state);
          setState(r.state);
          if (r.started) submit();
        }}
        onBack={() => setState(cancelReview(state))}
        onAcceptQuote={() => setState(acceptQuote(state))}
      />
      <button type="button" onClick={() => setState(submissionFailed(state, 'You rejected the request in your wallet.'))}>
        simulate-rejection
      </button>
      <button type="button" onClick={() => setState(receiveQuote(state, { reviewId: state.reviewId, estimatedAmount: '3900' }))}>
        simulate-new-quote
      </button>
      <output data-testid="phase">{state.phase}</output>
    </>
  );
}

describe('TransferReviewPanel', () => {
  it('shows the route, amounts and accounts that will be signed', () => {
    render(<Harness submit={vi.fn()} />);
    expect(screen.getByText('ETH → XLM')).toBeInTheDocument();
    expect(screen.getByText('1.5 ETH')).toBeInTheDocument();
    expect(screen.getByText('4000 XLM')).toBeInTheDocument();
    expect(screen.getByText('0xabc')).toBeInTheDocument();
  });

  it('submits once when confirm is clicked repeatedly', async () => {
    const submit = vi.fn();
    render(<Harness submit={submit} />);
    const confirm = screen.getByRole('button', { name: 'Confirm and sign' });
    await userEvent.dblClick(confirm);
    await userEvent.click(screen.getByRole('button', { name: /Waiting for wallet/ }));
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('returns to the review after a wallet rejection and keeps the values', async () => {
    render(<Harness submit={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Confirm and sign' }));
    await userEvent.click(screen.getByText('simulate-rejection'));
    expect(screen.getByRole('alert')).toHaveTextContent(/rejected the request/);
    expect(screen.getByText('1.5 ETH')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Confirm and sign' })).toBeEnabled();
  });

  it('back navigation leaves the review and the panel disappears', async () => {
    render(<Harness submit={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByTestId('phase')).toHaveTextContent('editing');
    expect(screen.queryByRole('region', { name: 'Review transfer' })).not.toBeInTheDocument();
  });

  it('requires accepting a changed estimate before confirming', async () => {
    const submit = vi.fn();
    render(<Harness submit={submit} />);
    await userEvent.click(screen.getByText('simulate-new-quote'));
    expect(screen.getByRole('alert')).toHaveTextContent(/estimate changed/);
    expect(screen.queryByRole('button', { name: 'Confirm and sign' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Accept new estimate' }));
    expect(screen.getByText('3900 XLM')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Confirm and sign' }));
    expect(submit).toHaveBeenCalledTimes(1);
  });
});
