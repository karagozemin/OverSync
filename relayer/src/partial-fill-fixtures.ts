/**
 * @fileoverview Deterministic partial-fill fixture generator.
 *
 * Builds bounded sequences of fill attempts in exact integer units from a seed, runs every attempt
 * through the real `ProgressiveFillManager` accounting, and records per-step amounts and
 * conservation results as JSON that can be replayed later.
 *
 * Everything runs against a fresh in-memory manager. Nothing is submitted, signed, sent over a
 * network or written to disk here; production orders and state are never touched.
 *
 * What is modelled, and what is not:
 * - Settlement: the manager leaves an accepted fill `pending` and nothing in this repository marks it
 *   `executed`, which is the only state its accounting counts. The generator marks each accepted fill
 *   `executed` in memory, as a settled fill would be, so remaining amounts move.
 * - Merkle proofs: `verifyProof` does not accept valid proofs for most leaves (see
 *   PARTIAL_FILL_FIXTURES.md), so the proof check is narrowed to "this fragment exists and the secret
 *   hash matches its leaf". Amount accounting, the fragment-used-once rule and order status are the
 *   manager's own. Every fixture states this in `proofVerification`.
 */

import ProgressiveFillManager from './partial-fills.js';

export const FIXTURE_KIND = 'oversync.partial-fill-fixture';
export const FIXTURE_VERSION = 1;
export const MAX_STEPS = 200;
export const MAX_TOTAL_DIGITS = 78;
export const MAX_SEED_LENGTH = 128;
export const PROOF_VERIFICATION = 'leaf-hash-only';

/** `secretsCount` the manager can build: it floors `BigInt(100 / secretsCount)`, which throws otherwise. */
export const SUPPORTED_FRAGMENT_COUNTS = [1, 2, 4, 5, 10, 20, 25, 50, 100] as const;

export type StepKind =
  | 'partial'
  | 'exact_remainder'
  | 'leave_one_unit'
  | 'single_unit'
  | 'overfill'
  | 'repeat_fragment'
  | 'repeat_input';

export type ScenarioName = 'random' | 'single_unit_remainder' | 'overfill' | 'repeat_input';

/** Scripted first steps per scenario; any steps left over are chosen by the seeded generator. */
export const SCENARIOS: Record<ScenarioName, readonly StepKind[]> = {
  random: [],
  single_unit_remainder: ['leave_one_unit', 'overfill', 'single_unit', 'repeat_fragment'],
  overfill: ['partial', 'overfill', 'exact_remainder', 'overfill'],
  repeat_input: ['partial', 'repeat_input', 'repeat_input'],
};

export interface FixtureOptions {
  /** Any non-empty text, up to 128 characters. The same seed and options give the same fixture. */
  seed: string;
  /** Order size in base units: a positive integer string of at most 78 digits. */
  total: string;
  /** Number of fragments (the order's `secretsCount`); one of `SUPPORTED_FRAGMENT_COUNTS`. */
  fragments: number;
  /** Number of fill attempts, 1 to `MAX_STEPS`. */
  steps: number;
  scenario?: ScenarioName;
}

export interface StepInput {
  kind: StepKind;
  fragmentIndex: number;
  /** Base units, as a non-negative integer string. */
  amount: string;
}

export interface ConservationResult {
  /** True when every check passed. */
  ok: boolean;
  /** Names of the checks that failed; empty when `ok`. */
  failed: string[];
}

export interface StepResult {
  outcome: 'accepted' | 'rejected';
  /** The manager's own message for a rejected fill; `null` when accepted. */
  reason: string | null;
  filledBefore: string;
  filledAfter: string;
  remainingBefore: string;
  remainingAfter: string;
  /** The manager's whole-percent progress after the step (it rounds down). */
  fillPercentage: number;
  orderStatus: string;
  /** Sum of accepted amounts in this generator's own ledger, kept apart from the manager. */
  ledgerFilled: string;
  conservation: ConservationResult;
}

