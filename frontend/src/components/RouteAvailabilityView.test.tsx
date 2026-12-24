import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi, beforeEach, describe, test, expect } from 'vitest';
import type { CapabilityMatrix } from '@oversync/sdk';
import RouteAvailabilityView from './RouteAvailabilityView';

const baseMatrix: CapabilityMatrix = {
  supportedChains: ['ethereum', 'stellar'],
  routes: [
    {
      direction: 'eth_to_xlm',
      fromChain: 'ethereum',
      toChain: 'stellar',
      supportedAssets: [
        { fromAsset: 'ETH', toAsset: 'XLM', testnetAddressOrCode: '0x0000000000000000000000000000000000000000' },
        { fromAsset: 'USDC (ERC-20)', toAsset: 'USDC (Stellar)', testnetAddressOrCode: '0xusdc' },
      ],
      mainnetStatus: 'gated_until_audit',
      mainnetCaveatText: 'v2 bridge is gated on mainnet pending the audit.',
      requiredContractsAndServices: [
        'Ethereum HTLCEscrow Contract',
        'Soroban HTLC Contract',
        'OverSync Coordinator Service',
        'Resolver Node Network',
      ],
    },
    {
      direction: 'xlm_to_eth',
      fromChain: 'stellar',
      toChain: 'ethereum',
      supportedAssets: [
        { fromAsset: 'XLM', toAsset: 'ETH', testnetAddressOrCode: 'XLM' },
        { fromAsset: 'USDC (Stellar)', toAsset: 'USDC (ERC-20)', testnetAddressOrCode: 'USDC:issuer' },
      ],
      mainnetStatus: 'live_production_v1',
      mainnetCaveatText: 'Only v1 legacy single-relayer is active on mainnet.',
      requiredContractsAndServices: [
        'Soroban HTLC Contract',
        'Ethereum HTLCEscrow Contract',
        'OverSync Coordinator Service',
        'Resolver Node Network',
      ],
    },
  ],
  caveatsForUnsupportedRoutes: {
    solana: 'Solana integration is on the roadmap for Q4 2027.',
    bitcoin: 'Native Bitcoin is not supported. Use wrapped assets on Ethereum instead.',
  },
};

const unsupportedMainnetMatrix: CapabilityMatrix = {
  ...baseMatrix,
  routes: baseMatrix.routes.map((route) =>
    route.direction === 'xlm_to_eth'
      ? {
          ...route,
          mainnetStatus: 'not_supported' as const,
          mainnetCaveatText: 'Stellar to Ethereum v2 is not supported on mainnet.',
        }
      : route,
  ),
};

const missingEvidenceMatrix: CapabilityMatrix = {
  ...baseMatrix,
  routes: [
    {
      ...baseMatrix.routes[0],
      supportedAssets: [
        { fromAsset: 'ETH', toAsset: 'XLM', testnetAddressOrCode: '' },
      ],
      mainnetCaveatText: '',
      requiredContractsAndServices: [],
    },
    baseMatrix.routes[1],
  ],
};

beforeEach(() => {
  Object.defineProperty(window, 'ethereum', {
    configurable: true,
    value: {
      request: vi.fn(() => Promise.resolve([])),
    },
  });
});

