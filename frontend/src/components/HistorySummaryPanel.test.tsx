import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import HistorySummaryPanel from './HistorySummaryPanel';
import type { SummaryOrder } from '../lib/historySummary';

const base: SummaryOrder = { id: '1', direction: 'eth-to-xlm', fromToken: 'ETH', amount: '1', status: 'completed' };

describe('HistorySummaryPanel', () => {
  it('renders nothing when there is nothing to summarise', () => {
    const { container } = render(<HistorySummaryPanel orders={[]} hasMore={false} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('shows separate rows per outcome and the exact total', () => {
    render(
      <HistorySummaryPanel
        orders={[base, { ...base, id: '2', status: 'pending', amount: '2' }, { ...base, id: '3', status: 'cancelled', amount: '3' }]}
        hasMore={false}
      />
    );
    const table = screen.getByRole('table');
    expect(within(table).getByText('1.000000000000000000')).toBeInTheDocument();
    expect(within(table).getByText('Pending')).toBeInTheDocument();
    expect(within(table).getByText('Refunded')).toBeInTheDocument();
    expect(screen.queryByText(/Incomplete/)).not.toBeInTheDocument();
  });

  it('flags incomplete history and reports excluded malformed amounts', () => {
    render(<HistorySummaryPanel orders={[base, { ...base, id: '2', amount: 'oops' }]} hasMore />);
    expect(screen.getByText(/Incomplete: more history is available/)).toBeInTheDocument();
    expect(screen.getByText(/1 order has an unreadable amount/)).toBeInTheDocument();
  });
});
