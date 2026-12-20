/**
 * @fileoverview Tests for RecoveryService (#268)
 *
 * All RPC calls are stubbed via a fake TxStatusProvider — no real
 * network is required.
 *
 * Acceptance criteria (from the issue):
 *  1. A pending hash that then confirms is NOT replaced / re-submitted.
 *  2. An expired hash IS replaced exactly once.
 *  3. A network mismatch refuses to start (NetworkMismatchError).
 *  4. Tests stub the RPC (TxStatusProvider).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  RecoveryService,
  NetworkMismatchError,
  type TxStatusProvider,
  type TxStatus,
  type RecoveryServiceConfig,
} from '../src/recovery-service.js';
import {
  RelaySubmissionTracker,
  RelayOrderBusyError,
  MemoryRelaySubmissionStore,
  type RelayAction,
} from '../src/relay-submission-tracker.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a RelayAction with sane defaults, optionally overriding fields. */
const makeAction = (overrides: Partial<RelayAction> = {}): RelayAction => ({
  side: 'eth->xlm',
  action: 'payout',
  orderId: 'order_abc',
  chain: 'stellar',
  destination: 'GUSER…',
  amount: '10.0000000',
  ...overrides,
});

/** Null sleep so the tracker's retry delays don't slow the suite. */
const noSleep = () => Promise.resolve();

/** A fake TxStatusProvider controlled per-test via a vi.fn(). */
function makeFakeProvider(defaultStatus: TxStatus = { kind: 'unknown' }): TxStatusProvider & {
  impl: ReturnType<typeof vi.fn>;
} {
  const impl = vi.fn<[string, string], Promise<TxStatus>>().mockResolvedValue(defaultStatus);
  return {
    impl,
    getTxStatus: (hash, chain) => impl(hash, chain),
  };
}

/**
 * Seed a tracker with an in-flight record for `action`.
 * The real stager persists its hash before a deferred broadcast begins.
 * Returns a release function that resolves that broadcast.
 */
async function seedInFlight(
  tracker: RelaySubmissionTracker,
  action: RelayAction,
  txHash: string
): Promise<{ release: () => void }> {
  let release!: (v: { hash: string }) => void;
  void tracker.submit(action, () => ({
    txHash, network: action.network,
    broadcast: () => new Promise<{ hash: string }>((resolve) => { release = resolve; }),
  })).catch(() => undefined);
  for (let i = 0; i < 10 && !release; i++) await Promise.resolve();
  expect(tracker.getRecord(action)?.txHash).toBe(txHash);
  expect(tracker.getRecord(action)?.status).toBe('pending');
  return { release: () => release({ hash: txHash }) };
}

async function seedSucceeded(tracker: RelaySubmissionTracker, action: RelayAction, txHash: string): Promise<void> {
  await tracker.submit(action, () => ({ txHash, broadcast: async () => ({ hash: txHash }) }));
}

async function seedFailed(tracker: RelaySubmissionTracker, action: RelayAction, txHash: string): Promise<void> {
  const source = new RelaySubmissionTracker({
    maxAttempts: 1, sleep: noSleep,
    confirm: async () => ({ state: 'failed', error: 'transaction failed on chain' }),
  });
  await source.submit(action, () => ({ txHash, broadcast: async () => { throw new Error('transport timeout'); } })).catch(() => undefined);
  const record = source.getRecord(action);
  expect(record?.status).toBe('failed');
  expect(record?.txHash).toBe(txHash);
  // A detached record represents a row restored from an interrupted process.
  (tracker as any).records.set(record!.key, { ...record });
}

function makeConfig(
  extras: Partial<RecoveryServiceConfig> = {}
): RecoveryServiceConfig {
  return {
    expectedChains: ['stellar', 'ethereum'],
    pollingIntervalMs: 0, // disable background loop in tests
    logger: { log: () => {}, warn: () => {}, error: () => {} },
    ...extras,
  };
}

// ---------------------------------------------------------------------------
// Acceptance criterion 3: network mismatch refuses to start
// ---------------------------------------------------------------------------

