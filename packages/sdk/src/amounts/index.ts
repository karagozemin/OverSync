import {
  getTokenPairPrecision,
  type AssetChain,
  type AssetMappingNetwork,
  type AssetPrecision,
  type CanonicalStellarAsset,
} from "../assets/index.js";

/**
 * Exact cross-chain amount conversion (issue #236).
 *
 * Ethereum and Stellar do not agree on how finely value can be divided. ETH is
 * quoted in wei — 18 decimal places — while Stellar's smallest unit is the
 * stroop, at 7. One stroop is therefore exactly 10^11 wei, and a wei amount
 * that is not a whole number of stroops has no Stellar representation at all.
 *
 * Truncating such an amount would move the difference to whichever side of the
 * bridge rounds last, and a bridge that quietly keeps a remainder is a bridge
 * that does not balance. Every conversion here is integer arithmetic on
 * `bigint` atomic units, and one that cannot be made exactly is refused rather
 * than rounded.
 */

/** Decimal places in an Ethereum native-token amount (wei). */
export const ETHEREUM_DECIMALS = 18;

/** Decimal places in a Stellar amount (stroops). */
export const STELLAR_DECIMALS = 7;

/**
 * Largest amount Stellar can carry: classic balances and Soroban's `i128`
 * amount fields are signed, and the classic ledger caps at a signed 64-bit
 * stroop count.
 */
export const MAX_STELLAR_STROOPS = 2n ** 63n - 1n;

/** Smallest non-zero amount either chain can express, in its own units. */
export const MIN_STELLAR_STROOPS = 1n;
export const MIN_WEI_PER_STROOP = 10n ** BigInt(ETHEREUM_DECIMALS - STELLAR_DECIMALS);

export type AmountErrorCode =
  | "not_a_decimal"
  | "negative"
  | "precision_loss"
  | "overflow";

export type AmountResult<T> = { ok: true; value: T } | { ok: false; code: AmountErrorCode };

const DECIMAL_PATTERN = /^([+-])?(\d+)(?:\.(\d+))?$/u;

function pow10(exponent: number): bigint {
  return 10n ** BigInt(exponent);
}

/**
 * Reads a decimal string as an exact count of atomic units.
 *
 * The string is never routed through `Number`: at 18 decimals a double cannot
 * even hold 1 ETH in wei without loss. A value finer than the target's smallest
 * unit is refused as `precision_loss`. Trailing zeros are not excess precision —
 * `"1.50"` is exactly `1.5`.
 */
export function parseDecimalToAtomic(value: string, decimals: number): AmountResult<bigint> {
  const match = DECIMAL_PATTERN.exec(value.trim());
  if (!match) {
    return { ok: false, code: "not_a_decimal" };
  }

  const [, sign, whole, fraction = ""] = match;
  if (sign === "-") {
    return { ok: false, code: "negative" };
  }

  const mantissa = BigInt(whole + fraction);

  if (fraction.length <= decimals) {
    return { ok: true, value: mantissa * pow10(decimals - fraction.length) };
  }

  const divisor = pow10(fraction.length - decimals);
  if (mantissa % divisor !== 0n) {
    return { ok: false, code: "precision_loss" };
  }

  return { ok: true, value: mantissa / divisor };
}

/** Renders atomic units as a decimal string with exactly `decimals` places. */
export function formatAtomicToDecimal(atomic: bigint, decimals: number): string {
  const negative = atomic < 0n;
  const magnitude = negative ? -atomic : atomic;
  const scale = pow10(decimals);
  const whole = magnitude / scale;
  const fraction = (magnitude % scale).toString().padStart(decimals, "0");

  return `${negative ? "-" : ""}${whole.toString()}.${fraction}`;
}

/**
 * Rescales an atomic amount between two decimal precisions.
 *
 * Scaling *up* (Stellar to Ethereum) is always exact: every stroop is a whole
 * number of wei. Scaling *down* is exact only when the amount is a whole number
 * of the coarser unit, and is refused otherwise — the caller must decide what
 * to do with a remainder it cannot bridge, rather than have it silently
 * disappear.
 */
