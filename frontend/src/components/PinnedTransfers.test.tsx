import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import PinToggle from './PinToggle';
import PinnedTransfers, { type PinnedTransferRow } from './PinnedTransfers';

const row = (id: string, status = 'completed'): PinnedTransferRow => ({
  id,
  status,
  timestamp: 0,
  amount: '0.5',
  fromToken: 'ETH',
  estimatedAmount: '4500.00',
  toToken: 'XLM',
});

describe('PinToggle', () => {
  it('is a button in the tab order that toggles with Enter and with Space', async () => {
    const user = userEvent.setup();
    const onToggle = vi.fn();
    render(<PinToggle orderId="order_1" pinned={false} onToggle={onToggle} />);

    await user.tab();
    const button = screen.getByRole('button', { name: 'Pin transfer order_1' });
    expect(document.activeElement).toBe(button);
    await user.keyboard('{Enter}');
    await user.keyboard(' ');
    expect(onToggle).toHaveBeenCalledTimes(2);
    expect(onToggle).toHaveBeenCalledWith('order_1', false);
  });

  it('exposes its state: pressed and an "Unpin" name when pinned', () => {
    render(<PinToggle orderId="order_1" pinned onToggle={vi.fn()} />);
    const button = screen.getByRole('button', { name: 'Unpin transfer order_1' });
    expect(button.getAttribute('aria-pressed')).toBe('true');
  });

  it('shortens a long id in its accessible name', () => {
    render(<PinToggle orderId={'0x' + 'ab'.repeat(32)} pinned={false} onToggle={vi.fn()} />);
    expect(screen.getByRole('button', { name: /^Pin transfer 0xabab….*abab$/ })).toBeTruthy();
  });
});

describe('PinnedTransfers', () => {
  it('renders nothing with no pins and nothing to say', () => {
    const { container } = render(<PinnedTransfers pinned={[]} onUnpin={vi.fn()} persistent notice={null} />);
    expect(container.firstChild).toBeNull();
  });

  it('shows pinned rows with their current details', () => {
    render(
      <PinnedTransfers
        pinned={[{ id: 'order_1', row: row('order_1', 'pending') }]}
        onUnpin={vi.fn()}
        persistent
        notice={null}
        formatAge={() => '5m ago'}
      />
    );
    const item = screen.getByTestId('pinned-order_1');
    expect(within(item).getByText('pending')).toBeTruthy();
    expect(item.textContent).toContain('0.5 ETH');
    expect(item.textContent).toContain('4500.00 XLM');
    expect(item.textContent).toContain('5m ago');
  });

  it('keeps a removed order visible as unavailable, and it can be unpinned by keyboard', async () => {
    const user = userEvent.setup();
    const onUnpin = vi.fn();
    render(<PinnedTransfers pinned={[{ id: 'order_gone', row: null }]} onUnpin={onUnpin} persistent notice={null} />);

    expect(screen.getByTestId('pinned-missing-order_gone').textContent).toContain('not in the loaded history');
    await user.tab();
    await user.keyboard('{Enter}');
    expect(onUnpin).toHaveBeenCalledWith('order_gone');
  });

  it('says when pins cannot be saved', () => {
    render(<PinnedTransfers pinned={[{ id: 'order_1', row: row('order_1') }]} onUnpin={vi.fn()} persistent={false} notice={null} />);
    expect(screen.getByTestId('pins-not-saved').textContent).toContain('lost when you reload');
  });

  it('says when the list is full', () => {
    render(<PinnedTransfers pinned={[]} onUnpin={vi.fn()} persistent notice="full" />);
    expect(screen.getByTestId('pins-notice').textContent).toContain('up to 25');
  });
});