describe('Network mismatch guard', () => {
  it('throws NetworkMismatchError when tracker has a row for an unexpected chain', async () => {
    const action = makeAction({ chain: 'solana' }); // NOT in expectedChains
    const tracker = new RelaySubmissionTracker({ sleep: noSleep });
    await seedSucceeded(tracker, action, '0xtxhash');
    const provider = makeFakeProvider({ kind: 'confirmed' });

    const svc = new RecoveryService(tracker, provider, makeConfig());

    await expect(svc.start()).rejects.toBeInstanceOf(NetworkMismatchError);
  });

  it('includes the mismatched and expected chains in the error', async () => {
    const action = makeAction({ chain: 'cosmos' });
    const tracker = new RelaySubmissionTracker({ sleep: noSleep });
    await seedSucceeded(tracker, action, '0xtxhash');
    const provider = makeFakeProvider({ kind: 'confirmed' });

    const svc = new RecoveryService(tracker, provider, makeConfig());

    const err = await svc.start().catch((e) => e);
    expect(err).toBeInstanceOf(NetworkMismatchError);
    expect((err as NetworkMismatchError).unexpected).toContain('cosmos');
    expect((err as NetworkMismatchError).expected).toEqual(['ethereum', 'stellar']);
  });

  it('starts normally when all tracker rows belong to expected chains', async () => {
    const action = makeAction({ chain: 'stellar' });
    const tracker = new RelaySubmissionTracker({ sleep: noSleep });
    await seedSucceeded(tracker, action, '0xtxhash');
    const provider = makeFakeProvider({ kind: 'confirmed' });

    const svc = new RecoveryService(tracker, provider, makeConfig());
    await expect(svc.start()).resolves.toBeUndefined();
    svc.stop();
  });

  it('starts normally on an empty tracker (no rows to validate)', async () => {
    const tracker = new RelaySubmissionTracker({ sleep: noSleep });
    const provider = makeFakeProvider();

    const svc = new RecoveryService(tracker, provider, makeConfig());
    await expect(svc.start()).resolves.toBeUndefined();
    svc.stop();
  });
});

// ---------------------------------------------------------------------------
// Acceptance criterion 1: pending hash that confirms is NOT replaced
// ---------------------------------------------------------------------------

describe('Confirmed hash — not replaced', () => {
  it('patches an in-flight record to succeeded without calling a second executor', async () => {
    const action = makeAction({ chain: 'stellar' });
    const tracker = new RelaySubmissionTracker({ sleep: noSleep });
    const { release } = await seedInFlight(tracker, action, '0xabc');

    const provider = makeFakeProvider({ kind: 'confirmed' });
    const svc = new RecoveryService(tracker, provider, makeConfig());

    const report = await svc.recoverPendingRows();

    expect(report.alreadyConfirmed).toContain(tracker.key(action));
    expect(report.replaced).toHaveLength(0);

    // The record should now be succeeded
    const record = tracker.getRecord(action);
    expect(record?.status).toBe('succeeded');

    // Clean up the dangling in-flight promise (resolves after forget+resubmit)
    release();
  });

  it('does not replace a succeeded record even if RPC says confirmed', async () => {
    const action = makeAction({ chain: 'stellar' });
    const tracker = new RelaySubmissionTracker({ sleep: noSleep });
    await seedSucceeded(tracker, action, '0xdef');
    const provider = makeFakeProvider({ kind: 'confirmed' });

    const svc = new RecoveryService(tracker, provider, makeConfig());
    const report = await svc.recoverPendingRows();

    // succeeded rows are not in the in_flight/failed filter → not polled at all
    expect(report.alreadyConfirmed).toHaveLength(0);
    expect(report.replaced).toHaveLength(0);
    expect(provider.impl).not.toHaveBeenCalled();
  });

  it('returns stillPending when RPC reports pending', async () => {
    const action = makeAction({ chain: 'ethereum' });
    const tracker = new RelaySubmissionTracker({ sleep: noSleep });
    const { release } = await seedInFlight(tracker, action, '0xpending');

    const provider = makeFakeProvider({ kind: 'pending' });
    const svc = new RecoveryService(tracker, provider, makeConfig());

    const report = await svc.recoverPendingRows();

    expect(report.stillPending).toContain(tracker.key(action));
    expect(report.replaced).toHaveLength(0);

    // Record must still be in_flight — the duplicate gate remains armed
    expect(tracker.getRecord(action)?.status).toBe('pending');

    release();
  });

  it('does NOT broadcast a second claim when confirmed in the poll', async () => {
    // Simulates the core bug: relayer restarts, sees an in-flight record,
    // RPC says confirmed → we must not call any executor again.
    const action = makeAction({ chain: 'stellar' });
    const tracker = new RelaySubmissionTracker({ sleep: noSleep });
    const { release } = await seedInFlight(tracker, action, '0xtxhash1');

    const executorCallCount = { n: 0 };
    const provider = makeFakeProvider({ kind: 'confirmed' });
    const svc = new RecoveryService(tracker, provider, makeConfig());

    await svc.recoverPendingRows();

    // Record is now succeeded — a second submit must return already_handled
    const secondAttempt = await tracker.submit(action, () => {
      executorCallCount.n++;
      return { txHash: '0xsecond', broadcast: async () => ({ hash: '0xsecond' }) };
    });

    expect(secondAttempt.status).toBe('already_handled');
    expect(executorCallCount.n).toBe(0);

    release();
  });
});

