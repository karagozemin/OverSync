import { describe, it, expect } from 'vitest';
import {
  buildPresetUsageReport,
  PresetManager,
  DEFAULT_PRESET_USAGE_HISTORY
} from '../src/preset-manager.js';
import type { PresetUsageEntry } from '../src/types.js';

const catalog = [
  { id: 'fast', name: 'fast' },
  { id: 'medium', name: 'medium' },
  { id: 'slow', name: 'slow' }
];

function entry(overrides: Partial<PresetUsageEntry> = {}): PresetUsageEntry {
  return {
    presetId: 'fast',
    timestamp: 1_000,
    executionTimeMs: 100,
    success: true,
    ...overrides
  };
}

describe('buildPresetUsageReport — pure summary', () => {
  it('counts entries, shares and success stats inside [from, to)', () => {
    const report = buildPresetUsageReport({
      entries: [
        entry({ presetId: 'fast', timestamp: 100, executionTimeMs: 100, success: true }),
        entry({ presetId: 'fast', timestamp: 200, executionTimeMs: 300, success: false }),
        entry({ presetId: 'medium', timestamp: 300, executionTimeMs: 50, success: true }),
        // Bound ticks: at from is included, at to is excluded.
        entry({ presetId: 'slow', timestamp: 400, executionTimeMs: 40, success: true }),
        entry({ presetId: 'slow', timestamp: 99, executionTimeMs: 40, success: true }),
        entry({ presetId: 'slow', timestamp: 500, executionTimeMs: 40, success: true })
      ],
      catalog,
      window: { from: 100, to: 500 }
    });

    expect(report.window).toEqual({ from: 100, to: 500, durationSeconds: 400 });
    expect(report.totalEntries).toBe(4);
    expect(report.knownEntries).toBe(4);
    expect(report.unknownEntries).toBe(0);
    expect(report.warnings).toEqual([]);

    const fast = report.presets.find((p) => p.presetId === 'fast')!;
    expect(fast).toMatchObject({
      name: 'fast',
      count: 2,
      share: 0.5,
      successful: 1,
      failed: 1,
      successRate: 0.5,
      totalExecutionTimeMs: 400,
      averageExecutionTimeMs: 200
    });
    const slow = report.presets.find((p) => p.presetId === 'slow')!;
    expect(slow.count).toBe(1);
    expect(slow.share).toBe(0.25);
  });

  it('keeps duplicate entries as separate selections', () => {
    const duplicates = Array.from({ length: 3 }, () =>
      entry({ presetId: 'fast', timestamp: 150, executionTimeMs: 10, success: true })
    );
    const report = buildPresetUsageReport({
      entries: duplicates,
      catalog,
      window: { from: 0, to: 1_000 }
    });
    const fast = report.presets.find((p) => p.presetId === 'fast')!;
    expect(fast.count).toBe(3);
    expect(fast.totalExecutionTimeMs).toBe(30);
    expect(report.totalEntries).toBe(3);
  });

  it('reports identifiers missing from the supplied catalog as unknown presets', () => {
    const report = buildPresetUsageReport({
      entries: [
        entry({ presetId: 'fast', timestamp: 10 }),
        entry({ presetId: 'retired-preset', timestamp: 20 }),
        entry({ presetId: 'retired-preset', timestamp: 30 }),
        entry({ presetId: 'other-old', timestamp: 40 })
      ],
      catalog,
      window: { from: 0, to: 100 }
    });

    expect(report.knownEntries).toBe(1);
    expect(report.unknownEntries).toBe(3);
    expect(report.unknownPresets).toEqual([
      { presetId: 'other-old', count: 1 },
      { presetId: 'retired-preset', count: 2 }
    ]);
    // Unknown entries still count toward the whole-window share.
    const fast = report.presets.find((p) => p.presetId === 'fast')!;
    expect(fast.share).toBe(0.25);
  });

  it('emits empty_history and zero totals for an empty history', () => {
    const report = buildPresetUsageReport({
      entries: [],
      catalog,
      window: { from: 0, to: 100 }
    });
    expect(report.totalEntries).toBe(0);
    expect(report.unknownEntries).toBe(0);
    expect(report.presets.every((p) => p.count === 0 && p.share === 0 && p.successRate === 0)).toBe(true);
    expect(report.warnings).toEqual(['empty_history']);
    expect(report.history).toEqual({
      capacity: 0,
      size: 0,
      truncated: false,
      oldestTimestamp: null,
      newestTimestamp: null
    });
  });

  it('warns about incomplete windows when history was truncated or ends in the future', () => {
    const report = buildPresetUsageReport({
      entries: [
        entry({ presetId: 'fast', timestamp: 500 }),
        entry({ presetId: 'slow', timestamp: 900 })
      ],
      catalog,
      window: { from: 100, to: 2_000 },
      now: 1_000,
      capacity: 2,
      truncated: true
    });
    expect(report.history).toMatchObject({
      capacity: 2,
      size: 2,
      truncated: true,
      oldestTimestamp: 500,
      newestTimestamp: 900
    });
    expect(report.warnings).toEqual([
      'history_truncated',
      'window_start_uncovered',
      'window_end_uncovered'
    ]);
  });

  it('is deterministic and does not mutate its inputs', () => {
    const entries = [
      entry({ presetId: 'medium', timestamp: 10 }),
      entry({ presetId: 'fast', timestamp: 20 })
    ];
    const suppliedCatalog = [
      { id: 'medium', name: 'medium' },
      { id: 'fast', name: 'fast' }
    ];
    const entriesJson = JSON.stringify(entries);
    const catalogJson = JSON.stringify(suppliedCatalog);

    const first = buildPresetUsageReport({
      entries,
      catalog: suppliedCatalog,
      window: { from: 0, to: 100 }
    });
    const second = buildPresetUsageReport({
      entries,
      catalog: suppliedCatalog,
      window: { from: 0, to: 100 }
    });

    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    expect(JSON.stringify(entries)).toBe(entriesJson);
    expect(JSON.stringify(suppliedCatalog)).toBe(catalogJson);
    // Sorted by count desc, then presetId asc.
    expect(first.presets.map((p) => p.presetId)).toEqual(['fast', 'medium']);
  });
});