export interface FixtureStep {
  index: number;
  input: StepInput;
  result: StepResult;
}

export interface FixtureSummary {
  accepted: number;
  rejected: number;
  finalFilled: string;
  finalRemaining: string;
  /** True when every step conserved. */
  conserved: boolean;
}

export interface PartialFillFixture {
  kind: typeof FIXTURE_KIND;
  version: typeof FIXTURE_VERSION;
  options: Required<FixtureOptions>;
  proofVerification: typeof PROOF_VERIFICATION;
  steps: FixtureStep[];
  summary: FixtureSummary;
}

// ---------------------------------------------------------------------------------------------
// Seeded randomness
// ---------------------------------------------------------------------------------------------

/** FNV-1a (32-bit) over the UTF-16 code units of `text`. */
export function hashSeed(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** mulberry32: a small, well-known 32-bit generator; returns floats in [0, 1). */
export function createRng(seed: string): () => number {
  let state = hashSeed(seed);
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Uniform enough integer in [0, max] for any BigInt `max` >= 0; draws more than enough bits. */
export function randomBigInt(rng: () => number, max: bigint): bigint {
  if (max <= BigInt(0)) return BigInt(0);
  const words = Math.ceil(max.toString(2).length / 32) + 2;
  let value = BigInt(0);
  for (let i = 0; i < words; i++) {
    value = (value << BigInt(32)) | BigInt(Math.floor(rng() * 4294967296));
  }
  return value % (max + BigInt(1));
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)];
}

// ---------------------------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------------------------

const POSITIVE_INTEGER = /^[1-9][0-9]*$/;
const NON_NEGATIVE_INTEGER = /^(0|[1-9][0-9]*)$/;
const STEP_KINDS = new Set<string>([
  'partial',
  'exact_remainder',
  'leave_one_unit',
  'single_unit',
  'overfill',
  'repeat_fragment',
  'repeat_input',
]);

/** Validates and fills in defaults. Throws a plain `Error` naming the first bad field. */
export function normalizeOptions(options: FixtureOptions): Required<FixtureOptions> {
  if (!options || typeof options !== 'object') throw new Error('options must be an object');
  const { seed, total, fragments, steps } = options;
  const scenario: ScenarioName = options.scenario ?? 'random';

  if (typeof seed !== 'string' || seed.length === 0 || seed.length > MAX_SEED_LENGTH) {
    throw new Error(`seed must be 1 to ${MAX_SEED_LENGTH} characters`);
  }
  if (typeof total !== 'string' || !POSITIVE_INTEGER.test(total) || total.length > MAX_TOTAL_DIGITS) {
    throw new Error(`total must be a positive integer string of at most ${MAX_TOTAL_DIGITS} digits`);
  }
  if (!(SUPPORTED_FRAGMENT_COUNTS as readonly number[]).includes(fragments)) {
    throw new Error(
      `fragments must be one of ${SUPPORTED_FRAGMENT_COUNTS.join(', ')} ` +
        '(the merkle tree builder needs a count that divides 100)'
    );
  }
  if (!Number.isInteger(steps) || steps < 1 || steps > MAX_STEPS) {
    throw new Error(`steps must be an integer from 1 to ${MAX_STEPS}`);
  }
  if (!Object.prototype.hasOwnProperty.call(SCENARIOS, scenario)) {
    throw new Error(`scenario must be one of ${Object.keys(SCENARIOS).join(', ')}`);
  }
  return { seed, total, fragments, steps, scenario };
}

