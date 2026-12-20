import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import BridgeForm from './BridgeForm';
import type { NetworkModeState } from '../lib/useNetworkMode';

vi.mock('@stellar/stellar-sdk', () => ({
  Horizon: { Server: vi.fn() },
  Asset: { native: vi.fn() },
  Operation: { payment: vi.fn() },
  TransactionBuilder: vi.fn(),
  Memo: { text: vi.fn() },
}));

vi.mock('../config/networks', () => ({
  isTestnet: vi.fn(() => true),
  getCurrentNetwork: vi.fn(() => ({
    ethereum: {
      id: 11155111,
      name: 'sepolia',
      displayName: 'Sepolia Testnet',
      rpcUrl: 'https://sepolia.example.com',
      explorerUrl: 'https://sepolia.etherscan.io',
      nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
      testnet: true,
    },
    stellar: {
      name: 'testnet',
      displayName: 'Stellar Testnet',
      horizonUrl: 'https://horizon-testnet.stellar.org',
      networkPassphrase: 'Test SDF Network ; September 2015',
      explorerUrl: 'https://stellar.expert/explorer/testnet',
      testnet: true,
    },
  })),
}));

vi.mock('../lib/parseHtlcReceipt', () => ({
  parseHtlcReceipt: vi.fn(() => null),
}));

const useBackendStatusMock = vi.fn();
vi.mock('../lib/useBackendStatus', () => ({
  useBackendStatus: (...args: unknown[]) => useBackendStatusMock(...args),
}));

const testnetState: NetworkModeState = {
  mode: 'testnet',
  requestedMode: 'testnet',
  expectedEthChainIdHex: '0xaa36a7',
  expectedStellarPassphrase: 'Test SDF Network ; September 2015',
  metamaskChainId: '0xaa36a7',
  metamaskConnected: true,
  metamaskMatches: true,
  freighterNetworkPassphrase: 'Test SDF Network ; September 2015',
  freighterConnected: true,
  freighterMatches: true,
  hasAnyMismatch: false,
  setMode: vi.fn(),
  syncWalletsToAppMode: vi.fn(),
  refreshWalletNetworks: vi.fn(),
  guard: {
    mode: 'testnet',
    isMainnetEnabled: false,
    status: 'testnet',
    reason: '',
    disableUiActions: false,
  },
};

function priceResponse(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      xlmPerEth: 10_000,
      ethUsd: 2_500,
      xlmUsd: 0.25,
      source: 'cache',
      fetchedAt: Date.now(),
      ...overrides,
    }),
  } as unknown as Response;
}

describe('BridgeForm quote freshness', () => {
  let ethereumRequest: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    useBackendStatusMock.mockReturnValue({
      status: 'reachable',
      isReady: true,
      isLoading: false,
      lastChecked: new Date(),
      errorMessage: null,
      retry: vi.fn(),
      refresh: vi.fn(),
    });
    ethereumRequest = vi.fn(async () => '0x0');
    Object.defineProperty(window, 'ethereum', {
      writable: true,
      value: { request: ethereumRequest, selectedAddress: '0x1234' },
    });
  });

  const renderForm = () =>
    render(
      <BridgeForm
        ethAddress="0x1234567890123456789012345678901234567890"
        stellarAddress="GABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890"
        signStellarTransaction={vi.fn().mockResolvedValue('')}
        networkState={testnetState}
      />,
    );

  test('refresh quote is accessible and does not call wallet APIs', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/api/prices')) return priceResponse();
      return { ok: true, status: 200, json: async () => ({}) } as unknown as Response;
    });

    renderForm();
    await userEvent.type(screen.getByPlaceholderText('0.0'), '1');

    await waitFor(() => expect(fetchSpy.mock.calls.some(([u]) => String(u).includes('/api/prices'))).toBe(true));
    await waitFor(() => expect(screen.getByTestId('quote-route')).toHaveTextContent('ETH → XLM'));

    const walletCallsBefore = ethereumRequest.mock.calls.length;
    const refreshButton = screen.getByRole('button', { name: /Refresh quote/i });
    expect(refreshButton).toBeEnabled();
    await userEvent.click(refreshButton);

    await waitFor(() =>
      expect(fetchSpy.mock.calls.filter(([u]) => String(u).includes('/api/prices'))).toHaveLength(2),
    );
    expect(ethereumRequest.mock.calls.length).toBe(walletCallsBefore);
  });

  test('marks expired quotes clearly and keeps the amount usable for retry', async () => {
    const staleObservedAt = Date.now() - 70_000;
    let priceCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/api/prices')) {
        priceCalls += 1;
        return priceResponse({
          fetchedAt: priceCalls === 1 ? staleObservedAt : Date.now(),
        });
      }
      return { ok: true, status: 200, json: async () => ({}) } as unknown as Response;
    });

    renderForm();
    const input = screen.getByPlaceholderText('0.0');
    await userEvent.type(input, '1');

    await waitFor(() => expect(screen.getByText(/Quote expired\. The estimate/i)).toBeInTheDocument());
    // The form state stays usable.
    expect(input).toHaveValue('1');
    expect(screen.getByRole('button', { name: /Quote Expired/i })).toBeDisabled();

    const retryButton = screen.getByRole('button', { name: /Retry quote/i });
    expect(retryButton).toBeInTheDocument();
    await userEvent.click(retryButton);

    await waitFor(() => expect(priceCalls).toBe(2));
    await waitFor(() => expect(screen.queryByText(/Quote expired\. The estimate/i)).not.toBeInTheDocument());
    expect(input).toHaveValue('1');
  });

  test('shows an accessible retry control when the price feed fails', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/api/prices')) {
        return new Response(JSON.stringify({ error: 'down' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return { ok: true, status: 200, json: async () => ({}) } as unknown as Response;
    });

    renderForm();
    await userEvent.type(screen.getByPlaceholderText('0.0'), '1');

    await waitFor(() => expect(screen.getByText(/Live price feed unreachable/i)).toBeInTheDocument());
    expect(screen.getByRole('button', { name: /Retry quote/i })).toBeEnabled();
  });
});
