/**
 * CLI entry point for the bounded event fixture replay tool.
 *
 * Usage: pnpm --filter @oversync/relayer replay:events <fixtures.json>
 *
 * Prints the replay result as JSON. Exits 0 when the replay has no errors and
 * 1 when fixtures are malformed or the replay cannot run.
 */

import { readFileSync } from 'node:fs';
import { replayEventFixtures, ReplayInputError } from './event-replay.js';

function main(): number {
  const file = process.argv[2];
  if (!file) {
    process.stderr.write('Usage: replay:events <fixtures.json>\n');
    return 2;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Could not read fixture file: ${message}\n`);
    return 1;
  }

  try {
    const result = replayEventFixtures(parsed);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return result.ok ? 0 : 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = error instanceof ReplayInputError ? error.code : 'replay_failed';
    process.stderr.write(`${JSON.stringify({ error: code, message })}\n`);
    return 1;
  }
}

process.exitCode = main();
