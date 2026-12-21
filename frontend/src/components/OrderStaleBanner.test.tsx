import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';
import OrderStaleBanner from './OrderStaleBanner';

describe('OrderStaleBanner', () => {
  it('does not render when order is fresh', () => {
    const { container } = render(
      <OrderStaleBanner freshness={{ label: 'fresh', hint: '' }} />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('renders the current freshness hint for a stale order', () => {
    render(
      <OrderStaleBanner
        freshness={{
          label: 'stale',
          hint: 'Taking longer than expected. Check back soon or refresh to get the latest status.',
        }}
      />,
    );

    expect(screen.getByRole('status')).toHaveTextContent(/Taking longer than expected/);
  });

  it('renders the refund guidance when the timelock has expired', () => {
    render(
      <OrderStaleBanner
        freshness={{
          label: 'refund-eligible',
          hint: 'Timelock expired. You can request a refund now.',
        }}
      />,
    );

    expect(screen.getByRole('status')).toHaveTextContent(/You can request a refund now/);
  });
});