function validateInput(input: unknown, fragments: number, where: string): StepInput {
  const value = input as Partial<StepInput> | null;
  if (!value || typeof value !== 'object') throw new Error(`${where}: input must be an object`);
  if (typeof value.kind !== 'string' || !STEP_KINDS.has(value.kind)) throw new Error(`${where}: unknown kind`);
  if (!Number.isInteger(value.fragmentIndex) || value.fragmentIndex! < 0 || value.fragmentIndex! >= fragments) {
    throw new Error(`${where}: fragmentIndex must be an integer from 0 to ${fragments - 1}`);
  }
  if (typeof value.amount !== 'string' || !NON_NEGATIVE_INTEGER.test(value.amount) || value.amount.length > MAX_TOTAL_DIGITS + 1) {
    throw new Error(`${where}: amount must be a non-negative integer string`);
  }
  return { kind: value.kind as StepKind, fragmentIndex: value.fragmentIndex!, amount: value.amount };
}

// ---------------------------------------------------------------------------------------------
// Running steps through the real accounting
// ---------------------------------------------------------------------------------------------

const ORDER_ID_PREFIX = 'fixture-';
const RESOLVER = 'fixture-resolver';

/** Runs `fn` with `console.log` silenced: the manager prints a line when an order completes. */
async function quietly<T>(fn: () => Promise<T>): Promise<T> {
  const original = console.log;
  console.log = () => undefined;
  try {
    return await fn();
  } finally {
    console.log = original;
  }
}

class FixtureSession {
  readonly steps: FixtureStep[] = [];
  private readonly manager = new ProgressiveFillManager({} as never);
  private readonly orderId: string;
  private readonly total: bigint;
  private secretHashes: string[] = [];
  private ledger = BigInt(0);
  private filledFragments = new Set<number>();
  private ready: Promise<void>;

  constructor(private readonly options: Required<FixtureOptions>) {
    this.orderId = `${ORDER_ID_PREFIX}${options.seed}`;
    this.total = BigInt(options.total);
    this.ready = this.initialise();
  }

  private async initialise(): Promise<void> {
    await quietly(async () => {
      const { fragments } = await this.manager.initializePartialFillOrder(
        {
          orderId: this.orderId,
          maker: 'fixture-maker',
          makerAsset: 'fixture-asset',
          takerAsset: 'fixture-asset',
          makingAmount: this.options.total,
          takingAmount: this.options.total,
          srcChainId: 0,
          dstChainId: 0,
          allowPartialFills: true,
          allowMultipleFills: true,
          // A window that never closes, so results do not depend on the clock.
          auctionStartTime: 0,
          auctionEndTime: Number.MAX_SAFE_INTEGER,
          timeLocks: { srcWithdrawal: 0, dstWithdrawal: 0, srcCancellation: 0, dstCancellation: 0 },
        },
        {
          secretsCount: this.options.fragments,
          allowPartialFills: true,
          allowMultipleFills: true,
          minFillAmount: '1',
          maxFillAmount: this.options.total,
          fragmentSize: 100 / this.options.fragments,
        }
      );
      this.secretHashes = fragments.map((fragment) => fragment.secretHash);

      // Narrow the proof check to the leaf (see the file header). Everything else is untouched.
      const tree = (this.manager as unknown as { merkleManagers: Map<string, { verifyProof: unknown }> }).merkleManagers.get(
        this.orderId
      )!;
      tree.verifyProof = (index: number, secretHash: string) =>
        Number.isInteger(index) && this.secretHashes[index] !== undefined && this.secretHashes[index] === secretHash;
    });
  }

  /** What a step planner may rely on: the manager's own view of the order, after settlement. */
  async context(): Promise<{ remaining: bigint; unfilled: number[]; filled: number[] }> {
    await this.ready;
    const progress = await this.manager.calculateFillProgress(this.orderId);
    const filled = [...this.filledFragments].sort((a, b) => a - b);
    const unfilled: number[] = [];
    for (let i = 0; i < this.options.fragments; i++) if (!this.filledFragments.has(i)) unfilled.push(i);
    return { remaining: BigInt(progress.remainingAmount), unfilled, filled };
  }