describe('PresetManager usage report', () => {
  it('maps current presets and reports retired presets as unknown without mutating state', () => {
    const manager = new PresetManager();
    const fast = manager.getPresetByName('fast')!;
    const medium = manager.getPresetByName('medium')!;
    const slow = manager.getPresetByName('slow')!;

    manager.recordPresetUsage(fast.id, 100, true, 1_000);
    manager.recordPresetUsage(fast.id, 300, false, 1_100);
    manager.recordPresetUsage(medium.id, 200, true, 1_200);
    manager.recordPresetUsage(slow.id, 150, true, 1_300);

    // Retire the slow preset: its history entry must stay visible.
    expect(manager.deletePreset(slow.id)).toBe(true);

    const presetsBefore = JSON.stringify(manager.getAllPresets());
    const statsBefore = JSON.stringify(Array.from(manager.getAllPresetStats().entries()));
    const historyBefore = JSON.stringify(manager.getPresetUsageHistory());

    const report = manager.getPresetUsageReport({ from: 1_000, to: 1_400 }, { now: 1_500 });

    expect(report.totalEntries).toBe(4);
    expect(report.knownEntries).toBe(3);
    expect(report.unknownEntries).toBe(1);
    expect(report.unknownPresets).toEqual([{ presetId: slow.id, count: 1 }]);

    const fastRow = report.presets.find((p) => p.presetId === fast.id)!;
    expect(fastRow).toMatchObject({
      name: 'fast',
      count: 2,
      share: 0.5,
      successful: 1,
      failed: 1,
      averageExecutionTimeMs: 200
    });
    const mediumRow = report.presets.find((p) => p.presetId === medium.id)!;
    expect(mediumRow).toMatchObject({ name: 'medium', count: 1, share: 0.25 });

    expect(JSON.stringify(manager.getAllPresets())).toBe(presetsBefore);
    expect(JSON.stringify(Array.from(manager.getAllPresetStats().entries()))).toBe(statsBefore);
    expect(JSON.stringify(manager.getPresetUsageHistory())).toBe(historyBefore);
  });

  it('bounds the stored history and reports truncation', () => {
    expect(DEFAULT_PRESET_USAGE_HISTORY).toBeGreaterThan(0);
    const manager = new PresetManager(2);
    const fast = manager.getPresetByName('fast')!;

    manager.recordPresetUsage(fast.id, 10, true, 100);
    manager.recordPresetUsage(fast.id, 10, true, 200);
    manager.recordPresetUsage(fast.id, 10, true, 300);

    const history = manager.getPresetUsageHistory();
    expect(history.map((h) => h.timestamp)).toEqual([200, 300]);

    const report = manager.getPresetUsageReport({ from: 0, to: 1_000 }, { now: 1_000 });
    expect(report.totalEntries).toBe(2);
    expect(report.history).toMatchObject({
      capacity: 2,
      size: 2,
      truncated: true,
      oldestTimestamp: 200,
      newestTimestamp: 300
    });
    expect(report.warnings).toContain('history_truncated');
  });

  it('returns copies from getPresetUsageHistory so callers cannot mutate internal state', () => {
    const manager = new PresetManager();
    const fast = manager.getPresetByName('fast')!;
    manager.recordPresetUsage(fast.id, 10, true, 100);

    const history = manager.getPresetUsageHistory();
    history[0].success = false;
    expect(manager.getPresetUsageHistory()[0].success).toBe(true);
  });
});
