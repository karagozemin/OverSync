/**
 * @fileoverview Recovery Service — tracker-aware relay recovery.
 *
 * This service reconciles persisted transaction rows. The event-driven order
 * orchestrator lives in order-recovery-service.ts; both retain the shared
 * tracker gate, and recovery never invents a staged transaction.
 *
 * Pending and failed hashes are queried on their recorded network. Confirmed
 * observations settle that exact row without forgetting it or broadcasting.
 * Expired observations release only an idle row, never an active broadcast or
 * confirmer; unknown responses keep the order locked. Every poll checks the
 * configured chain allowlist before any RPC call.
 *
 * ## RPC abstraction
 * All on-chain queries are performed through the `TxStatusProvider`
 * interface so the real Ethereum/Stellar provider can be swapped for a
 * stub in tests without touching process-level globals.
 */

import {
  RelaySubmissionTracker,
  type RelayAction,
  type SubmissionRecord,
} from './relay-submission-tracker.js';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** What the RPC layer reports for a previously-broadcast transaction. */
export type TxStatus =
  | { kind: 'confirmed'; result?: unknown }   // on-chain and finalised
  | { kind: 'pending' }     // still in the mempool / not yet finalised
  | { kind: 'expired' }     // dropped / nonce superseded / never landed
  | { kind: 'unknown' };    // no information — treat conservatively

/**
 * Minimal RPC abstraction used by the recovery service.
 * Swap in a stub for unit tests; no ethers/stellar-sdk imports required.
 */
export interface TxStatusProvider {
  /**
   * Return the current status of a previously-submitted transaction.
   *
   * @param txHash   The hash that was broadcast, stored in `record.txHash`.
   * @param chain    The target chain, e.g. `'ethereum'` or `'stellar'`.
   */
  getTxStatus(txHash: string, chain: string, network?: string): Promise<TxStatus>;
}

/** Thrown by `RecoveryService.start()` when the tracker holds rows for a
 *  chain that is not in `expectedChains`. */
export class NetworkMismatchError extends Error {
  readonly unexpected: string[];
  readonly expected: string[];
  constructor(unexpected: string[], expected: string[]) {
    super(
      `Recovery refused: tracker contains rows for chains [${unexpected.join(', ')}] ` +
        `which are not in the configured set [${expected.join(', ')}]`
    );
    this.name = 'NetworkMismatchError';
    this.unexpected = unexpected;
    this.expected = expected;
  }
}

export interface RecoveryServiceConfig {
  /**
   * The chains this process is authorised to handle, e.g.
   * `['ethereum', 'stellar']`.  Any tracker row for a different chain
   * will cause `start()` to throw a `NetworkMismatchError`.
   */
  expectedChains: string[];

  /**
   * How often the polling loop runs (ms).  Defaults to 30 000.
   * Set to 0 to disable the background loop (useful in tests that drive
   * the service manually).
   */
  pollingIntervalMs?: number;

  /**
   * Optional logger.  Defaults to `console`.
   */
  logger?: Pick<Console, 'log' | 'warn' | 'error'>;
}

/** Summary produced by `RecoveryService.recoverPendingRows()`. */
export interface RecoveryReport {
  /** Rows that were confirmed on-chain — no action taken. */
  alreadyConfirmed: string[];
  /** Rows that were replaced because their tx was expired/dropped. */
  replaced: string[];
  /** Rows that are still pending on-chain — nothing to do yet. */
  stillPending: string[];
  /** Rows where the status was unknown — left untouched. */
  unknown: string[];
  /** Any errors encountered per key. */
  errors: Record<string, string>;
}

// ---------------------------------------------------------------------------
// RecoveryService
// ---------------------------------------------------------------------------

export class RecoveryService {
  private readonly tracker: RelaySubmissionTracker;
  private readonly provider: TxStatusProvider;
  private readonly cfg: Required<Omit<RecoveryServiceConfig, 'logger'>> &
    Pick<RecoveryServiceConfig, 'logger'>;

  private pollingHandle: ReturnType<typeof setInterval> | null = null;
  private started = false;
  private starting: Promise<void> | null = null;

