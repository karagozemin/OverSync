/**
 * Pure helpers for the backend reachability diagnostic view.
 *
 * Everything recorded here comes from closed sets (an outcome, a reason code,
 * a network). A check never stores the request URL, an address, a response body
 * or the text of a thrown error, so a support summary built from this history
 * cannot leak them. `buildPublicSummary` re-validates every field anyway, so a
 * record that arrives from somewhere else still cannot put free text into the
 * summary.
 */

export type DiagnosticNetwork = 'testnet' | 'mainnet';

export type CheckOutcome = 'reachable' | 'degraded' | 'unavailable';

export type CheckReason =
  | 'ok'
  | 'timeout'
  | 'unreachable'
  | 'http-4xx'
  | 'http-5xx'
  | 'http-other'
  | 'unexpected-body';

/** Overall state shown next to the history; `checking` and `slow` are not outcomes. */
export type DiagnosticStatus = 'checking' | 'slow' | CheckOutcome;

export interface CheckRecord {
  /** Epoch milliseconds at which the check finished. */
  observedAt: number;
  /** The network that was active when the check started. */
  network: DiagnosticNetwork;
  outcome: CheckOutcome;
  reason: CheckReason;
}

/** How many recent checks are kept. */
export const MAX_CHECK_HISTORY = 5;

const OUTCOMES: readonly string[] = ['reachable', 'degraded', 'unavailable'];
const STATUSES: readonly string[] = ['checking', 'slow', ...OUTCOMES];
const REASONS: readonly string[] = [
  'ok',
  'timeout',
  'unreachable',
  'http-4xx',
  'http-5xx',
  'http-other',
  'unexpected-body',
];
const NETWORKS: readonly string[] = ['testnet', 'mainnet'];

/** Human wording for each reason code, shown in the view. */
export const REASON_LABELS: Record<CheckReason, string> = {
  ok: 'Healthy response',
  timeout: 'No answer before the timeout',
  unreachable: 'Could not connect',
  'http-4xx': 'Request rejected (4xx)',
  'http-5xx': 'Server error (5xx)',
  'http-other': 'Unexpected HTTP status',
  'unexpected-body': 'Unexpected response body',
};

/** Reduce an HTTP status to a class; the code itself is not kept. */
export function classifyHttpStatus(status: number): CheckReason {
  if (status >= 400 && status < 500) return 'http-4xx';
  if (status >= 500 && status < 600) return 'http-5xx';
  return 'http-other';
}

/**
 * Add a record to the history, newest first, capped at `MAX_CHECK_HISTORY`.
 * Records for another network are dropped, so a result that finishes after a
 * network switch cannot join the new network's history.
 */
export function appendCheck(history: readonly CheckRecord[], record: CheckRecord): CheckRecord[] {
  return [record, ...history.filter((entry) => entry.network === record.network)].slice(
    0,
    MAX_CHECK_HISTORY,
  );
}

/** Only the records that belong to `network`. */
export function historyForNetwork(
  history: readonly CheckRecord[],
  network: DiagnosticNetwork,
): CheckRecord[] {
  return history.filter((entry) => entry.network === network);
}

function pick(value: unknown, allowed: readonly string[]): string {
  return typeof value === 'string' && allowed.includes(value) ? value : 'unknown';
}

function formatObserved(observedAt: unknown): string {
  if (typeof observedAt !== 'number' || !Number.isFinite(observedAt)) return 'unknown time';
  const date = new Date(observedAt);
  return Number.isNaN(date.getTime()) ? 'unknown time' : date.toISOString();
}

export interface PublicSummaryInput {
  network: DiagnosticNetwork;
  status: DiagnosticStatus;
  history: readonly CheckRecord[];
  /** Epoch milliseconds the summary is generated at. */
  now: number;
}

/**
 * Plain-text summary a user can paste into a support request. It contains the
 * active network, the current status and the recent outcomes with their times,
 * and nothing else.
 */
export function buildPublicSummary(input: PublicSummaryInput): string {
  const lines = [
    'OverSync backend diagnostic summary',
    `Network: ${pick(input.network, NETWORKS)}`,
    `Status: ${pick(input.status, STATUSES)}`,
    `Generated: ${formatObserved(input.now)}`,
  ];
  const records = historyForNetwork(input.history, input.network).slice(0, MAX_CHECK_HISTORY);
  if (records.length === 0) {
    lines.push('Recent checks: none recorded yet');
  } else {
    lines.push(`Recent checks (newest first, up to ${MAX_CHECK_HISTORY}):`);
    records.forEach((record, index) => {
      lines.push(
        `${index + 1}. ${formatObserved(record.observedAt)} ${pick(record.outcome, OUTCOMES)} ${pick(record.reason, REASONS)}`,
      );
    });
  }
  return lines.join('\n');
}
