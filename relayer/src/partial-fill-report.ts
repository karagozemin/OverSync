/**
 * @fileoverview Pure partial fill reconciliation report for FusionBridge API
 * @description Order-scoped public diagnostic projection over recorded
 * `FillExecution` records using exact bigint arithmetic. Excludes proof
 * material (`merkleProof`, `secretHash`) and resolver details.
 */

import type { FillExecution } from './partial-fills.js';

export type PartialFillAttemptStatus = FillExecution['status'];

export interface PublicFillAttemptView {
  attemptId: string;
  fragmentIndex: number;
  status: PartialFillAttemptStatus;
  fillAmount: string;
  duplicateCount: number;
  conflicted: boolean;
}

export interface PublicFragmentProgressView {
  fragmentIndex: number;
  status: 'confirmed' | 'pending' | 'failed' | 'cancelled' | 'conflicting';
  confirmedAmount: string;
  attemptCount: number;
  attempts: PublicFillAttemptView[];
}

export type PartialFillConflictCode =
  | 'CONFLICTING_ATTEMPT_RECORD'
  | 'CONFLICTING_FRAGMENT_SUCCESSES'
  | 'INVALID_FILL_AMOUNT';

export interface PartialFillConflict {
  code: PartialFillConflictCode;
  orderId: string;
  fragmentIndex: number;
  attemptIds: string[];
  detail: string;
}

export interface PartialFillDuplicate {
  orderId: string;
  fragmentIndex: number;
  attemptId: string;
  status: PartialFillAttemptStatus;
  fillAmount: string;
  duplicateCount: number;
}

export interface PartialFillStatusCounts {
  pending: number;
  executed: number;
  failed: number;
  cancelled: number;
}

export interface PublicPartialFillProgressReport {
  orderId: string;
  expectedTotalAmount: string | null;
  confirmedFilledAmount: string;
  remainingAmount: string | null;
  statusCounts: PartialFillStatusCounts;
  fragments: PublicFragmentProgressView[];
  duplicateDeliveries: PartialFillDuplicate[];
  conflicts: PartialFillConflict[];
  hasDiscrepancies: boolean;
}

export interface BuildPartialFillReportOptions {
  /** Optional expected order totals keyed by orderId (decimal integer strings). */
  expectedTotalsByOrderId?: Readonly<Record<string, string>>;
}

const EXACT_INTEGER_RE = /^(?:0|[1-9]\d*)$/;

function parseExactInteger(raw: string): bigint | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!EXACT_INTEGER_RE.test(trimmed)) return null;
  return BigInt(trimmed);
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

interface AttemptGroup {
  attemptId: string;
  fragmentIndex: number;
  signatures: Set<string>;
  records: { status: PartialFillAttemptStatus; fillAmount: string; amountBigInt: bigint | null }[];
}

/**
 * Build an order-scoped, JSON-safe public progress report for a single order.
 *
 * - Counts only confirmed (`executed`) amounts using exact `bigint` math.
 * - Deduplicates identical deliveries sharing the same `fillId`.
 * - Flags conflicting records for the same `fillId` and conflicting `executed`
 *   attempts targeting the same `fragmentIndex`, excluding them from totals.
 * - Intentionally omits `merkleProof`, `secretHash`, and `resolver`.
 */
