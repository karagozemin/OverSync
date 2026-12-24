import { describe, expect, it } from 'vitest';
import {
  MAX_STEPS,
  SCENARIOS,
  createRng,
  generateFixture,
  hashSeed,
  normalizeOptions,
  parseFixture,
  randomBigInt,
  replayFixture,
  type FixtureOptions,
  type PartialFillFixture,
  type ScenarioName,
} from '../src/partial-fill-fixtures.js';

const base: FixtureOptions = { seed: 'unit', total: '1000', fragments: 4, steps: 12 };

function inputs(fixture: PartialFillFixture) {
  return fixture.steps.map((step) => `${step.input.kind}:${step.input.fragmentIndex}:${step.input.amount}`);
}

describe('single-unit remainder', () => {
  it('leaves exactly one unit, rejects an overfill of two, then settles the last unit', async () => {
    const fixture = await generateFixture({ ...base, total: '10', fragments: 2, steps: 4, scenario: 'single_unit_remainder' });
    const [leave, overfill, last, repeat] = fixture.steps;

    expect(leave.input).toMatchObject({ kind: 'leave_one_unit', amount: '9' });
    expect(leave.result).toMatchObject({ outcome: 'accepted', filledAfter: '9', remainingAfter: '1', fillPercentage: 90 });

    expect(overfill.input).toMatchObject({ kind: 'overfill', amount: '2' });
    expect(overfill.result).toMatchObject({ outcome: 'rejected', reason: 'Fill amount exceeds remaining amount', filledAfter: '9' });

    expect(last.input).toMatchObject({ kind: 'single_unit', amount: '1' });
    expect(last.result).toMatchObject({ outcome: 'accepted', filledAfter: '10', remainingAfter: '0', fillPercentage: 100 });

    expect(repeat.result).toMatchObject({ outcome: 'rejected', filledAfter: '10', remainingAfter: '0' });
    expect(fixture.summary).toMatchObject({ finalFilled: '10', finalRemaining: '0', conserved: true });
  });

  it('strands the last unit when the order has one fragment: the used fragment cannot be filled again', async () => {
    const fixture = await generateFixture({ ...base, total: '10', fragments: 1, steps: 3, scenario: 'single_unit_remainder' });
    const stranded = fixture.steps[2];

    expect(stranded.input).toMatchObject({ kind: 'single_unit', fragmentIndex: 0, amount: '1' });
    expect(stranded.result).toMatchObject({ outcome: 'rejected', reason: 'Fragment already filled', remainingAfter: '1' });
    expect(fixture.summary).toMatchObject({ finalFilled: '9', finalRemaining: '1', conserved: true });
  });

  it('works with a total of one unit', async () => {
    const fixture = await generateFixture({ ...base, total: '1', fragments: 1, steps: 3, scenario: 'overfill' });
    expect(fixture.summary.conserved).toBe(true);
    expect(BigInt(fixture.summary.finalFilled) + BigInt(fixture.summary.finalRemaining)).toBe(BigInt(1));
  });
});

describe('overfill', () => {
  it('rejects remaining + 1 with the manager message and leaves every figure unchanged', async () => {
    const fixture = await generateFixture({ ...base, scenario: 'overfill', steps: 4 });
    const overfills = fixture.steps.filter((step) => step.input.kind === 'overfill');

    expect(overfills.length).toBeGreaterThanOrEqual(1);
    for (const step of overfills) {
      expect(BigInt(step.input.amount)).toBe(BigInt(step.result.remainingBefore) + BigInt(1));
      expect(step.result.outcome).toBe('rejected');
      expect(step.result.reason).toBe('Fill amount exceeds remaining amount');
      expect(step.result.filledAfter).toBe(step.result.filledBefore);
      expect(step.result.remainingAfter).toBe(step.result.remainingBefore);
    }
  });

  it('accepts the exact remainder, after which any fill is rejected', async () => {
    const fixture = await generateFixture({ ...base, scenario: 'overfill', steps: 4 });
    const exact = fixture.steps.find((step) => step.input.kind === 'exact_remainder')!;
    expect(exact.result).toMatchObject({ outcome: 'accepted', remainingAfter: '0', filledAfter: '1000' });
    expect(fixture.steps[3].result.outcome).toBe('rejected');
  });
});

