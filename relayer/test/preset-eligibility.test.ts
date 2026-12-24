import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  PresetManager,
  evaluatePresetEligibility,
  previewPresetEligibility,
  type PresetConfig
} from '../src/preset-manager.js';
import { gasPriceTracker } from '../src/gas-tracker.js';

function makePreset(
  overrides: Partial<PresetConfig> & { id: string; name: string }
): PresetConfig {
  return {
    description: 'test preset',
    auctionDuration: 180,
    initialRateBump: 500,
    points: [],
    gasCost: { gasBumpEstimate: 50, gasPriceEstimate: '20' },
    conditions: {},
    metadata: {
      created: 1_700_000_000,
      lastUsed: 0,
      usageCount: 0,
      successRate: 0
    },
    ...overrides
  };
}

describe('preset eligibility evaluator & offline preview (#552)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('treats minAmount and maxAmount boundaries as inclusive with exact BigInt math', () => {
    const min = '9007199254740993000000000'; // > Number.MAX_SAFE_INTEGER
    const max = '9007199254740993000000002';
    const preset = makePreset({
      id: 'bounded',
      name: 'bounded',
      conditions: {
        minAmount: min,
        maxAmount: max,
        supportedChains: ['ethereum', 'stellar']
      }
    });

    expect(
      evaluatePresetEligibility(preset, {
        amount: min,
        fromChain: 'ethereum',
        toChain: 'stellar'
      }).eligible
    ).toBe(true);

    expect(
      evaluatePresetEligibility(preset, {
        amount: max,
        fromChain: 'ethereum',
        toChain: 'stellar'
      }).eligible
    ).toBe(true);

    const below = evaluatePresetEligibility(preset, {
      amount: '9007199254740992999999999',
      fromChain: 'ethereum',
      toChain: 'stellar'
    });
    expect(below.eligible).toBe(false);
    if (!below.eligible) {
      expect(below.reasons.map((r) => r.code)).toEqual(['AMOUNT_BELOW_MIN']);
    }

    const above = evaluatePresetEligibility(preset, {
      amount: '9007199254740993000000003',
      fromChain: 'ethereum',
      toChain: 'stellar'
    });
    expect(above.eligible).toBe(false);
    if (!above.eligible) {
      expect(above.reasons.map((r) => r.code)).toEqual(['AMOUNT_ABOVE_MAX']);
    }
  });

  it('passes presets whose conditions are absent', () => {
    const unrestricted = makePreset({ id: 'any', name: 'any', conditions: {} });
    const result = evaluatePresetEligibility(unrestricted, {
      amount: '1',
      fromChain: 'solana',
      toChain: 'stellar',
      fromToken: 'SOL',
      toToken: 'XLM'
    });
    expect(result).toEqual({
      eligible: true,
      presetId: 'any',
      presetName: 'any',
      reasons: []
    });
  });

  it('returns ordered rejection reasons when multiple criteria fail', () => {
    const strictPreset = makePreset({
      id: 'strict',
      name: 'strict',
      conditions: {
        minAmount: '1000',
        maxAmount: '5000',
        supportedChains: ['ethereum'],
        supportedTokens: ['ETH', 'USDC']
      }
    });

    const result = evaluatePresetEligibility(strictPreset, {
      amount: '500',
      fromChain: 'arbitrum',
      toChain: 'stellar',
      fromToken: 'ARB',
      toToken: 'XLM'
    });

    expect(result.eligible).toBe(false);
    if (!result.eligible) {
      expect(result.reasons.map((r) => r.code)).toEqual([
        'AMOUNT_BELOW_MIN',
        'UNSUPPORTED_FROM_CHAIN',
        'UNSUPPORTED_TO_CHAIN',
        'UNSUPPORTED_FROM_TOKEN',
        'UNSUPPORTED_TO_TOKEN'
      ]);
    }
  });

  it('reports INVALID_AMOUNT cleanly without throwing', () => {
    const preset = makePreset({
      id: 'p1',
      name: 'p1',
      conditions: { minAmount: '10', supportedChains: ['ethereum'] }
    });
    const result = evaluatePresetEligibility(preset, {
      amount: '12.5',
      fromChain: 'polygon',
      toChain: 'ethereum'
    });
    expect(result.eligible).toBe(false);
    if (!result.eligible) {
      expect(result.reasons.map((r) => r.code)).toEqual([
        'INVALID_AMOUNT',
        'UNSUPPORTED_FROM_CHAIN'
      ]);
    }
  });

  it('handles an order with no matching presets in offline preview', () => {
    const manager = new PresetManager();
    const preview = manager.previewPresets({
      amount: '10', // below every default preset minAmount
      fromChain: 'ethereum',
      toChain: 'stellar'
    });

    expect(preview.hasMatches).toBe(false);
    expect(preview.matching).toEqual([]);
    expect(preview.rejected.length).toBe(manager.getAllPresets().length);
  });

  it('matches production selection parity without updating stats or fetching gas prices', () => {
    const manager = new PresetManager();
    const gasSpy = vi.spyOn(gasPriceTracker, 'getAuctionGasRecommendation');

    const beforeSnapshots = manager.getAllPresets().map((p) => ({
      id: p.id,
      metadata: { ...p.metadata },
      stats: manager.getPresetStats(p.id) ? { ...manager.getPresetStats(p.id)! } : null
    }));

    const criteria = {
      amount: '1000000000000000',
      fromChain: 'ethereum',
      toChain: 'stellar'
    };
    const preview = manager.previewPresets(criteria);
    expect(preview.hasMatches).toBe(true);
    expect(preview.matching.map((m) => m.presetName)).toEqual([
      'medium',
      'slow',
      'low-gas'
    ]);
    expect(preview.rejected.map((r) => r.presetName)).toEqual(['fast', 'high-value']);

    const fastRejected = preview.rejected.find((r) => r.presetName === 'fast')!;
    expect(fastRejected.reasons.map((r) => r.code)).toEqual(['UNSUPPORTED_TO_CHAIN']);

    const highValueRejected = preview.rejected.find((r) => r.presetName === 'high-value')!;
    expect(highValueRejected.reasons.map((r) => r.code)).toEqual([
      'AMOUNT_BELOW_MIN',
      'UNSUPPORTED_TO_CHAIN'
    ]);

    // Parity with production selection: recommended preset must be among matching presets
    const recommended = manager.getRecommendedPreset(
      criteria.amount,
      criteria.fromChain,
      criteria.toChain,
      'medium'
    );
    expect(recommended).not.toBeNull();
    expect(preview.matching.map((m) => m.presetId)).toContain(recommended!.id);

    // No side effects from previewing
    expect(gasSpy).not.toHaveBeenCalled();
    const afterSnapshots = manager.getAllPresets().map((p) => ({
      id: p.id,
      metadata: { ...p.metadata },
      stats: manager.getPresetStats(p.id) ? { ...manager.getPresetStats(p.id)! } : null
    }));
    expect(afterSnapshots).toEqual(beforeSnapshots);

    // Standalone helper preserves preset ordering
    const standalone = previewPresetEligibility(manager.getAllPresets(), criteria);
    expect(standalone).toEqual(preview);
  });
});
