/**
 * @fileoverview Preset Manager for FusionBridge API
 * @description Manages auction presets and configurations
 */


import {
  AuctionPoint,
  PresetUsageCoverageWarning,
  PresetUsageEntry,
  PresetUsageReport,
  PresetUsageWindow
} from './types.js';
import { gasPriceTracker } from './gas-tracker.js';
import { getCurrentTimestamp } from './utils.js';

/** Default bound for the in-memory preset selection history. */
export const DEFAULT_PRESET_USAGE_HISTORY = 500;

/**
 * Build a deterministic preset usage report from bounded selection history
 * and a preset catalog (issue #576).
 *
 * Pure: neither `entries` nor `catalog` is mutated. The time window is
 * half-open `[from, to)` in Unix seconds. Entries whose preset id is not in
 * the supplied catalog are counted as unknown presets, never dropped.
 */
export function buildPresetUsageReport(input: {
  entries: readonly PresetUsageEntry[];
  /** Supplied catalog of known presets: id plus optional display name. */
  catalog: ReadonlyArray<{ id: string; name?: string }>;
  window: PresetUsageWindow;
  /** Current time in Unix seconds, used to flag a window ending in the future. */
  now?: number;
  /** Configured history capacity (defaults to the number of entries). */
  capacity?: number;
  /** True when at least one older entry was evicted from the history. */
  truncated?: boolean;
}): PresetUsageReport {
  const { entries, catalog, window } = input;
  const capacity = input.capacity ?? entries.length;
  const truncated = input.truncated ?? false;

  if (window.from > window.to) {
    throw new RangeError('window.from must be less than or equal to window.to');
  }

  const catalogById = new Map<string, string | null>();
  for (const preset of catalog) {
    catalogById.set(preset.id, preset.name ?? null);
  }

  const known = new Map<
    string,
    { count: number; successful: number; totalExecutionTimeMs: number }
  >();
  for (const id of catalogById.keys()) {
    known.set(id, { count: 0, successful: 0, totalExecutionTimeMs: 0 });
  }
  const unknown = new Map<string, number>();
  let totalEntries = 0;
  let oldestTimestamp: number | null = null;
  let newestTimestamp: number | null = null;

  for (const entry of entries) {
    if (oldestTimestamp === null || entry.timestamp < oldestTimestamp) {
      oldestTimestamp = entry.timestamp;
    }
    if (newestTimestamp === null || entry.timestamp > newestTimestamp) {
      newestTimestamp = entry.timestamp;
    }
    if (entry.timestamp < window.from || entry.timestamp >= window.to) continue;
    totalEntries += 1;
    const bucket = known.get(entry.presetId);
    if (bucket) {
      bucket.count += 1;
      if (entry.success) bucket.successful += 1;
      bucket.totalExecutionTimeMs += entry.executionTimeMs;
    } else {
      unknown.set(entry.presetId, (unknown.get(entry.presetId) ?? 0) + 1);
    }
  }

  const presets = Array.from(known.entries())
    .map(([presetId, bucket]) => ({
      presetId,
      name: catalogById.get(presetId) ?? null,
      count: bucket.count,
      share: totalEntries === 0 ? 0 : bucket.count / totalEntries,
      successful: bucket.successful,
      failed: bucket.count - bucket.successful,
      successRate: bucket.count === 0 ? 0 : bucket.successful / bucket.count,
      averageExecutionTimeMs:
        bucket.count === 0 ? 0 : bucket.totalExecutionTimeMs / bucket.count,
      totalExecutionTimeMs: bucket.totalExecutionTimeMs
    }))
    .sort((a, b) => b.count - a.count || a.presetId.localeCompare(b.presetId));

  const unknownPresets = Array.from(unknown.entries())
    .map(([presetId, count]) => ({ presetId, count }))
    .sort((a, b) => a.presetId.localeCompare(b.presetId));

  const unknownEntries = unknownPresets.reduce((sum, row) => sum + row.count, 0);
  const knownEntries = totalEntries - unknownEntries;

  const warnings: PresetUsageCoverageWarning[] = [];
  if (entries.length === 0) warnings.push('empty_history');
  if (truncated) {
    warnings.push('history_truncated');
    if (oldestTimestamp !== null && window.from < oldestTimestamp) {
      warnings.push('window_start_uncovered');
    }
  }
  if (typeof input.now === 'number' && window.to > input.now) {
    warnings.push('window_end_uncovered');
  }

  return {
    window: { ...window, durationSeconds: Math.max(0, window.to - window.from) },
    totalEntries,
    knownEntries,
    unknownEntries,
    presets,
    unknownPresets,
    history: {
      capacity,
      size: entries.length,
      truncated,
      oldestTimestamp,
      newestTimestamp
    },
    warnings
  };
}