describe('repeated input', () => {
  it('accepts the first submission and rejects the identical ones that follow', async () => {
    const fixture = await generateFixture({ ...base, scenario: 'repeat_input', steps: 3 });
    const [first, second, third] = fixture.steps;

    expect(first.result.outcome).toBe('accepted');
    expect(second.input).toMatchObject({ kind: 'repeat_input', fragmentIndex: first.input.fragmentIndex, amount: first.input.amount });
    expect(third.input).toMatchObject({ kind: 'repeat_input', fragmentIndex: first.input.fragmentIndex, amount: first.input.amount });
    for (const step of [second, third]) {
      expect(step.result).toMatchObject({ outcome: 'rejected', reason: 'Fragment already filled' });
      expect(step.result.filledAfter).toBe(first.result.filledAfter);
    }
    expect(fixture.summary).toMatchObject({ accepted: 1, rejected: 2, conserved: true });
  });

  it('a repeat of a rejected input is rejected again and changes nothing', async () => {
    const fixture = await generateFixture({ ...base, total: '10', fragments: 2, steps: 6, scenario: 'single_unit_remainder' });
    expect(fixture.summary.conserved).toBe(true);
    const rejected = fixture.steps.filter((step) => step.result.outcome === 'rejected');
    for (const step of rejected) expect(step.result.filledAfter).toBe(step.result.filledBefore);
  });
});