export function convertAtomic(input: {
  amount: bigint;
  fromDecimals: number;
  toDecimals: number;
}): AmountResult<bigint> {
  const { amount, fromDecimals, toDecimals } = input;

  if (amount < 0n) {
    return { ok: false, code: "negative" };
  }

  if (toDecimals >= fromDecimals) {
    return { ok: true, value: amount * pow10(toDecimals - fromDecimals) };
  }

  const divisor = pow10(fromDecimals - toDecimals);
  if (amount % divisor !== 0n) {
    return { ok: false, code: "precision_loss" };
  }

  return { ok: true, value: amount / divisor };
}

/**
 * Converts wei to stroops, refusing any amount Stellar cannot carry exactly.
 *
 * Fails with `precision_loss` below one stroop's worth of wei and with
 * `overflow` above the ledger's signed 64-bit stroop ceiling.
 */
export function weiToStroops(wei: bigint): AmountResult<bigint> {
  const converted = convertAtomic({
    amount: wei,
    fromDecimals: ETHEREUM_DECIMALS,
    toDecimals: STELLAR_DECIMALS,
  });

  if (!converted.ok) {
    return converted;
  }

  if (converted.value > MAX_STELLAR_STROOPS) {
    return { ok: false, code: "overflow" };
  }

  return converted;
}

/** Converts stroops to wei. Always exact: one stroop is 10^11 wei. */
export function stroopsToWei(stroops: bigint): AmountResult<bigint> {
  if (stroops > MAX_STELLAR_STROOPS) {
    return { ok: false, code: "overflow" };
  }

  return convertAtomic({
    amount: stroops,
    fromDecimals: STELLAR_DECIMALS,
    toDecimals: ETHEREUM_DECIMALS,
  });
}

/**
 * Whether a wei amount survives a round trip through Stellar unchanged.
 *
 * This is the property the bridge depends on: what is locked on one chain is
 * exactly what is released on the other.
 */
export function isBridgeableWei(wei: bigint): boolean {
  const stroops = weiToStroops(wei);
  if (!stroops.ok) {
    return false;
  }

  const back = stroopsToWei(stroops.value);
  return back.ok && back.value === wei;
}

/** Largest amount an Ethereum uint256 field can carry. */
export const MAX_ETHEREUM_WEI = 2n ** 256n - 1n;

/** Highest decimal precision this module accepts for an asset. */
export const MAX_SUPPORTED_DECIMALS = 36;

function decimalsError(decimals: number): AmountErrorCode | null {
  if (!Number.isInteger(decimals)) {
    return "not_a_decimal";
  }
  if (decimals < 0) {
    return "negative";
  }
  if (decimals > MAX_SUPPORTED_DECIMALS) {
    return "overflow";
  }
  return null;
}

/** Inputs needed to derive the exact limits of a selected token pair. */
export interface ExactConversionInput {
  fromDecimals: number;
  toDecimals: number;
  /** Optional ceiling on the source side, in source atomic units. */
  maxSourceAtomic?: bigint;
  /** Optional ceiling on the destination side, in destination atomic units. */
  maxDestinationAtomic?: bigint;
}

/**
 * Limits of an exact unit conversion, expressed in both atomic units.
 *
 * `minSourceIncrement` is the smallest source amount that is a whole number of
 * destination units. `minDestinationIncrement` is the destination amount that
 * increment converts to. Both are multiples of each side's smallest unit.
 *
 * A `null` maximum means the input gave no ceiling for that side; it does not
 * mean the amount is unlimited on chain.
 */
export interface ExactConversionLimits {
  fromDecimals: number;
  toDecimals: number;
  /** Smallest exact source increment, in source atomic units. */
  minSourceIncrement: bigint;
  /** Destination amount the minimum source increment converts to. */
  minDestinationIncrement: bigint;
  /** Smallest non-zero source amount that converts exactly. */
  minSourceAmount: bigint;
  /** Smallest non-zero destination amount that can be produced exactly. */
  minDestinationAmount: bigint;
  /** Largest source amount that converts exactly inside both ceilings. */
  maxSourceAmount: bigint | null;
  /** Largest exact destination amount inside both ceilings. */
  maxDestinationAmount: bigint | null;
}

