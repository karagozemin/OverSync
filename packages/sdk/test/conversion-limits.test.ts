import { describe, expect, it } from "vitest";

import {
  convertAtomic,
  ETHEREUM_DECIMALS,
  getChainAtomicLimit,
  getExactConversionLimits,
  getTokenPairConversionLimits,
  MAX_ETHEREUM_WEI,
  MAX_STELLAR_STROOPS,
  nearestExactSourceAmounts,
  STELLAR_DECIMALS,
  stroopsToWei,
  weiToStroops,
} from "../src/amounts/index.js";
import {
  NATIVE_ETH_ADDRESS,
  resolveEthereumToken,
  resolveStellarAsset,
} from "../src/assets/index.js";

const SEPOLIA_USDC = "0xa0b86a33e6417c4fd30ad9d05d6b9b7cd6dd11b";
const STELLAR_USDC = "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

function value<T>(result: { ok: true; value: T } | { ok: false; code: string }): T {
  if (!result.ok) {
    throw new Error(`expected exact conversion limits, got ${result.code}`);
  }
  return result.value;
}

describe("exact conversion limits", () => {
  it("derives one-stroop boundaries from 18 and 7 decimals", () => {
    const limits = value(getExactConversionLimits({ fromDecimals: 18, toDecimals: 7 }));

    expect(limits.minSourceIncrement).toBe(10n ** 11n);
    expect(limits.minDestinationIncrement).toBe(1n);
    expect(limits.minSourceAmount).toBe(10n ** 11n);
    expect(limits.minDestinationAmount).toBe(1n);
    expect(value(convertAtomic({ amount: limits.minSourceIncrement, fromDecimals: 18, toDecimals: 7 }))).toBe(
      limits.minDestinationIncrement,
    );
  });

  it("derives one-stroop boundaries on the reverse leg", () => {
    const limits = value(getExactConversionLimits({ fromDecimals: 7, toDecimals: 18 }));

    expect(limits.minSourceIncrement).toBe(1n);
    expect(limits.minDestinationIncrement).toBe(10n ** 11n);
    expect(value(convertAtomic({ amount: limits.minSourceIncrement, fromDecimals: 7, toDecimals: 18 }))).toBe(
      limits.minDestinationIncrement,
    );
  });

  it("walks one unit around every one-unit boundary", () => {
    for (const [fromDecimals, toDecimals] of [
      [18, 7],
      [7, 18],
      [6, 7],
      [7, 6],
      [6, 18],
      [18, 6],
      [7, 7],
    ] as const) {
      const limits = value(getExactConversionLimits({ fromDecimals, toDecimals }));
      const step = limits.minSourceIncrement;

      // One unit below a step is not exact; the step itself is.
      const below = convertAtomic({ amount: step - 1n, fromDecimals, toDecimals });
      if (step === 1n) {
        expect(below).toEqual({ ok: true, value: 0n * limits.minDestinationIncrement });
      } else {
        expect(below).toEqual({ ok: false, code: "precision_loss" });
      }

      expect(value(convertAtomic({ amount: step, fromDecimals, toDecimals }))).toBe(
        limits.minDestinationIncrement,
      );
      expect(value(convertAtomic({ amount: step * 2n, fromDecimals, toDecimals }))).toBe(
        limits.minDestinationIncrement * 2n,
      );
    }
  });

  it("models unequal token precisions", () => {
    // USDC is 6 decimals on Ethereum and 7 on Stellar.
    expect(value(getExactConversionLimits({ fromDecimals: 6, toDecimals: 7 }))).toMatchObject({
      minSourceIncrement: 1n,
      minDestinationIncrement: 10n,
    });

    // The reverse leg needs ten 6-decimal units to make one 7-decimal unit.
    expect(value(getExactConversionLimits({ fromDecimals: 7, toDecimals: 6 }))).toMatchObject({
      minSourceIncrement: 10n,
      minDestinationIncrement: 1n,
    });

    // Equal precision is its own smallest increment.
    expect(value(getExactConversionLimits({ fromDecimals: 7, toDecimals: 7 }))).toMatchObject({
      minSourceIncrement: 1n,
      minDestinationIncrement: 1n,
    });
  });

  it("binds the maximum to the destination integer limit", () => {
    const limits = value(
      getExactConversionLimits({
        fromDecimals: 18,
        toDecimals: 7,
        maxDestinationAtomic: MAX_STELLAR_STROOPS,
      }),
    );

    expect(limits.maxSourceAmount).toBe(MAX_STELLAR_STROOPS * 10n ** 11n);
    expect(limits.maxDestinationAmount).toBe(MAX_STELLAR_STROOPS);
    expect(value(convertAtomic({
      amount: limits.maxSourceAmount!,
      fromDecimals: 18,
      toDecimals: 7,
    }))).toBe(MAX_STELLAR_STROOPS);
  });

  it("binds the maximum to the source integer limit", () => {
    const limits = value(
      getExactConversionLimits({
        fromDecimals: 7,
        toDecimals: 18,
        maxSourceAtomic: MAX_STELLAR_STROOPS,
      }),
    );

    expect(limits.maxSourceAmount).toBe(MAX_STELLAR_STROOPS);
    expect(limits.maxDestinationAmount).toBe(MAX_STELLAR_STROOPS * 10n ** 11n);
  });

  it("refuses an amount past the destination ceiling", () => {
    const limits = value(
      getExactConversionLimits({
        fromDecimals: 18,
        toDecimals: 7,
        maxSourceAtomic: getChainAtomicLimit("ethereum"),
        maxDestinationAtomic: MAX_STELLAR_STROOPS,
      }),
    );

    expect(weiToStroops(limits.maxSourceAmount! + 10n ** 11n)).toEqual({
      ok: false,
      code: "overflow",
    });
  });

  it("refuses ceilings and precisions it cannot model", () => {
    expect(getExactConversionLimits({ fromDecimals: -1, toDecimals: 7 })).toEqual({
      ok: false,
      code: "negative",
    });
    expect(getExactConversionLimits({ fromDecimals: 7.5, toDecimals: 7 })).toEqual({
      ok: false,
      code: "not_a_decimal",
    });
    expect(getExactConversionLimits({ fromDecimals: 37, toDecimals: 7 })).toEqual({
      ok: false,
      code: "overflow",
    });
    expect(
      getExactConversionLimits({ fromDecimals: 18, toDecimals: 7, maxSourceAtomic: -1n }),
    ).toEqual({ ok: false, code: "negative" });
    expect(
      getExactConversionLimits({ fromDecimals: 18, toDecimals: 7, maxDestinationAtomic: 0n }),
    ).toEqual({ ok: false, code: "overflow" });
  });

  it("keeps the limits consistent with the existing converters", () => {
    // Same-decimals path and both bridge legs must round-trip through the
    // existing wei/stroop converters without drift.
    const stroops = [1n, 10n, 10_000_000n, 999_999_999n];
    for (const amount of stroops) {
      const wei = value(stroopsToWei(amount));
      expect(value(weiToStroops(wei))).toBe(amount);
    }

    const ethToXlm = value(
      getExactConversionLimits({
        fromDecimals: ETHEREUM_DECIMALS,
        toDecimals: STELLAR_DECIMALS,
      }),
    );
    const xlmToEth = value(
      getExactConversionLimits({
        fromDecimals: STELLAR_DECIMALS,
        toDecimals: ETHEREUM_DECIMALS,
      }),
    );

    for (let count = 0n; count <= 5n; count += 1n) {
      const source = ethToXlm.minSourceIncrement * count;
      const destination = value(
        convertAtomic({ amount: source, fromDecimals: ethToXlm.fromDecimals, toDecimals: ethToXlm.toDecimals }),
      );
      const back = value(
        convertAtomic({
          amount: destination,
          fromDecimals: xlmToEth.fromDecimals,
          toDecimals: xlmToEth.toDecimals,
        }),
      );
      expect(back).toBe(source);
    }
  });
});

