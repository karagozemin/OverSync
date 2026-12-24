import { describe, test, expect } from 'vitest';
import {
  compareEvidence,
  EvidenceCompareError,
  MAX_EVIDENCE_FILE_BYTES,
  parseEvidenceExport,
} from './evidence-compare';

const contract = (name: string, chain: string, address: string) => ({
  name,
  chain,
  address,
  explorerUrl: `https://explorer.example/${address}`,
});

function exportJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    appMode: 'testnet-only',
    networkMode: 'testnet',
    contracts: [
      contract('HTLCEscrow', 'Ethereum (Sepolia)', '0xAbC0000000000000000000000000000000000001'),
      contract('oversync-htlc', 'Stellar (testnet)', 'CAAA'),
    ],
    testCoverage: [
      { layer: 'SDK', testCount: 8, framework: 'Vitest' },
      { layer: 'Coordinator', testCount: 4, framework: 'Vitest' },
    ],
    generatedAt: '2026-01-01T00:00:00.000Z',
    orders: [],
    ...overrides,
  });
}

const parse = (text: string, role: 'First export' | 'Second export' = 'First export') =>
  parseEvidenceExport(text, role);

describe('compareEvidence', () => {
  test('identical exports have no differences', () => {
    const r = compareEvidence(parse(exportJson()), parse(exportJson(), 'Second export'));
    expect(r.hasChanges).toBe(false);
  });

  test('reordered contracts and coverage are not changes', () => {
    const reordered = exportJson({
      contracts: [
        contract('oversync-htlc', 'Stellar (testnet)', 'CAAA'),
        contract('HTLCEscrow', 'Ethereum (Sepolia)', '0xAbC0000000000000000000000000000000000001'),
      ],
      testCoverage: [
        { layer: 'Coordinator', testCount: 4, framework: 'Vitest' },
        { layer: 'SDK', testCount: 8, framework: 'Vitest' },
      ],
    });
    expect(compareEvidence(parse(exportJson()), parse(reordered, 'Second export')).hasChanges).toBe(false);
  });

  test('ignores generation timestamps, orders and unknown private fields', () => {
    const noisy = exportJson({
      generatedAt: '2030-12-31T23:59:59.000Z',
      orders: [{ orderId: 'x', status: 'completed' }],
      privateNote: 'do-not-show',
      frontendUrl: 'https://elsewhere.example',
    });
    const r = compareEvidence(parse(exportJson()), parse(noisy, 'Second export'));
    expect(r.hasChanges).toBe(false);
    expect(JSON.stringify(parse(noisy))).not.toContain('do-not-show');
  });

  test('reports address changes, additions and removals matched by chain and name', () => {
    const next = exportJson({
      contracts: [
        contract('HTLCEscrow', 'Ethereum (Sepolia)', '0xDef0000000000000000000000000000000000002'),
        contract('HTLCEscrow', 'Stellar (testnet)', 'CBBB'), // same name, other chain: an addition
        contract('ResolverRegistry', 'Ethereum (Sepolia)', '0x1230000000000000000000000000000000000003'),
      ],
    });
    const r = compareEvidence(parse(exportJson()), parse(next, 'Second export'));
    expect(r.addressChanges).toEqual([
      {
        name: 'HTLCEscrow',
        chain: 'Ethereum (Sepolia)',
        from: '0xAbC0000000000000000000000000000000000001',
        to: '0xDef0000000000000000000000000000000000002',
      },
    ]);
    expect(r.addedContracts.map((c) => `${c.name}@${c.chain}`)).toEqual([
      'ResolverRegistry@Ethereum (Sepolia)',
      'HTLCEscrow@Stellar (testnet)',
    ]);
    expect(r.removedContracts.map((c) => c.name)).toEqual(['oversync-htlc']);
  });

  test('EVM address casing alone is not an address change', () => {
    const next = exportJson({
      contracts: [
        contract('HTLCEscrow', 'Ethereum (Sepolia)', '0xabc0000000000000000000000000000000000001'),
        contract('oversync-htlc', 'Stellar (testnet)', 'CAAA'),
      ],
    });
    expect(compareEvidence(parse(exportJson()), parse(next, 'Second export')).hasChanges).toBe(false);
  });

  test('a coverage-only change is reported and nothing else', () => {
    const next = exportJson({
      testCoverage: [
        { layer: 'SDK', testCount: 12, framework: 'Vitest' },
        { layer: 'Frontend', testCount: 3, framework: 'Vitest' },
      ],
    });
    const r = compareEvidence(parse(exportJson()), parse(next, 'Second export'));
    expect(r.addressChanges).toEqual([]);
    expect(r.addedContracts).toEqual([]);
    expect(r.removedContracts).toEqual([]);
    expect(r.coverageChanges).toEqual([
      { layer: 'SDK', from: { testCount: 8, framework: 'Vitest' }, to: { testCount: 12, framework: 'Vitest' } },
    ]);
    expect(r.addedCoverage.map((c) => c.layer)).toEqual(['Frontend']);
    expect(r.removedCoverage.map((c) => c.layer)).toEqual(['Coordinator']);
    expect(r.hasChanges).toBe(true);
  });

  test('null coverage is treated as no recorded coverage', () => {
    const r = compareEvidence(parse(exportJson({ testCoverage: null })), parse(exportJson(), 'Second export'));
    expect(r.addedCoverage).toHaveLength(2);
  });

  test('refuses to compare different networks', () => {
    const mainnet = exportJson({ networkMode: 'mainnet' });
    expect(() => compareEvidence(parse(exportJson()), parse(mainnet, 'Second export'))).toThrow(/Network mismatch/);
  });
});

