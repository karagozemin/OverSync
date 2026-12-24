import { describe, expect, it } from 'vitest';
import { GasPriceTracker } from '../src/gas-tracker.js';
import { UptimeMonitor } from '../src/monitoring.js';

describe('GasPriceTracker rolling fee trends', () => {
  it('uses exact integer comparisons and reports median, high percentile, and freshness', () => {
    let now = 1_000_000;
    const tracker = new GasPriceTracker(() => now);
    const large = '900719925474099300000';

    tracker.recordFeeSample('10', '2', now - 3);
    tracker.recordFeeSample(large, '8', now - 2);
    tracker.recordFeeSample('31', '7', now - 1);
    tracker.recordFeeSample('20', '4', now);

    const trends = tracker.getFeeTrends();
    expect(trends.standard).toMatchObject({
      sampleCount: 4,
      median: '25.5',
      highPercentile: large,
      freshness: 'fresh',
      sufficientData: true,
    });
    expect(trends.priority).toMatchObject({
      sampleCount: 4,
      median: '5.5',
      highPercentile: '8',
    });

    now += 61_000;
    expect(tracker.getFeeTrends().standard.freshness).toBe('stale');
  });

  it('replaces equal-timestamp observations and expires samples outside the window', () => {
    let now = 2_000_000;
    const tracker = new GasPriceTracker(() => now);

    tracker.recordFeeSample('1', '1');
    tracker.recordFeeSample('100', '100');
    tracker.recordFeeSample('3', '3', now - 2);
    tracker.recordFeeSample('2', '2', now - 1);
    expect(tracker.getFeeTrends().standard).toMatchObject({
      sampleCount: 3,
      median: '3',
      highPercentile: '100',
    });

    now += 5 * 60_000 + 1;
    const expired = tracker.getFeeTrends().standard;
    expect(expired).toMatchObject({
      sampleCount: 0,
      median: null,
      highPercentile: null,
      freshness: 'unavailable',
      sufficientData: false,
    });
  });

  it('reports insufficient data and excludes malformed fee values', () => {
    const tracker = new GasPriceTracker(() => 3_000_000);
    expect(tracker.recordFeeSample('1.5', '2')).toBe(false);
    tracker.recordFeeSample('10', '2');

    expect(tracker.getFeeTrends().standard).toMatchObject({
      sampleCount: 1,
      median: null,
      highPercentile: null,
      sufficientData: false,
    });
  });

  it('exposes fee trends through uptime monitoring metrics', () => {
    const metrics = new UptimeMonitor().getMetrics();
    expect(metrics.gasFeeTrends).toMatchObject({
      windowMs: 300_000,
      minimumSampleCount: 3,
    });
    expect(metrics.gasFeeTrends.standard).toHaveProperty('freshness');
    expect(metrics.gasFeeTrends.priority).toHaveProperty('sampleCount');
  });
});