  constructor(
    tracker: RelaySubmissionTracker,
    provider: TxStatusProvider,
    config: RecoveryServiceConfig
  ) {
    this.tracker = tracker;
    this.provider = provider;
    this.cfg = {
      expectedChains: config.expectedChains,
      pollingIntervalMs: config.pollingIntervalMs ?? 30_000,
      logger: config.logger,
    };
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  /**
   * Bootstrap the recovery service.
   *
   * 1. Validates that every pending tracker row belongs to an expected chain.
   * 2. Polls pending rows and resolves their status via the RPC.
   * 3. Starts the background polling loop (unless `pollingIntervalMs` is 0).
   *
   * Throws `NetworkMismatchError` if any row targets an unexpected chain.
   * Safe to call multiple times — subsequent calls are no-ops.
   */
  async start(): Promise<void> {
    if (this.started) return;
    if (this.starting) return this.starting;
    this.starting = this.bootstrap();
    try {
      await this.starting;
    } finally {
      this.starting = null;
    }
  }

  private async bootstrap(): Promise<void> {
    this.log('recovery-service: starting bootstrap …');

    // Step 1 — network guard
    this.assertNetworkMatch();

    // Step 2 — poll all pending rows before accepting new work
    await this.recoverPendingRows();
    this.started = true;

    // Step 3 — start background loop
    if (this.cfg.pollingIntervalMs > 0) {
      this.pollingHandle = setInterval(() => {
        void this.recoverPendingRows().catch((err) =>
          this.cfg.logger?.error?.('recovery-service: background poll error', err)
        );
      }, this.cfg.pollingIntervalMs);
    }

    this.log('recovery-service: bootstrap complete');
  }

  /**
   * Stop the background polling loop.
   */
  stop(): void {
    if (this.pollingHandle !== null) {
      clearInterval(this.pollingHandle);
      this.pollingHandle = null;
    }
    this.started = false;
    this.log('recovery-service: stopped');
  }

  /**
   * Examine every `pending`, `in_flight` and `failed` tracker row and, for each one,
   * query the RPC to decide what should happen next:
   *
   * - **confirmed** → record the RPC observation against the exact stored
   *   hash, retaining the duplicate gate without staging another submission.
   * - **expired/dropped** → `forget()` the record so the caller can
   *   re-submit under the same key without hitting the terminal-failure
   *   guard.  The replacement happens exactly once.
   * - **pending / unknown** → leave the record alone; the in-flight guard
   *   in the tracker already prevents a second broadcast.
   *
   * Returns a structured report for observability/testing.
   */
  async recoverPendingRows(): Promise<RecoveryReport> {
    this.assertNetworkMatch();
    const report: RecoveryReport = {
      alreadyConfirmed: [],
      replaced: [],
      stillPending: [],
      unknown: [],
      errors: {},
    };

    const rows = this.tracker
      .list()
      .filter((r) => r.status === 'in_flight' || r.status === 'pending' || r.status === 'failed');

    if (rows.length === 0) return report;

    this.log(`recovery-service: polling ${rows.length} pending row(s) …`);

    await Promise.all(
      rows.map(async (record) => {
        try {
          await this.processRow(record, report);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          report.errors[record.key] = msg;
          this.cfg.logger?.error?.(
            `recovery-service: error processing row ${record.key}: ${msg}`
          );
        }
      })
    );

    this.log(
      `recovery-service: poll complete — confirmed=${report.alreadyConfirmed.length} ` +
        `replaced=${report.replaced.length} pending=${report.stillPending.length} ` +
        `unknown=${report.unknown.length} errors=${Object.keys(report.errors).length}`
    );

    return report;
  }

  // -------------------------------------------------------------------------
  // Internal helpers
  // -------------------------------------------------------------------------

  /**
   * Guard: throw `NetworkMismatchError` if the tracker contains rows for
   * chains that are not in `expectedChains`.
   */
  private assertNetworkMatch(): void {
    const expected = new Set(this.cfg.expectedChains);
    const unexpected = new Set<string>();

    for (const record of this.tracker.list()) {
      const chain = record.action.chain;
      if (!expected.has(chain)) {
        unexpected.add(chain);
      }
    }

    if (unexpected.size > 0) {
      throw new NetworkMismatchError(
        Array.from(unexpected).sort(),
        Array.from(expected).sort()
      );
    }
  }

  /**
   * Process a single tracker row:
   *  - Read the hash persisted before broadcast (`record.txHash`).
   *  - Query the RPC.
   *  - Act on the result.
   */
  private async processRow(
    record: SubmissionRecord,
    report: RecoveryReport
  ): Promise<void> {
    const txHash = record.txHash;

    // If there is no tx hash yet (e.g. the record was created but the
    // stager never persisted a transaction), treat as unknown.
    if (!txHash) {
      report.unknown.push(record.key);
      this.log(
        `recovery-service: row ${record.key} has no tx hash — leaving untouched`
      );
      return;
    }

    // Capture identity before the RPC await; the record may be replaced while
    // the node is answering. Only this hash on this network may be reconciled.
    const ref = { key: record.key, txHash, chain: record.action.chain, network: record.network };
    const status = await this.provider.getTxStatus(txHash, ref.chain, ref.network);

    switch (status.kind) {
      case 'confirmed': {
        const applied = this.tracker.observeRecovery(ref, { state: 'succeeded', result: status.result });
        if (applied === 'confirmed') report.alreadyConfirmed.push(record.key);
        else report.unknown.push(record.key);
        break;
      }

      case 'expired': {
        const applied = this.tracker.observeRecovery(ref, { state: 'expired' });
        if (applied === 'released') report.replaced.push(record.key);
        else if (applied === 'confirmed') report.alreadyConfirmed.push(record.key);
        else report.stillPending.push(record.key);
        break;
      }

      case 'pending': {
        // Still in the mempool.  The in-flight / terminal-failure guard in
        // the tracker already prevents a second broadcast.
        report.stillPending.push(record.key);
        break;
      }

      case 'unknown':
      default: {
        // No information — leave the record as-is to avoid accidental
        // double-sends.
        report.unknown.push(record.key);
        break;
      }
    }
  }

  private log(msg: string): void {
    (this.cfg.logger ?? console).log?.(msg);
  }
}

export default RecoveryService;