describe('parseEvidenceExport validation', () => {
  test('rejects duplicate contract keys', () => {
    const dup = exportJson({
      contracts: [
        contract('HTLCEscrow', 'Ethereum (Sepolia)', '0x1'),
        contract('HTLCEscrow', 'Ethereum (Sepolia)', '0x2'),
      ],
    });
    expect(() => parse(dup)).toThrow(/duplicate contract "HTLCEscrow"/);
  });

  test('rejects duplicate coverage layers', () => {
    const dup = exportJson({
      testCoverage: [
        { layer: 'SDK', testCount: 1, framework: 'Vitest' },
        { layer: 'SDK', testCount: 2, framework: 'Vitest' },
      ],
    });
    expect(() => parse(dup)).toThrow(/duplicate coverage layer/);
  });

  test.each([
    ['not json', '{nope'],
    ['array', '[]'],
    ['bad network', exportJson({ networkMode: 'devnet' })],
    ['contracts not array', exportJson({ contracts: {} })],
    ['contract not object', exportJson({ contracts: ['x'] })],
    ['contract missing address', exportJson({ contracts: [{ name: 'a', chain: 'b' }] })],
    ['overlong field', exportJson({ contracts: [contract('a'.repeat(201), 'c', 'd')] })],
    ['coverage not array', exportJson({ testCoverage: 'many' })],
    ['negative count', exportJson({ testCoverage: [{ layer: 'a', testCount: -1, framework: 'v' }] })],
    ['fractional count', exportJson({ testCoverage: [{ layer: 'a', testCount: 1.5, framework: 'v' }] })],
    ['too many contracts', exportJson({ contracts: Array.from({ length: 201 }, (_, i) => contract(`c${i}`, 'x', 'y')) })],
    ['oversized', ' '.repeat(MAX_EVIDENCE_FILE_BYTES + 1)],
  ])('rejects invalid export: %s', (_name, text) => {
    expect(() => parse(text)).toThrow(EvidenceCompareError);
  });

  test('error messages name the file role', () => {
    expect(() => parse('{nope', 'Second export')).toThrow(/^Second export:/);
  });
});