/**
 * Preset configuration
 */
export interface PresetConfig {
  id: string;
  name: string;
  description: string;
  auctionDuration: number;
  initialRateBump: number;
  points: AuctionPoint[];
  gasCost: {
    gasBumpEstimate: number;
    gasPriceEstimate: string;
  };
  conditions: {
    minAmount?: string;
    maxAmount?: string;
    supportedChains?: string[];
    supportedTokens?: string[];
  };
  metadata: {
    created: number;
    lastUsed: number;
    usageCount: number;
    successRate: number;
  };
}

/**
 * Preset statistics
 */
export interface PresetStats {
  totalQuotes: number;
  successfulFills: number;
  averageExecutionTime: number;
  averagePriceImprovement: number;
  userSatisfaction: number;
}

/**
 * Proposed order criteria used to evaluate auction preset eligibility.
 */
export interface ProposedOrderCriteria {
  amount: string;
  fromChain: string;
  toChain: string;
  fromToken?: string;
  toToken?: string;
}

export type PresetRejectionCode =
  | 'INVALID_AMOUNT'
  | 'AMOUNT_BELOW_MIN'
  | 'AMOUNT_ABOVE_MAX'
  | 'UNSUPPORTED_FROM_CHAIN'
  | 'UNSUPPORTED_TO_CHAIN'
  | 'UNSUPPORTED_FROM_TOKEN'
  | 'UNSUPPORTED_TO_TOKEN';

export interface PresetRejectionReason {
  code: PresetRejectionCode;
  field: 'amount' | 'fromChain' | 'toChain' | 'fromToken' | 'toToken';
  message: string;
  actual: string;
  expected: string;
}

export type PresetEligibilityResult =
  | {
      eligible: true;
      presetId: string;
      presetName: string;
      reasons: [];
    }
  | {
      eligible: false;
      presetId: string;
      presetName: string;
      reasons: PresetRejectionReason[];
    };

export interface PresetEligibilityPreview {
  criteria: ProposedOrderCriteria;
  matching: Extract<PresetEligibilityResult, { eligible: true }>[];
  rejected: Extract<PresetEligibilityResult, { eligible: false }>[];
  hasMatches: boolean;
}

const EXACT_INTEGER_RE = /^(?:0|[1-9]\d*)$/;

function parseExactAmount(raw: string): bigint | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!EXACT_INTEGER_RE.test(trimmed)) return null;
  return BigInt(trimmed);
}

/**
 * Pure, side-effect-free evaluator for preset eligibility against chain, token,
 * and exact integer amount constraints.
 *
 * Returns either a match or deterministically ordered rejection reasons. Does
 * not read clocks, touch usage statistics, or query gas prices.
 */