// ---------------------------------------------------------------------------
// Acceptance criterion 2: expired hash is replaced exactly once
// ---------------------------------------------------------------------------

describe('Expired hash — replaced exactly once', () => {
  it('forgets a failed record whose tx is expired so a new submission can proceed', async () => {
    const action = makeAction({ chain: 'stellar' });
    const tracker = new RelaySubmissionTracker({ sleep: noSleep });
    await seedFailed(tracker, action, '0xexpiredtx');
    const provider = makeFakeProvider({ kind: 'expired' });

    const svc = new RecoveryService(tracker, provider, makeConfig());
    const report = await svc.recoverPendingRows();

    expect(report.replaced).toContain(tracker.key(action));
    expect(report.alreadyConfirmed).toHaveLength(0);

    // Record should be gone so a fresh submit is possible
    expect(tracker.getRecord(action)).toBeUndefined();
  });

  it('allows exactly one replacement submission after forget', async () => {
    const action = makeAction({ chain: 'stellar' });
    const tracker = new RelaySubmissionTracker({ sleep: noSleep });
    await seedFailed(tracker, action, '0xexpiredtx2');
    const provider = makeFakeProvider({ kind: 'expired' });

    const svc = new RecoveryService(tracker, provider, makeConfig());
    await svc.recoverPendingRows();

    // A replacement is now possible
    const replacementExecutor = vi.fn().mockReturnValue({ txHash: '0xnewtx', broadcast: async () => ({ hash: '0xnewtx' }) });
    const outcome = await tracker.submit(action, replacementExecutor);

    expect(replacementExecutor).toHaveBeenCalledTimes(1);
    expect(outcome.status).toBe('succeeded');
    expect(outcome.result).toEqual({ hash: '0xnewtx' });

    // A SECOND call for the same action must NOT re-run the executor
    const secondExecutor = vi.fn().mockReturnValue({ txHash: '0xthirdtx', broadcast: async () => ({ hash: '0xthirdtx' }) });
    const second = await tracker.submit(action, secondExecutor);
    expect(secondExecutor).toHaveBeenCalledTimes(0);
    expect(second.status).toBe('already_handled');
  });

  it('forgets the expired record only once per recovery cycle', async () => {
    const action = makeAction({ chain: 'stellar' });
    const tracker = new RelaySubmissionTracker({ sleep: noSleep });
    await seedFailed(tracker, action, '0xexpiredtx3');
    const provider = makeFakeProvider({ kind: 'expired' });

    const svc = new RecoveryService(tracker, provider, makeConfig());

    // First recovery cycle: record is forgotten
    const report1 = await svc.recoverPendingRows();
    expect(report1.replaced).toHaveLength(1);

    // After a replacement submission the record is succeeded
    await tracker.submit(action, () => ({ txHash: '0xreplacement', broadcast: async () => ({ hash: '0xreplacement' }) }));

    // Second recovery cycle: the record is now succeeded → not polled
    const report2 = await svc.recoverPendingRows();
    expect(report2.replaced).toHaveLength(0);
    // Provider was only called for the first (failed) record
    expect(provider.impl).toHaveBeenCalledTimes(1);
  });

  it('retains an active broadcast when RPC says expired', async () => {
    // An in-flight record whose tx the RPC reports as expired should also be
    // cleared so a replacement can be submitted.
    const action = makeAction({ chain: 'ethereum' });
    const tracker = new RelaySubmissionTracker({ sleep: noSleep });
    const { release } = await seedInFlight(tracker, action, '0xtxhash');

    const provider = makeFakeProvider({ kind: 'expired' });
    const svc = new RecoveryService(tracker, provider, makeConfig());

    const report = await svc.recoverPendingRows();
    expect(report.replaced).toHaveLength(0);
    expect(report.stillPending).toContain(tracker.key(action));
    expect(tracker.getRecord(action)?.status).toBe('pending');

    // The dangling in-flight promise resolves after forget; clean up.
    release();
  });
});

