import { afterEach, describe, expect, it, vi } from 'vitest';
import { QuoterService, type QuoteResponse } from '../src/quoter-service.js';
import {
  RelaySubmissionTracker,
  RelayTerminalError,
  MemoryRelaySubmissionStore,
  type RelayAction,
  type StagedSubmission,
} from '../src/relay-submission-tracker.js';

const quote = (validUntil: number): QuoteResponse => ({
  quoteId: 'relayer-quote',
  fromToken: '0xasset-a',
  toToken: 'XLM',
  fromChain: 'ethereum',
  toChain: 'stellar',
  fromAmount: '1000',
  validUntil,
} as QuoteResponse);

const action: RelayAction = {
  kind: 'eth->xlm',
  orderId: 'order-1',
  chain: 'stellar',
  amount: '1000',
} as RelayAction;

function coordinatorResponse(overrides: Record<string, unknown> = {}): Response {
  return new Response(JSON.stringify({
    fresh: true,
    fromAsset: '0xasset-a',
    toAsset: 'XLM',
    amount: '1000',
    fromNetwork: 'ethereum',
    toNetwork: 'stellar',
    expiresAt: Date.now() + 30_000,
    ...overrides,
  }), { status: 200, headers: { 'content-type': 'application/json' } });
}

function staged(hash: string, broadcastImpl?: () => Promise<unknown>): StagedSubmission<unknown> {
  return {
    txHash: hash,
    network: 'testnet',
    broadcast: broadcastImpl ?? vi.fn().mockResolvedValue({ hash }),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('QuoterService coordinator quote gate', () => {
  it('submits a matching unexpired quote to the tracker once', async () => {
    const expiresAt = Date.now() + 30_000;
    const fetchStub = vi.fn().mockResolvedValue(coordinatorResponse({ expiresAt }));
    vi.stubGlobal('fetch', fetchStub);
    const service = new QuoterService();
    const tracker = new RelaySubmissionTracker({ sleep: async () => undefined });
    const stager = vi.fn(() => staged('tx-1'));

    const first = await service.submitIfCoordinatorQuoteMatches(
      quote(expiresAt), 'coord-quote-1', action, tracker, stager
    );
    const second = await service.submitIfCoordinatorQuoteMatches(
      quote(expiresAt), 'coord-quote-1', action, tracker, stager
    );

    expect(first.status).toBe('succeeded');
    expect(second.duplicate).toBe(true);
    expect(fetchStub).toHaveBeenCalledTimes(1);
    expect(stager).toHaveBeenCalledTimes(1);
  });

  it('persists the staged hash before invoking broadcast', async () => {
    const expiresAt = Date.now() + 30_000;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(coordinatorResponse({ expiresAt })));
    const service = new QuoterService();
    const store = new MemoryRelaySubmissionStore();
    const tracker = new RelaySubmissionTracker({ sleep: async () => undefined, store });
    let persistedAtBroadcast: { txHash?: string; status?: string; network?: string } = {};
    const stager = vi.fn(() => staged('tx-before-broadcast', async () => {
      const [entry] = store.load();
      persistedAtBroadcast = {
        txHash: entry?.txHash,
        status: entry?.status,
        network: entry?.network,
      };
      return { hash: 'tx-before-broadcast' };
    }));

    const outcome = await service.submitIfCoordinatorQuoteMatches(
      quote(expiresAt), 'coord-quote-1', action, tracker, stager
    );

    expect(outcome.txHash).toBe('tx-before-broadcast');
    expect(persistedAtBroadcast).toEqual({
      txHash: 'tx-before-broadcast',
      status: 'pending',
      network: 'testnet',
    });
  });

  it('records an amount mismatch and never submits it', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(coordinatorResponse({ amount: '999' })));
    const service = new QuoterService();
    const tracker = new RelaySubmissionTracker({ sleep: async () => undefined });
    const stager = vi.fn();

    await expect(service.submitIfCoordinatorQuoteMatches(
      quote(Date.now() + 30_000), 'coord-quote-1', action, tracker, stager
    )).rejects.toBeInstanceOf(RelayTerminalError);

    expect(stager).not.toHaveBeenCalled();
    expect(tracker.getRecord(action)?.lastError).toBe('COORDINATOR_QUOTE_MISMATCH');
    expect(tracker.getRecord(action)?.attempts).toBe(1);
  });

  it.each([
    ['from asset', { fromAsset: '0xother' }],
    ['to asset', { toAsset: 'OTHER' }],
    ['source network', { fromNetwork: 'other-chain' }],
    ['destination network', { toNetwork: 'other-chain' }],
  ])('refuses a differing %s without submitting', async (_field, mismatch) => {
    const expiresAt = Date.now() + 30_000;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(coordinatorResponse({ expiresAt, ...mismatch })));
    const service = new QuoterService();
    const tracker = new RelaySubmissionTracker({ sleep: async () => undefined });
    const stager = vi.fn();

    await expect(service.submitIfCoordinatorQuoteMatches(
      quote(expiresAt), 'coord-quote-1', action, tracker, stager
    )).rejects.toBeInstanceOf(RelayTerminalError);

    expect(stager).not.toHaveBeenCalled();
    expect(tracker.getRecord(action)?.lastError).toBe('COORDINATOR_QUOTE_MISMATCH');
  });

  it('refuses a different expiry without submitting', async () => {
    const localExpiry = Date.now() + 30_000;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      coordinatorResponse({ expiresAt: localExpiry + 1 })
    ));
    const service = new QuoterService();
    const tracker = new RelaySubmissionTracker({ sleep: async () => undefined });
    const stager = vi.fn();

    await expect(service.submitIfCoordinatorQuoteMatches(
      quote(localExpiry), 'coord-quote-1', action, tracker, stager
    )).rejects.toBeInstanceOf(RelayTerminalError);

    expect(stager).not.toHaveBeenCalled();
    expect(tracker.getRecord(action)?.lastError).toBe('COORDINATOR_QUOTE_MISMATCH');
  });

  it('records an expired quote and never submits it', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response(JSON.stringify({
        fresh: false,
        expiresAt: Date.now() - 1,
      }), { status: 410, headers: { 'content-type': 'application/json' } })
    ));
    const service = new QuoterService();
    const tracker = new RelaySubmissionTracker({ sleep: async () => undefined });
    const stager = vi.fn();

    await expect(service.submitIfCoordinatorQuoteMatches(
      quote(Date.now() + 30_000), 'coord-quote-1', action, tracker, stager
    )).rejects.toBeInstanceOf(RelayTerminalError);

    expect(stager).not.toHaveBeenCalled();
    expect(tracker.getRecord(action)?.lastError).toBe('COORDINATOR_QUOTE_EXPIRED');
    expect(tracker.getRecord(action)?.attempts).toBe(1);
  });
});