export function evaluatePresetEligibility(
  preset: PresetConfig,
  criteria: ProposedOrderCriteria
): PresetEligibilityResult {
  const reasons: PresetRejectionReason[] = [];
  const { minAmount, maxAmount, supportedChains, supportedTokens } = preset.conditions;

  const amountBigInt = parseExactAmount(criteria.amount);
  if (amountBigInt === null) {
    reasons.push({
      code: 'INVALID_AMOUNT',
      field: 'amount',
      message: `Amount "${criteria.amount}" must be a non-negative integer string`,
      actual: String(criteria.amount),
      expected: 'non-negative integer string'
    });
  } else {
    if (minAmount !== undefined) {
      const minBigInt = BigInt(minAmount);
      if (amountBigInt < minBigInt) {
        reasons.push({
          code: 'AMOUNT_BELOW_MIN',
          field: 'amount',
          message: `Amount ${amountBigInt.toString()} is below minimum ${minBigInt.toString()}`,
          actual: amountBigInt.toString(),
          expected: `>= ${minBigInt.toString()}`
        });
      }
    }

    if (maxAmount !== undefined) {
      const maxBigInt = BigInt(maxAmount);
      if (amountBigInt > maxBigInt) {
        reasons.push({
          code: 'AMOUNT_ABOVE_MAX',
          field: 'amount',
          message: `Amount ${amountBigInt.toString()} exceeds maximum ${maxBigInt.toString()}`,
          actual: amountBigInt.toString(),
          expected: `<= ${maxBigInt.toString()}`
        });
      }
    }
  }

  if (supportedChains !== undefined) {
    if (!supportedChains.includes(criteria.fromChain)) {
      reasons.push({
        code: 'UNSUPPORTED_FROM_CHAIN',
        field: 'fromChain',
        message: `Source chain "${criteria.fromChain}" is not supported`,
        actual: criteria.fromChain,
        expected: supportedChains.join(', ')
      });
    }
    if (!supportedChains.includes(criteria.toChain)) {
      reasons.push({
        code: 'UNSUPPORTED_TO_CHAIN',
        field: 'toChain',
        message: `Destination chain "${criteria.toChain}" is not supported`,
        actual: criteria.toChain,
        expected: supportedChains.join(', ')
      });
    }
  }

  if (supportedTokens !== undefined) {
    if (criteria.fromToken !== undefined && !supportedTokens.includes(criteria.fromToken)) {
      reasons.push({
        code: 'UNSUPPORTED_FROM_TOKEN',
        field: 'fromToken',
        message: `Source token "${criteria.fromToken}" is not supported`,
        actual: criteria.fromToken,
        expected: supportedTokens.join(', ')
      });
    }
    if (criteria.toToken !== undefined && !supportedTokens.includes(criteria.toToken)) {
      reasons.push({
        code: 'UNSUPPORTED_TO_TOKEN',
        field: 'toToken',
        message: `Destination token "${criteria.toToken}" is not supported`,
        actual: criteria.toToken,
        expected: supportedTokens.join(', ')
      });
    }
  }

  if (reasons.length === 0) {
    return {
      eligible: true,
      presetId: preset.id,
      presetName: preset.name,
      reasons: []
    };
  }

  return {
    eligible: false,
    presetId: preset.id,
    presetName: preset.name,
    reasons
  };
}

/**
 * Pure offline preview over an ordered list of presets.
 */
export function previewPresetEligibility(
  presets: readonly PresetConfig[],
  criteria: ProposedOrderCriteria
): PresetEligibilityPreview {
  const matching: Extract<PresetEligibilityResult, { eligible: true }>[] = [];
  const rejected: Extract<PresetEligibilityResult, { eligible: false }>[] = [];

  for (const preset of presets) {
    const result = evaluatePresetEligibility(preset, criteria);
    if (result.eligible === true) {
      matching.push(result);
    } else {
      rejected.push(result);
    }
  }

  return {
    criteria: { ...criteria },
    matching,
    rejected,
    hasMatches: matching.length > 0
  };
}

/**
 * Preset Manager Class
 */
export class PresetManager {
  private presets: Map<string, PresetConfig> = new Map();
  private presetStats: Map<string, PresetStats> = new Map();
  private usageHistory: PresetUsageEntry[] = [];
  private usageTrimmedCount = 0;
  private readonly maxUsageHistory: number;

  constructor(maxUsageHistory: number = DEFAULT_PRESET_USAGE_HISTORY) {
    this.maxUsageHistory =
      Number.isInteger(maxUsageHistory) && maxUsageHistory > 0
        ? maxUsageHistory
        : DEFAULT_PRESET_USAGE_HISTORY;
    this.initializeDefaultPresets();
  }

  /**
   * Get all available presets
   */
  getAllPresets(): PresetConfig[] {
    return Array.from(this.presets.values());
  }

  /**
   * Get preset by ID
   */
  getPreset(id: string): PresetConfig | null {
    return this.presets.get(id) || null;
  }

  /**
   * Get preset by name
   */
  getPresetByName(name: string): PresetConfig | null {
    for (const preset of this.presets.values()) {
      if (preset.name === name) {
        return preset;
      }
    }
    return null;
  }