/**
 * Derives the exact source increments and representable bounds for a pair of
 * decimal precisions, unit conversion only.
 *
 * Every value is integer arithmetic on `bigint`. The helper reuses the same
 * scaling rule as `convertAtomic`, so its limits agree with the existing
 * converters. Invalid decimals are reported with the existing `AmountErrorCode`
 * values: a non-integer precision is `not_a_decimal`, a negative one is
 * `negative`, and a precision past `MAX_SUPPORTED_DECIMALS` is `overflow`.
 *
 * ```ts
 * // Ethereum (18 decimals) to Stellar (7 decimals): one stroop is 10^11 wei.
 * const ethToXlm = getExactConversionLimits({ fromDecimals: 18, toDecimals: 7 });
 * // ethToXlm.value.minSourceIncrement === 100_000_000_000n
 * // ethToXlm.value.minDestinationIncrement === 1n
 *
 * // Stellar (7 decimals) to Ethereum (18 decimals): every stroop is exact.
 * const xlmToEth = getExactConversionLimits({ fromDecimals: 7, toDecimals: 18 });
 * // xlmToEth.value.minSourceIncrement === 1n
 * // xlmToEth.value.minDestinationIncrement === 100_000_000_000n
 * ```
 *
 * The result describes unit conversion only. It does **not** predict a market
 * exchange rate: how much one asset is worth in the other is a quote-time
 * decision, separate from whether the units divide exactly.
 */
export function getExactConversionLimits(input: ExactConversionInput): AmountResult<ExactConversionLimits> {
  const fromError = decimalsError(input.fromDecimals);
  if (fromError) {
    return { ok: false, code: fromError };
  }

  const toError = decimalsError(input.toDecimals);
  if (toError) {
    return { ok: false, code: toError };
  }

  if (input.maxSourceAtomic !== undefined && input.maxSourceAtomic < 0n) {
    return { ok: false, code: "negative" };
  }
  if (input.maxDestinationAtomic !== undefined && input.maxDestinationAtomic < 0n) {
    return { ok: false, code: "negative" };
  }

  // Source amounts are exact only in multiples of `fromStep`; a source step
  // always lands on a whole number of destination steps.
  const fromStep =
    input.fromDecimals > input.toDecimals ? pow10(input.fromDecimals - input.toDecimals) : 1n;
  const toStep =
    input.toDecimals > input.fromDecimals ? pow10(input.toDecimals - input.fromDecimals) : 1n;

  let sourceCeiling: bigint | null = input.maxSourceAtomic ?? null;
  if (input.maxDestinationAtomic !== undefined) {
    // Only whole destination steps fit under the destination ceiling.
    const fromDestination = (input.maxDestinationAtomic / toStep) * fromStep;
    sourceCeiling =
      sourceCeiling === null || fromDestination < sourceCeiling ? fromDestination : sourceCeiling;
  }

  let maxSourceAmount: bigint | null = null;
  let maxDestinationAmount: bigint | null = null;

  if (sourceCeiling !== null) {
    maxSourceAmount = (sourceCeiling / fromStep) * fromStep;
    if (maxSourceAmount < fromStep) {
      // Nothing non-zero fits under the ceiling, so no exact amount exists.
      return { ok: false, code: "overflow" };
    }
    maxDestinationAmount = (maxSourceAmount / fromStep) * toStep;
  }

  return {
    ok: true,
    value: {
      fromDecimals: input.fromDecimals,
      toDecimals: input.toDecimals,
      minSourceIncrement: fromStep,
      minDestinationIncrement: toStep,
      minSourceAmount: fromStep,
      minDestinationAmount: toStep,
      maxSourceAmount,
      maxDestinationAmount,
    },
  };
}

/** The valid source amounts closest to an input, without rounding it for you. */
export interface NearestExactAmounts {
  /** The amount as supplied. */
  amount: bigint;
  /** True when `amount` itself converts exactly. */
  exact: boolean;
  /** Largest exact amount at or below the input. */
  below: bigint;
  /** Smallest exact amount at or above the input, or `null` past the ceiling. */
  above: bigint | null;
}