describe("nearest exact source amounts", () => {
  it("offers both neighbours instead of rounding", () => {
    const nearest = value(
      nearestExactSourceAmounts({ amount: 3n * 10n ** 11n + 7n, fromDecimals: 18, toDecimals: 7 }),
    );

    expect(nearest).toEqual({
      amount: 300_000_000_007n,
      exact: false,
      below: 300_000_000_000n,
      above: 400_000_000_000n,
    });
  });

  it("reports an exact amount without moving it", () => {
    const nearest = value(
      nearestExactSourceAmounts({ amount: 500_000_000_000n, fromDecimals: 18, toDecimals: 7 }),
    );

    expect(nearest.exact).toBe(true);
    expect(nearest.below).toBe(500_000_000_000n);
    expect(nearest.above).toBe(500_000_000_000n);
  });

  it("does not invent a neighbour past the ceiling", () => {
    const limits = value(
      getExactConversionLimits({
        fromDecimals: 18,
        toDecimals: 7,
        maxDestinationAtomic: MAX_STELLAR_STROOPS,
      }),
    );
    const nearest = value(
      nearestExactSourceAmounts({
        amount: limits.maxSourceAmount! + 10n ** 11n,
        fromDecimals: 18,
        toDecimals: 7,
        maxDestinationAtomic: MAX_STELLAR_STROOPS,
      }),
    );

    expect(nearest.exact).toBe(false);
    expect(nearest.above).toBeNull();
    expect(nearest.below).toBe(limits.maxSourceAmount);
  });

  it("refuses a negative amount with the existing error code", () => {
    expect(
      nearestExactSourceAmounts({ amount: -1n, fromDecimals: 18, toDecimals: 7 }),
    ).toEqual({ ok: false, code: "negative" });
  });
});