  /**
   * Create new preset
   */
  createPreset(config: Omit<PresetConfig, 'id' | 'metadata'>): PresetConfig {
    const id = this.generatePresetId();
    const preset: PresetConfig = {
      ...config,
      id,
      metadata: {
        created: getCurrentTimestamp(),
        lastUsed: 0,
        usageCount: 0,
        successRate: 0
      }
    };

    this.presets.set(id, preset);
    this.presetStats.set(id, {
      totalQuotes: 0,
      successfulFills: 0,
      averageExecutionTime: 0,
      averagePriceImprovement: 0,
      userSatisfaction: 0
    });

    console.log('✅ Preset created:', preset.name);
    return preset;
  }

  /**
   * Update existing preset
   */
  updatePreset(id: string, updates: Partial<PresetConfig>): PresetConfig | null {
    const preset = this.presets.get(id);
    if (!preset) {
      return null;
    }

    const updatedPreset = { ...preset, ...updates };
    this.presets.set(id, updatedPreset);
    
    console.log('🔄 Preset updated:', updatedPreset.name);
    return updatedPreset;
  }

  /**
   * Delete preset
   */
  deletePreset(id: string): boolean {
    const deleted = this.presets.delete(id);
    if (deleted) {
      this.presetStats.delete(id);
      console.log('🗑️ Preset deleted:', id);
    }
    return deleted;
  }

  /**
   * Get recommended preset for parameters
   */
  getRecommendedPreset(
    amount: string,
    fromChain: string,
    toChain: string,
    urgency: 'low' | 'medium' | 'high' = 'medium'
  ): PresetConfig | null {
    const suitablePresets = this.getSuitablePresets(amount, fromChain, toChain);
    
    if (suitablePresets.length === 0) {
      return this.getPreset('medium');
    }

    // Sort by success rate and urgency compatibility
    const scored = suitablePresets.map(preset => ({
      preset,
      score: this.calculatePresetScore(preset, urgency)
    }));

    scored.sort((a, b) => b.score - a.score);
    return scored[0].preset;
  }

  /**
   * Get auction configuration from preset
   */
  getAuctionConfig(presetId: string, customStartTime?: number): any {
    const preset = this.presets.get(presetId);
    if (!preset) {
      return null;
    }

    // Get current gas price recommendation
    const gasRecommendation = gasPriceTracker.getAuctionGasRecommendation(preset.auctionDuration);
    
    return {
      startTime: customStartTime || getCurrentTimestamp() + 5,
      auctionDuration: preset.auctionDuration,
      initialRateBump: preset.initialRateBump,
      points: preset.points,
      gasCost: {
        gasBumpEstimate: preset.gasCost.gasBumpEstimate,
        gasPriceEstimate: gasRecommendation.averageGasPrice
      }
    };
  }

  /**
   * Record preset usage
   */
  recordPresetUsage(
    presetId: string,
    executionTime: number,
    success: boolean,
    timestamp: number = getCurrentTimestamp()
  ): void {
    // Selection history is recorded for every id, including one that is not
    // (or no longer) in the catalog, so retired presets stay visible in the
    // usage report. The buffer keeps only the newest entries.
    this.appendUsageEntry({ presetId, timestamp, executionTimeMs: executionTime, success });

    const preset = this.presets.get(presetId);
    const stats = this.presetStats.get(presetId);
    
    if (!preset || !stats) {
      return;
    }

    // Update preset metadata
    preset.metadata.lastUsed = getCurrentTimestamp();
    preset.metadata.usageCount++;
    
    // Update stats
    stats.totalQuotes++;
    if (success) {
      stats.successfulFills++;
    }
    
    // Update averages
    stats.averageExecutionTime = (stats.averageExecutionTime * (stats.totalQuotes - 1) + executionTime) / stats.totalQuotes;
    preset.metadata.successRate = stats.successfulFills / stats.totalQuotes;
    
    console.log(`📊 Preset ${preset.name} usage recorded`);
  }

  /**
   * Read-only copy of the bounded selection history, oldest first.
   */
  getPresetUsageHistory(): PresetUsageEntry[] {
    return this.usageHistory.map((entry) => ({ ...entry }));
  }