describe('seed reproducibility', () => {
  it('the same seed and options give a byte-identical fixture', async () => {
    const a = await generateFixture({ ...base, steps: 40 });
    const b = await generateFixture({ ...base, steps: 40 });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  it('is unaffected by a run in between, and by the clock', async () => {
    const before = await generateFixture({ ...base, seed: 'x', steps: 30 });
    const realNow = Date.now;
    Date.now = () => 1;
    try {
      await generateFixture({ ...base, seed: 'other', steps: 30 });
      const during = await generateFixture({ ...base, seed: 'x', steps: 30 });
      expect(JSON.stringify(during)).toBe(JSON.stringify(before));
    } finally {
      Date.now = realNow;
    }
  });

  it('different seeds give different sequences', async () => {
    const seen = new Set<string>();
    for (const seed of ['a', 'b', 'c', 'd', 'e', 'f']) seen.add(inputs(await generateFixture({ ...base, seed, steps: 20 })).join('|'));
    expect(seen.size).toBeGreaterThan(1);
  });

  it('the generator is a fixed function of the seed text', () => {
    expect(hashSeed('demo')).toBe(hashSeed('demo'));
    expect(hashSeed('demo')).not.toBe(hashSeed('demp'));
    const a = createRng('demo');
    const b = createRng('demo');
    expect([a(), a(), a()]).toEqual([b(), b(), b()]);
  });
});

describe('exact integer units', () => {
  it('stays exact beyond 2^53 and for 78-digit totals', async () => {
    for (const total of ['9007199254740993', '123456789012345678901234567890', '9'.repeat(78)]) {
      const fixture = await generateFixture({ ...base, total, steps: 30 });
      expect(fixture.summary.conserved).toBe(true);
      expect(BigInt(fixture.summary.finalFilled) + BigInt(fixture.summary.finalRemaining)).toBe(BigInt(total));
      for (const step of fixture.steps) expect(step.input.amount).toMatch(/^(0|[1-9][0-9]*)$/);
    }
  });

  it('randomBigInt never leaves its range and reaches both ends of a small one', () => {
    const rng = createRng('range');
    const seen = new Set<string>();
    for (let i = 0; i < 400; i++) {
      const value = randomBigInt(rng, BigInt(3));
      expect(value >= BigInt(0) && value <= BigInt(3)).toBe(true);
      seen.add(value.toString());
    }
    expect([...seen].sort()).toEqual(['0', '1', '2', '3']);
    expect(randomBigInt(rng, BigInt(0))).toBe(BigInt(0));
  });
});

describe('conservation', () => {
  it('holds at every step for many seeds, fragment counts and scenarios', async () => {
    const scenarios = Object.keys(SCENARIOS) as ScenarioName[];
    for (const fragments of [1, 2, 4, 10, 100]) {
      for (const scenario of scenarios) {
        for (const seed of ['s0', 's1', 's2']) {
          const fixture = await generateFixture({ seed, total: '777', fragments, steps: 25, scenario });
          for (const step of fixture.steps) {
            expect(step.result.conservation, `${fragments}/${scenario}/${seed}#${step.index}`).toEqual({ ok: true, failed: [] });
            expect(BigInt(step.result.filledAfter) + BigInt(step.result.remainingAfter)).toBe(BigInt(777));
            expect(step.result.filledAfter).toBe(step.result.ledgerFilled);
          }
        }
      }
    }
  });

  it('records each step before and after, chained from one step to the next', async () => {
    const fixture = await generateFixture({ ...base, steps: 30 });
    expect(fixture.steps[0].result.filledBefore).toBe('0');
    expect(fixture.steps[0].result.remainingBefore).toBe('1000');
    for (let i = 1; i < fixture.steps.length; i++) {
      expect(fixture.steps[i].result.filledBefore).toBe(fixture.steps[i - 1].result.filledAfter);
      expect(fixture.steps[i].result.remainingBefore).toBe(fixture.steps[i - 1].result.remainingAfter);
    }
  });
});

describe('bounds and input checks', () => {
  it.each([
    [{ seed: '' }, /seed/],
    [{ seed: 'x'.repeat(129) }, /seed/],
    [{ total: '0' }, /total/],
    [{ total: '-5' }, /total/],
    [{ total: '1.5' }, /total/],
    [{ total: '007' }, /total/],
    [{ total: '1e3' }, /total/],
    [{ total: '9'.repeat(79) }, /total/],
    [{ fragments: 3 }, /fragments/],
    [{ fragments: 0 }, /fragments/],
    [{ fragments: 200 }, /fragments/],
    [{ steps: 0 }, /steps/],
    [{ steps: MAX_STEPS + 1 }, /steps/],
    [{ steps: 1.5 }, /steps/],
    [{ scenario: 'nope' as ScenarioName }, /scenario/],
  ])('rejects %j before doing anything', async (patch, message) => {
    await expect(generateFixture({ ...base, ...patch })).rejects.toThrow(message);
  });

  it('accepts the limits themselves', async () => {
    expect(normalizeOptions({ ...base, steps: MAX_STEPS, fragments: 100, total: '9'.repeat(78) }).steps).toBe(MAX_STEPS);
    expect((await generateFixture({ ...base, steps: MAX_STEPS })).steps).toHaveLength(MAX_STEPS);
  });

  it('restores console.log after a run, including a failed one', async () => {
    const original = console.log;
    await generateFixture({ ...base, steps: 3 });
    expect(console.log).toBe(original);
    await expect(generateFixture({ ...base, steps: 0 })).rejects.toThrow();
    expect(console.log).toBe(original);
  });
});

describe('replay', () => {
  it('replays a generated fixture with no differences, after a JSON round trip', async () => {
    const fixture = await generateFixture({ ...base, steps: 30 });
    const report = await replayFixture(parseFixture(JSON.stringify(fixture)));
    expect(report).toEqual({ ok: true, stepsReplayed: 30, mismatches: [] });
  });

  it('reports exactly which step and field differ when a recorded result is edited', async () => {
    const fixture = await generateFixture({ ...base, steps: 10 });
    const edited = JSON.parse(JSON.stringify(fixture)) as PartialFillFixture;
    edited.steps[4].result.filledAfter = '999999';
    const report = await replayFixture(edited);

    expect(report.ok).toBe(false);
    expect(report.mismatches).toHaveLength(1);
    expect(report.mismatches[0]).toMatchObject({ step: 4, field: 'filledAfter', recorded: '999999' });
  });

  it('detects an edited input, because the replayed accounting no longer matches the record', async () => {
    const fixture = await generateFixture({ ...base, steps: 10, scenario: 'overfill' });
    const edited = JSON.parse(JSON.stringify(fixture)) as PartialFillFixture;
    edited.steps[0].input.amount = '1';
    expect((await replayFixture(edited)).ok).toBe(false);
  });

  it('refuses malformed fixtures', async () => {
    const fixture = await generateFixture({ ...base, steps: 3 });
    const text = JSON.stringify(fixture);
    const mutate = (change: (value: any) => void) => {
      const copy = JSON.parse(text);
      change(copy);
      return JSON.stringify(copy);
    };
    expect(() => parseFixture('not json')).toThrow(/valid JSON/);
    expect(() => parseFixture('[]')).toThrow(/kind/);
    expect(() => parseFixture(mutate((v) => (v.version = 2)))).toThrow(/version/);
    expect(() => parseFixture(mutate((v) => (v.steps = [])))).toThrow(/steps/);
    expect(() => parseFixture(mutate((v) => (v.steps[0].input.amount = '-1')))).toThrow(/amount/);
    expect(() => parseFixture(mutate((v) => (v.steps[0].input.amount = '1.5')))).toThrow(/amount/);
    expect(() => parseFixture(mutate((v) => (v.steps[0].input.fragmentIndex = 9)))).toThrow(/fragmentIndex/);
    expect(() => parseFixture(mutate((v) => (v.steps[0].input.kind = 'drain')))).toThrow(/kind/);
    expect(() => parseFixture(mutate((v) => (v.options.fragments = 3)))).toThrow(/fragments/);
  });
});
