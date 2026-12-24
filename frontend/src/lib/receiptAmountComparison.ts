import {
  ETHEREUM_DECIMALS,
  STELLAR_DECIMALS,
  formatAtomicToDecimal,
  parseDecimalToAtomic,
} from '@oversync/sdk';

export type TransferDirection = 'eth-to-xlm' | 'xlm-to-eth';

export interface ReceiptAmountSide {
  orderId: string;
  asset: string;
  network: string;
  /** Decimal string amount in destination token display units. */
  amount: string;
}

export type ReceiptAmountUnavailableReason =
  | 'missing_estimate'
  | 'missing_recorded'
  | 'order_mismatch'
  | 'asset_mismatch'
  | 'network_mismatch'
  | 'invalid_estimate'
  | 'invalid_recorded';

export interface ReceiptAmountComparisonInput {
  direction: TransferDirection;
  orderId: string;
  asset: string;
  network: string;
  expected?: ReceiptAmountSide | null;
  recorded?: ReceiptAmountSide | null;
}

export type ReceiptAmountComparison =
  | {
      status: 'unavailable';
      reason: ReceiptAmountUnavailableReason;
      decimals: number;
      orderId: string;
      asset: string;
      network: string;
      detail: string;
    }
  | {
      status: 'matched' | 'above_estimate' | 'below_estimate';
      decimals: number;
      orderId: string;
      asset: string;
      network: string;
      expectedAtomic: bigint;
      recordedAtomic: bigint;
      /** Signed difference: `recordedAtomic - expectedAtomic`. */
      differenceAtomic: bigint;
      expectedFormatted: string;
      recordedFormatted: string;
      differenceFormatted: string;
      signedDifferenceFormatted: string;
      detail: string;
    };

export function destinationDecimalsForDirection(direction: TransferDirection): number {
  return direction === 'eth-to-xlm' ? STELLAR_DECIMALS : ETHEREUM_DECIMALS;
}

function normalizeScope(value: string): string {
  return value.trim().toLowerCase();
}

/**
 * Compare an optional saved destination estimate with a recorded destination
 * amount for the same order, asset, and network using exact `bigint` math via
 * `@oversync/sdk` amount helpers.
 */
export function compareReceiptAmounts(
  input: ReceiptAmountComparisonInput,
): ReceiptAmountComparison {
  const decimals = destinationDecimalsForDirection(input.direction);
  const base = {
    decimals,
    orderId: input.orderId,
    asset: input.asset,
    network: input.network,
  };

  if (!input.expected || input.expected.amount.trim() === '') {
    return {
      ...base,
      status: 'unavailable',
      reason: 'missing_estimate',
      detail: 'No saved destination estimate is available for this transfer.',
    };
  }

  if (!input.recorded || input.recorded.amount.trim() === '') {
    return {
      ...base,
      status: 'unavailable',
      reason: 'missing_recorded',
      detail: 'No recorded destination amount is available yet for this transfer.',
    };
  }

  if (
    input.expected.orderId !== input.orderId ||
    input.recorded.orderId !== input.orderId
  ) {
    return {
      ...base,
      status: 'unavailable',
      reason: 'order_mismatch',
      detail: 'Estimate or recorded amount belongs to a different order.',
    };
  }

  if (
    normalizeScope(input.expected.asset) !== normalizeScope(input.asset) ||
    normalizeScope(input.recorded.asset) !== normalizeScope(input.asset)
  ) {
    return {
      ...base,
      status: 'unavailable',
      reason: 'asset_mismatch',
      detail: 'Estimate or recorded asset does not match the receipt destination asset.',
    };
  }

  if (
    normalizeScope(input.expected.network) !== normalizeScope(input.network) ||
    normalizeScope(input.recorded.network) !== normalizeScope(input.network)
  ) {
    return {
      ...base,
      status: 'unavailable',
      reason: 'network_mismatch',
      detail: 'Estimate or recorded network does not match the receipt destination network.',
    };
  }

  const expectedParsed = parseDecimalToAtomic(input.expected.amount, decimals);
  if (!expectedParsed.ok) {
    return {
      ...base,
      status: 'unavailable',
      reason: 'invalid_estimate',
      detail: `Saved estimate cannot be represented at ${decimals} decimals (${expectedParsed.code}).`,
    };
  }

  const recordedParsed = parseDecimalToAtomic(input.recorded.amount, decimals);
  if (!recordedParsed.ok) {
    return {
      ...base,
      status: 'unavailable',
      reason: 'invalid_recorded',
      detail: `Recorded amount cannot be represented at ${decimals} decimals (${recordedParsed.code}).`,
    };
  }

  const expectedAtomic = expectedParsed.value;
  const recordedAtomic = recordedParsed.value;
  const differenceAtomic = recordedAtomic - expectedAtomic;

  const expectedFormatted = formatAtomicToDecimal(expectedAtomic, decimals);
  const recordedFormatted = formatAtomicToDecimal(recordedAtomic, decimals);
  const differenceFormatted = formatAtomicToDecimal(differenceAtomic, decimals);
  const signedDifferenceFormatted =
    differenceAtomic > 0n ? `+${differenceFormatted}` : differenceFormatted;

  const status =
    differenceAtomic === 0n
      ? 'matched'
      : differenceAtomic > 0n
        ? 'above_estimate'
        : 'below_estimate';

  const detail =
    status === 'matched'
      ? `Recorded destination amount matches the saved estimate (${recordedFormatted} ${input.asset}).`
      : status === 'above_estimate'
        ? `Recorded amount is ${signedDifferenceFormatted} ${input.asset} above the saved estimate.`
        : `Recorded amount is ${signedDifferenceFormatted} ${input.asset} below the saved estimate.`;

  return {
    ...base,
    status,
    expectedAtomic,
    recordedAtomic,
    differenceAtomic,
    expectedFormatted,
    recordedFormatted,
    differenceFormatted,
    signedDifferenceFormatted,
    detail,
  };
}