  /**
   * Build a preset usage report for `[window.from, window.to)` without
   * mutating manager state. Preset ids are mapped against the current preset
   * catalog; ids that are missing (for example retired presets) are reported
   * as unknown totals.
   */
  getPresetUsageReport(
    window: PresetUsageWindow,
    options: { now?: number } = {}
  ): PresetUsageReport {
    return buildPresetUsageReport({
      entries: this.usageHistory,
      catalog: Array.from(this.presets.values()).map((preset) => ({
        id: preset.id,
        name: preset.name
      })),
      window,
      now: options.now,
      capacity: this.maxUsageHistory,
      truncated: this.usageTrimmedCount > 0
    });
  }

  private appendUsageEntry(entry: PresetUsageEntry): void {
    this.usageHistory.push(entry);
    while (this.usageHistory.length > this.maxUsageHistory) {
      this.usageHistory.shift();
      this.usageTrimmedCount += 1;
    }
  }

  /**
   * Get preset statistics
   */
  getPresetStats(presetId: string): PresetStats | null {
    return this.presetStats.get(presetId) || null;
  }

  /**
   * Get all preset statistics
   */
  getAllPresetStats(): Map<string, PresetStats> {
    return new Map(this.presetStats);
  }

  /**
   * Optimize presets based on usage data
   */
  optimizePresets(): void {
    console.log('🔧 Optimizing presets based on usage data...');
    
    for (const [presetId, stats] of this.presetStats) {
      const preset = this.presets.get(presetId);
      if (!preset || stats.totalQuotes < 10) {
        continue;
      }

      // Auto-adjust based on success rate
      if (stats.successfulFills / stats.totalQuotes < 0.7) {
        // Decrease rate bump if success rate is low
        preset.initialRateBump = Math.max(200, preset.initialRateBump - 50);
      } else if (stats.successfulFills / stats.totalQuotes > 0.9) {
        // Increase rate bump if success rate is too high (might be leaving money on table)
        preset.initialRateBump = Math.min(1500, preset.initialRateBump + 25);
      }

      // Adjust auction duration based on average execution time
      if (stats.averageExecutionTime < preset.auctionDuration * 0.3) {
        // Reduce duration if most auctions fill quickly
        preset.auctionDuration = Math.max(60, preset.auctionDuration - 30);
      } else if (stats.averageExecutionTime > preset.auctionDuration * 0.8) {
        // Increase duration if auctions are taking too long
        preset.auctionDuration = Math.min(600, preset.auctionDuration + 30);
      }

      console.log(`🔧 Optimized preset ${preset.name}`);
    }
  }

