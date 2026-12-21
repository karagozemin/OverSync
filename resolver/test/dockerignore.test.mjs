import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const rules = readFileSync(new URL('../Dockerfile.dockerignore', import.meta.url), 'utf8')
  .split(/\r?\n/)
  .map((line) => line.trim())
  .filter((line) => line && !line.startsWith('#'));

function isIgnored(path) {
  let ignored = false;
  for (const rule of rules) {
    const negated = rule.startsWith('!');
    const pattern = negated ? rule.slice(1) : rule;
    const matches =
      pattern === '**' ||
      path === pattern.replace(/\/$/, '') ||
      (pattern.endsWith('/**') && path.startsWith(`${pattern.slice(0, -3)}/`));
    if (matches) ignored = !negated;
  }
  return ignored;
}

test('resolver Docker context excludes local files and generated artifacts', () => {
  for (const path of [
    '.git/config', '.env', '.env.local', 'operator.env', 'operator.env.local',
    'resolver/.env', 'resolver/node_modules/pkg/index.js', 'resolver/dist/index.js',
    'packages/sdk/.env', 'packages/sdk/dist/index.js', 'node_modules/pkg/index.js',
    'coverage/index.html', '.coverage/data', '.nyc_output/data', 'coverage.lcov',
    '.cache/data', '.eslintcache', '.turbo/data', '.pnpm-store/data',
    'tsconfig.tsbuildinfo', '.vscode/tasks.json', '.idea/workspace.xml',
    'operator.code-workspace', '.DS_Store', 'debug.log', 'tmp/data', 'temp/data',
  ]) {
    assert.ok(isIgnored(path), `${path} would enter the Docker context`);
  }
});

test('resolver image inputs and SDK workspace sources remain in the build context', () => {
  for (const input of [
    'package.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'resolver/package.json',
    'resolver/tsconfig.json',
    'resolver/src/index.ts',
    'packages/sdk/package.json',
    'packages/sdk/tsconfig.json',
    'packages/sdk/src/index.ts',
  ]) {
    assert.ok(!isIgnored(input), `${input} is excluded`);
  }
});
