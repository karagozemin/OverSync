import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import PriceRatePanel, { type PriceRatePanelProps } from './PriceRatePanel';

function props(over: Partial<PriceRatePanelProps> = {}): PriceRatePanelProps {
  return {
    rate: 9000,
    ethUsd: 3000,
    xlmUsd: 0.33,
    priceSource: 'coingecko',
    freshness: 'live',
    lastUpdated: new Date('2026-12-21T10:00:00Z'),
    isRefreshing: false,
    error: null,
    onRefresh: vi.fn(),
    ...over,
  };
}

describe('PriceRatePanel', () => {
  it('shows live, with the last successful update time', () => {
    render(<PriceRatePanel {...props()} />);
    expect(screen.getByTestId('price-freshness').textContent).toBe('live');
    expect(screen.getByTestId('price-updated').textContent).toContain('Updated');
    expect(screen.getByText(/1 ETH = 9,000 XLM/)).toBeTruthy();
  });

  it('shows stale distinctly and keeps the last update time', () => {
    render(<PriceRatePanel {...props({ freshness: 'stale', error: 'prices endpoint returned 503' })} />);
    expect(screen.getByTestId('price-freshness').textContent).toBe('stale');
    expect(screen.getByTestId('price-updated').textContent).toContain('Updated');
    expect(screen.getByTestId('price-error').textContent).toContain('showing the last successful rate');
  });

  it('shows fallback with no update time and the hardcoded-estimate warning', () => {
    render(
      <PriceRatePanel
        {...props({ freshness: 'fallback', lastUpdated: null, ethUsd: null, xlmUsd: null, priceSource: null, error: 'down' })}
      />
    );
    expect(screen.getByTestId('price-freshness').textContent).toBe('fallback');
    expect(screen.getByTestId('price-updated').textContent).toBe('No successful update yet');
    expect(screen.getByTestId('price-error').textContent).toContain('Live price feed unreachable');
  });

  it('does not claim "fallback" while the first request is still pending', () => {
    render(<PriceRatePanel {...props({ freshness: 'fallback', lastUpdated: null, isRefreshing: true })} />);
    expect(screen.queryByTestId('price-freshness')).toBeNull();
  });

  it('refresh is a real button: it calls back, and is disabled while refreshing', () => {
    const onRefresh = vi.fn();
    const { rerender } = render(<PriceRatePanel {...props({ onRefresh })} />);
    const button = screen.getByRole('button', { name: 'Refresh price' }) as HTMLButtonElement;
    fireEvent.click(button);
    expect(onRefresh).toHaveBeenCalledTimes(1);

    rerender(<PriceRatePanel {...props({ onRefresh, isRefreshing: true })} />);
    expect((screen.getByRole('button', { name: 'Refresh price' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('Updating...')).toBeTruthy();
  });
});