  /**
   * Generate unique preset ID
   */
  private generatePresetId(): string {
    return `preset_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  }

  /**
   * Initialize default presets
   */
  private initializeDefaultPresets(): void {
    // Fast preset
    this.createPreset({
      name: 'fast',
      description: 'Quick execution with higher rate bump',
      auctionDuration: 120,
      initialRateBump: 1000,
      points: [
        { delay: 12, coefficient: 455 },
        { delay: 24, coefficient: 300 },
        { delay: 48, coefficient: 150 }
      ],
      gasCost: {
        gasBumpEstimate: 80,
        gasPriceEstimate: "30"
      },
      conditions: {
        minAmount: "1000000000000000", // 0.001 ETH - Daha düşük minimum
        supportedChains: ['ethereum', 'polygon', 'bsc']
      }
    });

    // Medium preset
    this.createPreset({
      name: 'medium',
      description: 'Balanced execution time and rate',
      auctionDuration: 180,
      initialRateBump: 750,
      points: [
        { delay: 18, coefficient: 375 },
        { delay: 36, coefficient: 250 },
        { delay: 72, coefficient: 125 }
      ],
      gasCost: {
        gasBumpEstimate: 60,
        gasPriceEstimate: "20"
      },
      conditions: {
        minAmount: "1000000000000000", // 0.001 ETH - Daha düşük minimum
        supportedChains: ['ethereum', 'polygon', 'bsc', 'stellar']
      }
    });

    // Slow preset
    this.createPreset({
      name: 'slow',
      description: 'Patient execution for best rates',
      auctionDuration: 300,
      initialRateBump: 500,
      points: [
        { delay: 30, coefficient: 250 },
        { delay: 60, coefficient: 150 },
        { delay: 120, coefficient: 75 }
      ],
      gasCost: {
        gasBumpEstimate: 40,
        gasPriceEstimate: "15"
      },
      conditions: {
        minAmount: "1000000000000000", // 0.001 ETH - Daha düşük minimum
        supportedChains: ['ethereum', 'polygon', 'bsc', 'stellar', 'arbitrum']
      }
    });

    // High-value preset
    this.createPreset({
      name: 'high-value',
      description: 'Optimized for large transactions',
      auctionDuration: 240,
      initialRateBump: 300,
      points: [
        { delay: 24, coefficient: 200 },
        { delay: 48, coefficient: 150 },
        { delay: 96, coefficient: 100 },
        { delay: 144, coefficient: 50 }
      ],
      gasCost: {
        gasBumpEstimate: 50,
        gasPriceEstimate: "25"
      },
      conditions: {
        minAmount: "10000000000000000000", // 10 ETH
        supportedChains: ['ethereum', 'polygon']
      }
    });

    // Low-gas preset
    this.createPreset({
      name: 'low-gas',
      description: 'Optimized for low gas price conditions',
      auctionDuration: 360,
      initialRateBump: 400,
      points: [
        { delay: 36, coefficient: 200 },
        { delay: 72, coefficient: 150 },
        { delay: 144, coefficient: 100 },
        { delay: 216, coefficient: 50 }
      ],
      gasCost: {
        gasBumpEstimate: 30,
        gasPriceEstimate: "10"
      },
      conditions: {
        minAmount: "1000000000000000", // 0.001 ETH
        supportedChains: ['ethereum', 'polygon', 'bsc', 'stellar', 'arbitrum']
      }
    });

    console.log('✅ Default presets initialized');
  }

  /**
   * Offline eligibility preview explaining which presets match a proposed order
   * and why each rejected preset failed. Does not update usage statistics or
   * fetch gas prices.
   */
  previewPresets(criteria: ProposedOrderCriteria): PresetEligibilityPreview {
    return previewPresetEligibility(Array.from(this.presets.values()), criteria);
  }

  /**
   * Get suitable presets for given parameters
   */
  private getSuitablePresets(amount: string, fromChain: string, toChain: string): PresetConfig[] {
    const criteria: ProposedOrderCriteria = { amount, fromChain, toChain };
    const suitable: PresetConfig[] = [];

    for (const preset of this.presets.values()) {
      if (evaluatePresetEligibility(preset, criteria).eligible) {
        suitable.push(preset);
      }
    }

    return suitable;
  }

  /**
   * Calculate preset score for recommendation
   */
  private calculatePresetScore(preset: PresetConfig, urgency: 'low' | 'medium' | 'high'): number {
    let score = 0;

    // Base score from success rate
    score += preset.metadata.successRate * 50;

    // Usage count bonus (popular presets)
    score += Math.min(preset.metadata.usageCount / 100, 1) * 20;

    // Urgency compatibility
    if (urgency === 'high' && preset.auctionDuration <= 120) {
      score += 20;
    } else if (urgency === 'medium' && preset.auctionDuration <= 180) {
      score += 15;
    } else if (urgency === 'low' && preset.auctionDuration >= 240) {
      score += 10;
    }

    // Recent usage bonus
    const daysSinceLastUsed = (getCurrentTimestamp() - preset.metadata.lastUsed) / (24 * 60 * 60);
    if (daysSinceLastUsed < 7) {
      score += 10;
    }

    return score;
  }

  /**
   * Export presets configuration
   */
  exportPresets(): { presets: PresetConfig[], stats: Map<string, PresetStats> } {
    return {
      presets: Array.from(this.presets.values()),
      stats: new Map(this.presetStats)
    };
  }

  /**
   * Import presets configuration
   */
  importPresets(data: { presets: PresetConfig[], stats: Map<string, PresetStats> }): void {
    this.presets.clear();
    this.presetStats.clear();

    for (const preset of data.presets) {
      this.presets.set(preset.id, preset);
    }

    for (const [id, stats] of data.stats) {
      this.presetStats.set(id, stats);
    }

    console.log('✅ Presets imported successfully');
  }
}

// Singleton instance
export const presetManager = new PresetManager();

export default PresetManager; 