export function buildOrderPartialFillProgressReport(
  orderId: string,
  executions: readonly FillExecution[],
  expectedTotalAmount?: string
): PublicPartialFillProgressReport {
  const orderRecords = executions.filter((exec) => exec.orderId === orderId);

  const statusCounts: PartialFillStatusCounts = {
    pending: 0,
    executed: 0,
    failed: 0,
    cancelled: 0
  };
  const duplicateDeliveries: PartialFillDuplicate[] = [];
  const conflicts: PartialFillConflict[] = [];

  // Pass 1: group strictly by attemptId (`fillId`) to detect duplicates vs conflicts
  // independently of delivery order.
  const byAttemptId = new Map<string, AttemptGroup>();
  for (const exec of orderRecords) {
    const amountBigInt = parseExactInteger(exec.fillAmount);
    const sig = `${exec.fragmentIndex}|${exec.status}|${exec.fillAmount.trim()}`;
    let group = byAttemptId.get(exec.fillId);
    if (!group) {
      group = {
        attemptId: exec.fillId,
        fragmentIndex: exec.fragmentIndex,
        signatures: new Set(),
        records: []
      };
      byAttemptId.set(exec.fillId, group);
    }
    group.signatures.add(sig);
    group.records.push({
      status: exec.status,
      fillAmount: exec.fillAmount.trim(),
      amountBigInt
    });
  }

  // Group resolved attempt views by fragmentIndex.
  const byFragment = new Map<number, PublicFillAttemptView[]>();
  const resolvedAmounts = new Map<string, bigint>();

  for (const attemptId of [...byAttemptId.keys()].sort(compareStrings)) {
    const group = byAttemptId.get(attemptId)!;
    const first = group.records[0]!;
    const duplicateCount = group.records.length - 1;
    const isConflictingAttempt = group.signatures.size > 1;
    const hasInvalidAmount = group.records.some((r) => r.amountBigInt === null);

    if (hasInvalidAmount) {
      conflicts.push({
        code: 'INVALID_FILL_AMOUNT',
        orderId,
        fragmentIndex: group.fragmentIndex,
        attemptIds: [attemptId],
        detail: `Attempt ${attemptId} carries a non-integer fill amount`
      });
    }

    if (isConflictingAttempt) {
      conflicts.push({
        code: 'CONFLICTING_ATTEMPT_RECORD',
        orderId,
        fragmentIndex: group.fragmentIndex,
        attemptIds: [attemptId],
        detail: `Attempt ${attemptId} has conflicting status, fragment, or amount deliveries`
      });
    } else if (duplicateCount > 0) {
      duplicateDeliveries.push({
        orderId,
        fragmentIndex: group.fragmentIndex,
        attemptId,
        status: first.status,
        fillAmount: first.fillAmount,
        duplicateCount
      });
    }

    // Count unique canonical attempt status (conflicting attempts are still tracked in fragments).
    if (!isConflictingAttempt) {
      statusCounts[first.status] += 1;
      if (first.amountBigInt !== null) {
        resolvedAmounts.set(attemptId, first.amountBigInt);
      }
    }

    const view: PublicFillAttemptView = {
      attemptId,
      fragmentIndex: group.fragmentIndex,
      status: first.status,
      fillAmount: first.fillAmount,
      duplicateCount: isConflictingAttempt ? 0 : duplicateCount,
      conflicted: isConflictingAttempt || hasInvalidAmount
    };

    const list = byFragment.get(group.fragmentIndex) ?? [];
    list.push(view);
    byFragment.set(group.fragmentIndex, list);
  }

  // Pass 2: aggregate confirmed volume per fragment, excluding conflicting successes.
  const fragments: PublicFragmentProgressView[] = [];
  let confirmedTotal = 0n;

  for (const fragmentIndex of [...byFragment.keys()].sort((a, b) => a - b)) {
    const attempts = byFragment.get(fragmentIndex)!;
    const validExecuted = attempts.filter(
      (a) => !a.conflicted && a.status === 'executed' && resolvedAmounts.has(a.attemptId)
    );
    const hasAttemptConflict = attempts.some((a) => a.conflicted);

    let fragmentStatus: PublicFragmentProgressView['status'];
    let fragmentConfirmed = 0n;

    if (validExecuted.length > 1) {
      fragmentStatus = 'conflicting';
      conflicts.push({
        code: 'CONFLICTING_FRAGMENT_SUCCESSES',
        orderId,
        fragmentIndex,
        attemptIds: validExecuted.map((a) => a.attemptId).sort(compareStrings),
        detail: `Fragment ${fragmentIndex} has ${validExecuted.length} distinct executed attempts; excluded from totals`
      });
      for (const exec of validExecuted) {
        exec.conflicted = true;
      }
    } else if (hasAttemptConflict) {
      fragmentStatus = 'conflicting';
    } else if (validExecuted.length === 1) {
      fragmentStatus = 'confirmed';
      fragmentConfirmed = resolvedAmounts.get(validExecuted[0]!.attemptId)!;
      confirmedTotal += fragmentConfirmed;
    } else if (attempts.some((a) => a.status === 'pending')) {
      fragmentStatus = 'pending';
    } else if (attempts.some((a) => a.status === 'failed')) {
      fragmentStatus = 'failed';
    } else {
      fragmentStatus = 'cancelled';
    }

    fragments.push({
      fragmentIndex,
      status: fragmentStatus,
      confirmedAmount: fragmentConfirmed.toString(),
      attemptCount: attempts.length,
      attempts
    });
  }

  const parsedExpected =
    expectedTotalAmount !== undefined ? parseExactInteger(expectedTotalAmount) : null;
  const remainingAmount =
    parsedExpected !== null ? (parsedExpected - confirmedTotal).toString() : null;

  return {
    orderId,
    expectedTotalAmount: parsedExpected !== null ? parsedExpected.toString() : null,
    confirmedFilledAmount: confirmedTotal.toString(),
    remainingAmount,
    statusCounts,
    fragments,
    duplicateDeliveries,
    conflicts,
    hasDiscrepancies: duplicateDeliveries.length > 0 || conflicts.length > 0
  };
}

/**
 * Group recorded `FillExecution` entries across multiple orders and produce
 * one JSON-safe public progress report per order in deterministic order.
 */
export function buildPartialFillProgressReports(
  executions: readonly FillExecution[],
  options: BuildPartialFillReportOptions = {}
): PublicPartialFillProgressReport[] {
  const orderIds = [...new Set(executions.map((e) => e.orderId))].sort(compareStrings);
  return orderIds.map((orderId) =>
    buildOrderPartialFillProgressReport(
      orderId,
      executions,
      options.expectedTotalsByOrderId?.[orderId]
    )
  );
}