/**
 * Reports the nearest exact source amounts for a proposed input.
 *
 * The helper never silently rounds. It returns both candidates and leaves the
 * choice to the caller; an amount past the representable ceiling gets
 * `above: null` and a clamped `below`. A negative amount is refused with the
 * existing `negative` code.
 *
 * ```ts
 * // One wei cannot exist on Stellar. The caller must choose 0 or 10^11 wei.
 * nearestExactSourceAmounts({ amount: 1n, fromDecimals: 18, toDecimals: 7 });
 * // { ok: true, value: { amount: 1n, exact: false, below: 0n, above: 100_000_000_000n } }
 * ```
 */
export function nearestExactSourceAmounts(
  input: ExactConversionInput & { amount: bigint },
): AmountResult<NearestExactAmounts> {
  if (input.amount < 0n) {
    return { ok: false, code: "negative" };
  }

  const limits = getExactConversionLimits(input);
  if (!limits.ok) {
    return limits;
  }

  const step = limits.value.minSourceIncrement;
  const max = limits.value.maxSourceAmount;
  const floored = (input.amount / step) * step;
  const below = max !== null && floored > max ? max : floored;
  const roundedUp = floored === input.amount ? input.amount : floored + step;
  const above = max !== null && roundedUp > max ? null : roundedUp;
  const exact = input.amount % step === 0n && (max === null || input.amount <= max);

  return { ok: true, value: { amount: input.amount, exact, below, above } };
}

/** Integer ceiling on an atomic amount for a chain. */
export function getChainAtomicLimit(chain: AssetChain): bigint {
  return chain === "stellar" ? MAX_STELLAR_STROOPS : MAX_ETHEREUM_WEI;
}

/** Exact limits plus the resolved assets they were derived from. */
export interface TokenPairConversionLimits extends ExactConversionLimits {
  network: AssetMappingNetwork;
  source: AssetPrecision;
  destination: AssetPrecision;
}

/**
 * Derives exact conversion limits for a selected token pair on a network.
 *
 * Asset precision comes from the SDK's supported-asset registry and each side's
 * ceiling comes from that chain's integer limit. An asset that is not in the
 * registry has no known precision and is refused as `not_a_decimal` rather
 * than assumed to match the native coin.
 *
 * ```ts
 * // ETH (18 decimals) to XLM (7 decimals).
 * const direct = getTokenPairConversionLimits({
 *   from: { chain: "ethereum", asset: NATIVE_ETH_ADDRESS },
 *   to: { chain: "stellar", asset: "XLM" },
 * });
 * // direct.value.minSourceIncrement === 100_000_000_000n (wei)
 *
 * // XLM (7 decimals) to ETH (18 decimals).
 * const reverse = getTokenPairConversionLimits({
 *   from: { chain: "stellar", asset: "XLM" },
 *   to: { chain: "ethereum", asset: NATIVE_ETH_ADDRESS },
 * });
 * // reverse.value.minSourceIncrement === 1n (stroop)
 * // reverse.value.minDestinationIncrement === 100_000_000_000n (wei)
 * ```
 *
 * These limits describe unit conversion only. They do **not** predict a market
 * exchange rate: an ETH/XLM quote changes with the market, while the increments
 * above depend only on token precision and integer bounds.
 */
export function getTokenPairConversionLimits(input: {
  network?: AssetMappingNetwork;
  from: { chain: AssetChain; asset: string | CanonicalStellarAsset };
  to: { chain: AssetChain; asset: string | CanonicalStellarAsset };
}): AmountResult<TokenPairConversionLimits> {
  const pair = getTokenPairPrecision(input);
  if (!pair) {
    return { ok: false, code: "not_a_decimal" };
  }

  const limits = getExactConversionLimits({
    fromDecimals: pair.from.decimals,
    toDecimals: pair.to.decimals,
    maxSourceAtomic: getChainAtomicLimit(pair.from.chain),
    maxDestinationAtomic: getChainAtomicLimit(pair.to.chain),
  });

  if (!limits.ok) {
    return limits;
  }

  return {
    ok: true,
    value: {
      ...limits.value,
      network: pair.network,
      source: pair.from,
      destination: pair.to,
    },
  };
}