  async apply(input: StepInput): Promise<FixtureStep> {
    await this.ready;
    const before = await this.manager.calculateFillProgress(this.orderId);

    let outcome = 'accepted' as StepResult['outcome'];
    let reason: string | null = null;
    await quietly(async () => {
      try {
        const { execution } = await this.manager.executePartialFill(
          this.orderId,
          input.fragmentIndex,
          input.amount,
          RESOLVER,
          this.secretHashes[input.fragmentIndex],
          []
        );
        // Settle in memory: the manager only counts `executed` fills.
        execution.status = 'executed';
      } catch (error) {
        outcome = 'rejected';
        reason = (error as Error).message.replace(/^Fill validation failed: /, '');
      }
    });

    if (outcome === 'accepted') {
      this.ledger += BigInt(input.amount);
      this.filledFragments.add(input.fragmentIndex);
    }

    const after = await this.manager.calculateFillProgress(this.orderId);
    const filled = BigInt(after.filledAmount);
    const remaining = BigInt(after.remainingAmount);
    const failed: string[] = [];
    if (filled + remaining !== this.total) failed.push('filled_plus_remaining_equals_total');
    if (filled < BigInt(0) || filled > this.total) failed.push('filled_within_zero_and_total');
    if (filled !== this.ledger) failed.push('manager_filled_equals_ledger');
    if (outcome === 'rejected' && after.filledAmount !== before.filledAmount) failed.push('rejected_step_changed_filled');

    const step: FixtureStep = {
      index: this.steps.length,
      input,
      result: {
        outcome,
        reason,
        filledBefore: before.filledAmount,
        filledAfter: after.filledAmount,
        remainingBefore: before.remainingAmount,
        remainingAfter: after.remainingAmount,
        fillPercentage: after.fillPercentage,
        orderStatus: this.manager.getOrder(this.orderId)!.status,
        ledgerFilled: this.ledger.toString(),
        conservation: { ok: failed.length === 0, failed },
      },
    };
    this.steps.push(step);
    return step;
  }
}

function summarise(steps: FixtureStep[], total: string): FixtureSummary {
  const last = steps[steps.length - 1];
  return {
    accepted: steps.filter((step) => step.result.outcome === 'accepted').length,
    rejected: steps.filter((step) => step.result.outcome === 'rejected').length,
    finalFilled: last ? last.result.filledAfter : '0',
    finalRemaining: last ? last.result.remainingAfter : total,
    conserved: steps.every((step) => step.result.conservation.ok),
  };
}

// ---------------------------------------------------------------------------------------------
// Planning the next attempt
// ---------------------------------------------------------------------------------------------

interface PlanContext {
  remaining: bigint;
  unfilled: number[];
  filled: number[];
  previous: StepInput | null;
}

const ALL_KINDS: readonly StepKind[] = [
  'partial',
  'exact_remainder',
  'leave_one_unit',
  'single_unit',
  'overfill',
  'repeat_fragment',
  'repeat_input',
];

function isPlannable(kind: StepKind, context: PlanContext): boolean {
  switch (kind) {
    case 'leave_one_unit':
      return context.remaining > BigInt(1);
    case 'partial':
    case 'exact_remainder':
    case 'single_unit':
      return context.remaining > BigInt(0);
    case 'overfill':
      return true;
    case 'repeat_fragment':
      return context.filled.length > 0;
    case 'repeat_input':
      return context.previous !== null;
  }
}

/** The fragment an amount-style attempt targets: the first unused one, else (stranded) a used one. */
function targetFragment(context: PlanContext): number {
  return context.unfilled[0] ?? context.filled[0] ?? 0;
}