describe("selected token pair limits", () => {
  it("derives ETH to XLM on testnet from registered precision", () => {
    const limits = value(
      getTokenPairConversionLimits({
        from: { chain: "ethereum", asset: NATIVE_ETH_ADDRESS },
        to: { chain: "stellar", asset: "XLM" },
      }),
    );

    expect(limits.network).toBe("testnet");
    expect(limits.source.decimals).toBe(18);
    expect(limits.destination.decimals).toBe(7);
    expect(limits.minSourceIncrement).toBe(10n ** 11n);
    expect(limits.minDestinationIncrement).toBe(1n);
    expect(limits.maxDestinationAmount).toBe(MAX_STELLAR_STROOPS);
  });

  it("derives XLM to ETH on testnet in the other direction", () => {
    const limits = value(
      getTokenPairConversionLimits({
        from: { chain: "stellar", asset: "XLM" },
        to: { chain: "ethereum", asset: NATIVE_ETH_ADDRESS },
      }),
    );

    expect(limits.minSourceIncrement).toBe(1n);
    expect(limits.minDestinationIncrement).toBe(10n ** 11n);
    expect(limits.maxSourceAmount).toBe(MAX_STELLAR_STROOPS);
    expect(limits.maxDestinationAmount).toBe(MAX_STELLAR_STROOPS * 10n ** 11n);
  });

  it("handles unequal USDC precision on both legs", () => {
    const ethToStellar = value(
      getTokenPairConversionLimits({
        from: { chain: "ethereum", asset: SEPOLIA_USDC },
        to: { chain: "stellar", asset: STELLAR_USDC },
      }),
    );
    expect(ethToStellar.minSourceIncrement).toBe(1n);
    expect(ethToStellar.minDestinationIncrement).toBe(10n);

    const stellarToEth = value(
      getTokenPairConversionLimits({
        from: { chain: "stellar", asset: STELLAR_USDC },
        to: { chain: "ethereum", asset: SEPOLIA_USDC },
      }),
    );
    expect(stellarToEth.minSourceIncrement).toBe(10n);
    expect(stellarToEth.minDestinationIncrement).toBe(1n);
  });

  it("resolves the same assets as the existing mapping helpers", () => {
    const limits = value(
      getTokenPairConversionLimits({
        from: { chain: "ethereum", asset: SEPOLIA_USDC.toUpperCase() },
        to: { chain: "stellar", asset: resolveStellarAsset(SEPOLIA_USDC) },
      }),
    );

    expect(limits.source.id).toBe(SEPOLIA_USDC);
    expect(limits.destination.code).toBe("USDC");
    expect(resolveEthereumToken(limits.destination.id)).toBe(SEPOLIA_USDC);
  });

  it("refuses an asset that has no registered precision", () => {
    expect(
      getTokenPairConversionLimits({
        from: { chain: "ethereum", asset: "0x1111111111111111111111111111111111111111" },
        to: { chain: "stellar", asset: "XLM" },
      }),
    ).toEqual({ ok: false, code: "not_a_decimal" });

    // Sepolia USDC is not in the mainnet registry.
    expect(
      getTokenPairConversionLimits({
        network: "mainnet",
        from: { chain: "ethereum", asset: SEPOLIA_USDC },
        to: { chain: "stellar", asset: STELLAR_USDC },
      }),
    ).toEqual({ ok: false, code: "not_a_decimal" });
  });

  it("does not change limits with the network, only with precision", () => {
    const testnet = value(
      getTokenPairConversionLimits({
        network: "testnet",
        from: { chain: "ethereum", asset: NATIVE_ETH_ADDRESS },
        to: { chain: "stellar", asset: "XLM" },
      }),
    );
    const mainnet = value(
      getTokenPairConversionLimits({
        network: "mainnet",
        from: { chain: "ethereum", asset: NATIVE_ETH_ADDRESS },
        to: { chain: "stellar", asset: "XLM" },
      }),
    );

    expect(mainnet.minSourceIncrement).toBe(testnet.minSourceIncrement);
    expect(mainnet.maxSourceAmount).toBe(testnet.maxSourceAmount);
  });

  it("exposes chain integer limits", () => {
    expect(getChainAtomicLimit("stellar")).toBe(MAX_STELLAR_STROOPS);
    expect(getChainAtomicLimit("ethereum")).toBe(MAX_ETHEREUM_WEI);
  });
});