// ---------------------------------------------------------------------------
// Startup bootstrap — loads pending rows before accepting new work
// ---------------------------------------------------------------------------

describe('Startup bootstrap', () => {
  it('calls recoverPendingRows during start() before returning', async () => {
    const action = makeAction({ chain: 'stellar' });
    const tracker = new RelaySubmissionTracker({ sleep: noSleep });
    await seedFailed(tracker, action, '0xstartuptx');
    const provider = makeFakeProvider({ kind: 'expired' });

    const svc = new RecoveryService(tracker, provider, makeConfig());
    await svc.start();

    // The expired record should have been cleared during startup
    expect(tracker.getRecord(action)).toBeUndefined();
    svc.stop();
  });

  it('is idempotent — calling start() twice does not double-poll', async () => {
    const action = makeAction({ chain: 'stellar' });
    const tracker = new RelaySubmissionTracker({ sleep: noSleep });
    await seedFailed(tracker, action, '0xidempotent');
    const provider = makeFakeProvider({ kind: 'pending' });

    const svc = new RecoveryService(tracker, provider, makeConfig());
    await svc.start();
    await svc.start(); // second call should be a no-op

    svc.stop();
    // Provider should only have been called once (from the first start)
    expect(provider.impl).toHaveBeenCalledTimes(1);
  });

  it('starts and stops the background polling loop', async () => {
    const tracker = new RelaySubmissionTracker({ sleep: noSleep });
    const provider = makeFakeProvider({ kind: 'unknown' });

    const svc = new RecoveryService(tracker, provider, {
      expectedChains: ['stellar'],
      pollingIntervalMs: 100,
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });

    await svc.start();
    // Wait a tick to verify stop() works without throwing
    await new Promise((r) => setTimeout(r, 50));
    svc.stop();
    // After stop the service can be restarted (started flag reset)
    expect(() => svc.stop()).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Unknown / no-hash rows
// ---------------------------------------------------------------------------

describe('Unknown status and missing tx hash', () => {
  it('classifies an unknown RPC response as unknown — record untouched', async () => {
    const action = makeAction({ chain: 'stellar' });
    const tracker = new RelaySubmissionTracker({ sleep: noSleep });
    await seedFailed(tracker, action, '0xunknown');
    const provider = makeFakeProvider({ kind: 'unknown' });

    const svc = new RecoveryService(tracker, provider, makeConfig());
    const report = await svc.recoverPendingRows();

    expect(report.unknown).toContain(tracker.key(action));
    expect(tracker.getRecord(action)).toBeDefined(); // not forgotten
  });

  it('classifies a record with no tx hash as unknown', async () => {
    // Build a failed record that has no result at all
    const action = makeAction({ chain: 'stellar', orderId: 'no-hash-order' });
    const tracker = new RelaySubmissionTracker({ maxAttempts: 1, sleep: noSleep });
    await tracker.submit(action, () => Promise.reject(new Error('boom'))).catch(() => undefined);
    // record.result is undefined — extractTxHash returns null

    const provider = makeFakeProvider({ kind: 'confirmed' });
    const svc = new RecoveryService(tracker, provider, makeConfig());
    const report = await svc.recoverPendingRows();

    expect(report.unknown).toContain(tracker.key(action));
    // Provider should NOT have been called because there was nothing to query
    expect(provider.impl).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Multiple pending rows — processed independently
// ---------------------------------------------------------------------------

describe('Multiple pending rows', () => {
  it('handles confirmed, expired, and pending rows in the same poll', async () => {
    const aConfirmed = makeAction({ orderId: 'confirmed-order', chain: 'stellar' });
    const aExpired = makeAction({ orderId: 'expired-order', chain: 'ethereum' });
    const aPending = makeAction({ orderId: 'pending-order', chain: 'stellar' });

    const tracker = new RelaySubmissionTracker({ sleep: noSleep });

    // confirmed: in_flight
    const { release: relConf } = await seedInFlight(tracker, aConfirmed, '0xconf');

    // expired: failed
    await seedFailed(tracker, aExpired, '0xexp');

    // pending: in_flight
    const { release: relPend } = await seedInFlight(tracker, aPending, '0xpend');

    const provider: TxStatusProvider = {
      getTxStatus: vi.fn(async (hash) => {
        if (hash === '0xconf') return { kind: 'confirmed' };
        if (hash === '0xexp') return { kind: 'expired' };
        return { kind: 'pending' };
      }),
    };

    const svc = new RecoveryService(tracker, provider, makeConfig());
    const report = await svc.recoverPendingRows();

    expect(report.alreadyConfirmed).toContain(tracker.key(aConfirmed));
    expect(report.replaced).toContain(tracker.key(aExpired));
    expect(report.stillPending).toContain(tracker.key(aPending));

    // Confirmed → succeeded; expired → gone; pending → still in_flight
    expect(tracker.getRecord(aConfirmed)?.status).toBe('succeeded');
    expect(tracker.getRecord(aExpired)).toBeUndefined();
    expect(tracker.getRecord(aPending)?.status).toBe('pending');

    relConf();
    relPend();
  });
});


describe('hash-first recovery observations', () => {
  it('uses the persisted hash and passes the network to the RPC', async () => {
    const action=makeAction({network:'stellar-testnet'});
    const tracker=new RelaySubmissionTracker({sleep:noSleep});
    const {release}=await seedInFlight(tracker,action,'persisted-hash');
    tracker.getRecord(action)!.result={hash:'unrelated-result'};
    const lookup=vi.fn().mockResolvedValue({kind:'pending'});
    const svc=new RecoveryService(tracker,{getTxStatus:lookup},makeConfig());
    await svc.recoverPendingRows();
    expect(lookup).toHaveBeenCalledWith('persisted-hash','stellar','stellar-testnet');
    release();
  });

  it('persists an observed confirmation and never stages it again after restart', async () => {
    const store=new MemoryRelaySubmissionStore();
    const tracker=new RelaySubmissionTracker({store,sleep:noSleep});
    const action=makeAction();const {release}=await seedInFlight(tracker,action,'confirmed-hash');
    const svc=new RecoveryService(tracker,makeFakeProvider({kind:'confirmed',result:{hash:'confirmed-hash',ledger:42}}),makeConfig());
    await svc.recoverPendingRows();
    expect(store.load()[0]?.status).toBe('succeeded');
    const restored=new RelaySubmissionTracker({store,sleep:noSleep});const stage=vi.fn();
    const outcome=await restored.submit(action,stage);
    expect(outcome.status).toBe('already_handled');expect(outcome.txHash).toBe('confirmed-hash');
    expect(stage).not.toHaveBeenCalled();release();
  });

  it('keeps RPC-confirmed success when a live broadcast later rejects', async () => {
    const store=new MemoryRelaySubmissionStore();const confirm=vi.fn().mockResolvedValue({state:'failed'});
    const tracker=new RelaySubmissionTracker({store,confirm,sleep:noSleep});const action=makeAction();
    let reject!: (reason:Error)=>void;
    const broadcast=vi.fn(()=>new Promise((_,no)=>{reject=no;}));
    const pending=tracker.submit(action,()=>({txHash:'late-transport',broadcast}));
    for(let i=0;i<10&&!reject;i++)await Promise.resolve();
    const svc=new RecoveryService(tracker,makeFakeProvider({kind:'confirmed',result:{hash:'late-transport'}}),makeConfig());
    await svc.recoverPendingRows();reject(new Error('transport response was lost'));
    const result=await pending;
    expect(result.status).toBe('already_handled');expect(tracker.getRecord(action)?.status).toBe('succeeded');
    expect(store.load()[0]?.status).toBe('succeeded');expect(confirm).not.toHaveBeenCalled();
    expect(broadcast).toHaveBeenCalledTimes(1);
  });

  it('rejects stale hash, chain and network observations without clearing the lock', async () => {
    const action=makeAction({network:'stellar-testnet'});const tracker=new RelaySubmissionTracker({sleep:noSleep});
    const {release}=await seedInFlight(tracker,action,'current-hash');
    const ref={key:tracker.key(action),txHash:'current-hash',chain:'stellar',network:'stellar-testnet'};
    for(const changed of [{txHash:'old-hash'},{chain:'ethereum'},{network:'stellar-mainnet'}]){
      expect(tracker.observeRecovery({...ref,...changed},{state:'succeeded'})).toBe('unchanged');
      expect(tracker.observeRecovery({...ref,...changed},{state:'expired'})).toBe('unchanged');
      expect(tracker.getRecord(action)?.status).toBe('pending');
    }
    const competing = { ...action, action: 'refund' };
    expect(tracker.getBlockingRecord(competing)?.txHash).toBe('current-hash');
    const stage = vi.fn();
    await expect(tracker.submit(competing, stage)).rejects.toBeInstanceOf(RelayOrderBusyError);
    expect(stage).not.toHaveBeenCalled();
    release();
  });

  it('releases an expired restored pending row exactly once', async () => {
    const sourceStore=new MemoryRelaySubmissionStore();const source=new RelaySubmissionTracker({store:sourceStore,sleep:noSleep});
    const action=makeAction();const {release}=await seedInFlight(source,action,'restored-pending');
    const store=new MemoryRelaySubmissionStore(sourceStore.load());release();
    const tracker=new RelaySubmissionTracker({store,sleep:noSleep});
    const svc=new RecoveryService(tracker,makeFakeProvider({kind:'expired'}),makeConfig());
    const first=await svc.recoverPendingRows();const second=await svc.recoverPendingRows();
    expect(first.replaced).toEqual([tracker.key(action)]);expect(second.replaced).toEqual([]);expect(store.load()).toEqual([]);
    const broadcast=vi.fn().mockResolvedValue({hash:'replacement'});
    await tracker.submit(action,()=>({txHash:'replacement',broadcast}));
    await tracker.submit(action,()=>({txHash:'unwanted',broadcast}));
    expect(broadcast).toHaveBeenCalledTimes(1);
  });
});


describe('recovery bootstrap lifecycle', () => {
  it('shares bootstrap work across concurrent starts', async () => {
    const tracker = new RelaySubmissionTracker({ sleep: noSleep });
    const { release } = await seedInFlight(tracker, makeAction(), 'bootstrap-hash');
    let finish!: (status: TxStatus) => void;
    const getTxStatus = vi.fn(() => new Promise<TxStatus>((resolve) => { finish = resolve; }));
    const svc = new RecoveryService(tracker, { getTxStatus }, makeConfig());
    const first = svc.start();
    const second = svc.start();
    expect(getTxStatus).toHaveBeenCalledTimes(1);
    finish({ kind: 'pending' });
    await Promise.all([first, second]);
    await svc.start();
    expect(getTxStatus).toHaveBeenCalledTimes(1);
    svc.stop();
    release();
  });

  it('does not silently accept a second start after a network mismatch', async () => {
    const tracker = new RelaySubmissionTracker({ sleep: noSleep });
    await seedSucceeded(tracker, makeAction({ chain: 'solana' }), 'unexpected-network');
    const provider = makeFakeProvider();
    const svc = new RecoveryService(tracker, provider, makeConfig());
    await expect(svc.start()).rejects.toBeInstanceOf(NetworkMismatchError);
    await expect(svc.start()).rejects.toBeInstanceOf(NetworkMismatchError);
    expect(provider.impl).not.toHaveBeenCalled();
  });
});