function plan(kind: StepKind, context: PlanContext, rng: () => number): StepInput {
  switch (kind) {
    case 'partial':
      return { kind, fragmentIndex: pick(rng, context.unfilled.length ? context.unfilled : [targetFragment(context)]), amount: (BigInt(1) + randomBigInt(rng, context.remaining - BigInt(1))).toString() };
    case 'exact_remainder':
      return { kind, fragmentIndex: targetFragment(context), amount: context.remaining.toString() };
    case 'leave_one_unit':
      return { kind, fragmentIndex: targetFragment(context), amount: (context.remaining - BigInt(1)).toString() };
    case 'single_unit':
      return { kind, fragmentIndex: targetFragment(context), amount: '1' };
    case 'overfill':
      return { kind, fragmentIndex: targetFragment(context), amount: (context.remaining + BigInt(1)).toString() };
    case 'repeat_fragment':
      return {
        kind,
        fragmentIndex: pick(rng, context.filled),
        amount: (BigInt(1) + randomBigInt(rng, context.remaining > BigInt(0) ? context.remaining - BigInt(1) : BigInt(0))).toString(),
      };
    case 'repeat_input':
      return { ...context.previous!, kind };
  }
}

// ---------------------------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------------------------

/** Generates a fixture. Same options, same fixture, byte for byte once serialised. */
export async function generateFixture(options: FixtureOptions): Promise<PartialFillFixture> {
  const normalized = normalizeOptions(options);
  const session = new FixtureSession(normalized);
  const rng = createRng(normalized.seed);
  const script = [...SCENARIOS[normalized.scenario]];
  let previous: StepInput | null = null;

  for (let i = 0; i < normalized.steps; i++) {
    const state = await session.context();
    const context: PlanContext = { ...state, previous };
    let kind = script.shift();
    if (kind === undefined || !isPlannable(kind, context)) {
      kind = pick(
        rng,
        ALL_KINDS.filter((candidate) => isPlannable(candidate, context))
      );
    }
    const input = plan(kind, context, rng);
    await session.apply(input);
    previous = input;
  }

  return {
    kind: FIXTURE_KIND,
    version: FIXTURE_VERSION,
    options: normalized,
    proofVerification: PROOF_VERIFICATION,
    steps: session.steps,
    summary: summarise(session.steps, normalized.total),
  };
}

/** Reads a fixture from untrusted JSON. Throws a plain `Error` naming the first problem. */
export function parseFixture(text: string): PartialFillFixture {
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('fixture is not valid JSON');
  }
  if (!data || data.kind !== FIXTURE_KIND) throw new Error(`fixture kind must be ${FIXTURE_KIND}`);
  if (data.version !== FIXTURE_VERSION) throw new Error(`unsupported fixture version ${String(data.version)}`);
  const options = normalizeOptions(data.options);
  if (!Array.isArray(data.steps) || data.steps.length < 1 || data.steps.length > MAX_STEPS) {
    throw new Error(`steps must be an array of 1 to ${MAX_STEPS} entries`);
  }
  data.steps.forEach((step: any, index: number) => {
    validateInput(step?.input, options.fragments, `steps[${index}]`);
  });
  return data as PartialFillFixture;
}

export interface ReplayMismatch {
  step: number;
  field: string;
  recorded: unknown;
  replayed: unknown;
}

export interface ReplayReport {
  ok: boolean;
  stepsReplayed: number;
  mismatches: ReplayMismatch[];
}

/**
 * Runs a fixture's recorded inputs through a fresh manager and compares every recorded result with
 * what the accounting returns now. A mismatch means the accounting changed (or the fixture was edited).
 */
export async function replayFixture(fixture: PartialFillFixture): Promise<ReplayReport> {
  const options = normalizeOptions(fixture.options);
  const session = new FixtureSession(options);
  const mismatches: ReplayMismatch[] = [];

  for (let i = 0; i < fixture.steps.length; i++) {
    const recorded = fixture.steps[i];
    const input = validateInput(recorded.input, options.fragments, `steps[${i}]`);
    const replayed = await session.apply(input);
    const left = recorded.result as unknown as Record<string, unknown>;
    const right = replayed.result as unknown as Record<string, unknown>;
    for (const field of Object.keys(right)) {
      if (JSON.stringify(left?.[field]) !== JSON.stringify(right[field])) {
        mismatches.push({ step: i, field, recorded: left?.[field], replayed: right[field] });
      }
    }
  }

  return { ok: mismatches.length === 0, stepsReplayed: fixture.steps.length, mismatches };
}
