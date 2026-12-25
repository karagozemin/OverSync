import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import BridgeForm from './BridgeForm';
import type { NetworkModeState } from '../lib/useNetworkMode';

vi.mock('@stellar/stellar-sdk', () => ({
  Horizon: { Server: vi.fn() },
  Asset: { native: vi.fn() },
  Operation: { payment: vi.fn() },
  TransactionBuilder: vi.fn(),
  Memo: { text: vi.fn() },
}));

vi.mock('../config/networks', async (importOriginal) => ({
  ...await importOriginal<typeof import('../config/networks')>(),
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

  afterEach(() => {
    vi.restoreAllMocks();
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

  const stubPrices = (respond: () => Response) =>
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) =>
      String(input).includes('/api/prices')
        ? respond()
        : ({ ok: true, status: 200, json: async () => ({}) } as unknown as Response),
    );

  test('refresh quote is accessible and does not call wallet APIs', async () => {
    const fetchSpy = stubPrices(() => priceResponse());
    const priceCalls = () =>
      fetchSpy.mock.calls.filter(([url]) => String(url).includes('/api/prices')).length;

    renderForm();
    await waitFor(() => expect(screen.getByTestId('price-freshness')).toHaveTextContent('live'));
    expect(priceCalls()).toBe(1);

    const walletCallsBefore = ethereumRequest.mock.calls.length;
    await userEvent.click(screen.getByRole('button', { name: 'Refresh quote' }));

    await waitFor(() => expect(priceCalls()).toBe(2));
    expect(ethereumRequest.mock.calls.length).toBe(walletCallsBefore);
  });

  test('blocks submit on an expired quote and keeps the amount usable for retry', async () => {
    stubPrices(() => priceResponse());
    renderForm();
    const input = screen.getByPlaceholderText('0.0');
    await userEvent.type(input, '1');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Bridge' })).toBeEnabled());

    const later = Date.now() + 70_000;
    vi.spyOn(Date, 'now').mockImplementation(() => later);

    // The form re-renders once a second, which is when the age is re-read.
    await waitFor(() => expect(screen.getByText(/Quote expired\. The estimate/i)).toBeInTheDocument(), {
      timeout: 3_000,
    });
    expect(input).toHaveValue('1');
    expect(screen.getByRole('button', { name: 'Quote Expired' })).toBeDisabled();

    await userEvent.click(screen.getByRole('button', { name: 'Retry quote' }));

    await waitFor(() => expect(screen.queryByText(/Quote expired\. The estimate/i)).not.toBeInTheDocument());
    expect(input).toHaveValue('1');
    expect(screen.getByRole('button', { name: 'Bridge' })).toBeEnabled();
  });

  test('a device clock ahead of the relayer does not expire a new quote', async () => {
    stubPrices(() => priceResponse({ fetchedAt: Date.now() - 120_000 }));
    renderForm();
    await userEvent.type(screen.getByPlaceholderText('0.0'), '1');

    await waitFor(() => expect(screen.getByTestId('price-freshness')).toHaveTextContent('live'));
    expect(screen.queryByText(/Quote expired/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Bridge' })).toBeEnabled();
  });
});