describe('RouteAvailabilityView', () => {
  test('renders both directions and lists contracts and services for the selection', async () => {
    const user = userEvent.setup();
    render(<RouteAvailabilityView matrix={baseMatrix} initialNetwork="testnet" />);

    expect(screen.getByRole('heading', { name: /Route availability/i })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /Ethereum to Stellar/i })).toBeChecked();
    expect(screen.getByRole('radio', { name: /Stellar to Ethereum/i })).not.toBeChecked();
    expect(screen.getByTestId('route-availability-status')).toHaveTextContent('Available on testnet');

    const services = screen.getByTestId('route-required-services');
    expect(within(services).getByText('Ethereum HTLCEscrow Contract')).toBeInTheDocument();
    expect(within(services).getByText('Soroban HTLC Contract')).toBeInTheDocument();

    await user.click(screen.getByRole('radio', { name: /Stellar to Ethereum/i }));

    expect(screen.getByRole('radio', { name: /Stellar to Ethereum/i })).toBeChecked();
    expect(screen.getByLabelText(/Asset pair/i)).toHaveValue('XLM=>ETH');
    expect(screen.getByTestId('route-availability-status')).toHaveTextContent('Available on testnet');
    expect(window.ethereum?.request).not.toHaveBeenCalled();
  });

  test('explains gated, live and unsupported mainnet routes and switches network', async () => {
    const user = userEvent.setup();
    render(<RouteAvailabilityView matrix={baseMatrix} initialNetwork="testnet" />);

    await user.click(screen.getByRole('radio', { name: 'Mainnet' }));
    expect(screen.getByTestId('route-availability-status')).toHaveTextContent(
      'Gated on mainnet until audit',
    );
    expect(screen.getByTestId('route-availability-status')).toHaveTextContent(
      'v2 bridge is gated on mainnet pending the audit.',
    );

    await user.click(screen.getByRole('radio', { name: /Stellar to Ethereum/i }));
    expect(screen.getByTestId('route-availability-status')).toHaveTextContent(
      'Available on mainnet (production v1)',
    );
    expect(screen.getByTestId('route-availability-status')).toHaveTextContent(
      'Only v1 legacy single-relayer is active on mainnet.',
    );

    await user.click(screen.getByRole('radio', { name: 'Testnet' }));
    expect(screen.getByTestId('route-availability-status')).toHaveTextContent('Available on testnet');
    expect(window.ethereum?.request).not.toHaveBeenCalled();
  });

  test('handles an unsupported mainnet route explicitly', () => {
    render(<RouteAvailabilityView matrix={unsupportedMainnetMatrix} initialNetwork="mainnet" />);

    const user = userEvent.setup();
    return user
      .click(screen.getByRole('radio', { name: /Stellar to Ethereum/i }))
      .then(() => {
        expect(screen.getByTestId('route-availability-status')).toHaveTextContent(
          'Not supported on mainnet',
        );
        expect(screen.getByTestId('route-availability-status')).toHaveTextContent(
          'Stellar to Ethereum v2 is not supported on mainnet.',
        );
      });
  });

  test('selects direction and asset pair with the keyboard and resets incompatible pairs', async () => {
    const user = userEvent.setup();
    render(<RouteAvailabilityView matrix={baseMatrix} initialNetwork="testnet" />);

    const ethToStellar = screen.getByRole('radio', { name: /Ethereum to Stellar/i });
    const stellarToEthereum = screen.getByRole('radio', { name: /Stellar to Ethereum/i });
    const pairSelect = screen.getByLabelText(/Asset pair/i);

    await user.selectOptions(pairSelect, 'USDC (ERC-20)=>USDC (Stellar)');
    expect(pairSelect).toHaveValue('USDC (ERC-20)=>USDC (Stellar)');

    ethToStellar.focus();
    await user.keyboard('{ArrowRight}');
    expect(stellarToEthereum).toBeChecked();
    // The previous direction's USDC pair is not valid here, so it resets.
    expect(pairSelect).toHaveValue('XLM=>ETH');

    await user.selectOptions(pairSelect, 'USDC (Stellar)=>USDC (ERC-20)');
    expect(pairSelect).toHaveValue('USDC (Stellar)=>USDC (ERC-20)');
  });

  test('reports an unsupported pair and missing evidence explicitly', () => {
    const { rerender } = render(
      <RouteAvailabilityView matrix={baseMatrix} initialNetwork="testnet" />,
    );

    const user = userEvent.setup();
    return user
      .selectOptions(screen.getByLabelText(/Asset pair/i), 'USDC (ERC-20)=>USDC (Stellar)')
      .then(() => {
        // Remove the selected pair from the matrix without changing direction.
        rerender(
          <RouteAvailabilityView
            matrix={missingEvidenceMatrix}
            initialNetwork="testnet"
          />,
        );
        expect(screen.getByTestId('route-availability-status')).toHaveTextContent(
          'Unsupported asset pair',
        );

        // Re-select the remaining pair: the testnet reference is missing.
        return user.selectOptions(screen.getByLabelText(/Asset pair/i), 'ETH=>XLM');
      })
      .then(() => {
        const status = screen.getByTestId('route-availability-status');
        expect(status).toHaveTextContent('Available on testnet');
        expect(status).toHaveTextContent('Missing evidence');
        expect(screen.getByTestId('route-required-services-missing')).toHaveTextContent(
          'Missing evidence',
        );
      });
  });

  test('handles a route with no supported asset pairs', () => {
    const noAssetsMatrix: CapabilityMatrix = {
      ...baseMatrix,
      routes: [
        {
          ...baseMatrix.routes[0],
          supportedAssets: [],
        },
      ],
    };

    render(<RouteAvailabilityView matrix={noAssetsMatrix} initialNetwork="testnet" />);

    expect(screen.getByLabelText(/Asset pair/i)).toBeDisabled();
    expect(screen.getByLabelText(/Asset pair/i)).toHaveTextContent('No supported asset pair');
    expect(screen.getByTestId('route-availability-status')).toHaveTextContent(
      'Unsupported asset pair',
    );
  });
});
