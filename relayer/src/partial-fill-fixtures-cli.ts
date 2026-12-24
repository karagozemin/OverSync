/**
 * Command-line wrapper for the partial-fill fixture generator. Local only: no network, no orders.
 *
 *   tsx src/partial-fill-fixtures-cli.ts --seed demo --total 1000 --fragments 4 --steps 8
 *   tsx src/partial-fill-fixtures-cli.ts --seed demo --total 1000 --fragments 4 --steps 8 --out fixture.json
 *   tsx src/partial-fill-fixtures-cli.ts --seed demo --total 1000 --fragments 4 --steps 8 --format table
 *   tsx src/partial-fill-fixtures-cli.ts --replay fixture.json
 */

import { readFileSync, writeFileSync } from 'fs';
import {
  generateFixture,
  parseFixture,
  replayFixture,
  type PartialFillFixture,
  type ScenarioName,
} from './partial-fill-fixtures.js';

function parseArgs(argv: string[]): Record<string, string> {
  const args: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (!flag?.startsWith('--') || value === undefined || value.startsWith('--')) {
      throw new Error(`expected "--name value" pairs, got "${flag ?? ''}"`);
    }
    args[flag.slice(2)] = value;
  }
  return args;
}

/** One line per step, for reading in a terminal. */
function formatTable(fixture: PartialFillFixture): string {
  const lines = fixture.steps.map((step) => {
    const { input, result } = step;
    const outcome = result.outcome === 'accepted' ? 'accepted' : `rejected (${result.reason})`;
    return (
      `#${step.index + 1} ${input.kind} fragment ${input.fragmentIndex} amount ${input.amount}: ${outcome}; ` +
      `filled ${result.filledBefore} -> ${result.filledAfter}, remaining ${result.remainingAfter}, ` +
      `conservation ${result.conservation.ok ? 'ok' : `FAILED ${result.conservation.failed.join(',')}`}`
    );
  });
  const { summary } = fixture;
  lines.push(
    `summary: ${summary.accepted} accepted, ${summary.rejected} rejected, ` +
      `filled ${summary.finalFilled}, remaining ${summary.finalRemaining}, conserved ${summary.conserved}`
  );
  return `${lines.join('\n')}\n`;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));

  if (args.replay) {
    const report = await replayFixture(parseFixture(readFileSync(args.replay, 'utf8')));
    console.log(JSON.stringify(report, null, 2));
    return report.ok ? 0 : 1;
  }

  const fixture = await generateFixture({
    seed: args.seed ?? '',
    total: args.total ?? '',
    fragments: Number(args.fragments),
    steps: Number(args.steps),
    scenario: (args.scenario as ScenarioName | undefined) ?? 'random',
  });
  const text = args.format === 'table' ? formatTable(fixture) : `${JSON.stringify(fixture, null, 2)}\n`;
  if (args.out) {
    writeFileSync(args.out, text);
    console.error(`wrote ${args.out} (${fixture.summary.accepted} accepted, ${fixture.summary.rejected} rejected, conserved: ${fixture.summary.conserved})`);
  } else {
    process.stdout.write(text);
  }
  return fixture.summary.conserved ? 0 : 1;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: Error) => {
    console.error(`error: ${error.message}`);
    process.exitCode = 2;
  }
);
