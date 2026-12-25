/**
 * Local comparison of two public deployment evidence exports.
 *
 * Pure and offline: it only works on text the reviewer picked from their own
 * disk. Only the public contract list, the network and the recorded test
 * coverage are read. Generation timestamps, orders and every unknown field
 * are dropped during parsing, so they can neither affect the result nor be
 * shown.
 */

/** Upper bound on one export file, checked before the file is read. */
export const MAX_EVIDENCE_FILE_BYTES = 256 * 1024;
const MAX_CONTRACTS = 200;
const MAX_COVERAGE_ENTRIES = 100;
const MAX_FIELD_LENGTH = 200;
const MAX_TEST_COUNT = 1_000_000;

export type EvidenceRole = 'First export' | 'Second export';

export interface ComparableContract {
  name: string;
  chain: string;
  address: string;
}

export interface ComparableCoverage {
  layer: string;
  testCount: number;
  framework: string;
}

export interface ComparableEvidence {
  networkMode: string;
  contracts: ComparableContract[];
  /** `null` when the export records no coverage. */
  testCoverage: ComparableCoverage[] | null;
}

export interface AddressChange {
  name: string;
  chain: string;
  from: string;
  to: string;
}

export interface CoverageChange {
  layer: string;
  from: { testCount: number; framework: string };
  to: { testCount: number; framework: string };
}

export interface EvidenceComparison {
  networkMode: string;
  addressChanges: AddressChange[];
  addedContracts: ComparableContract[];
  removedContracts: ComparableContract[];
  coverageChanges: CoverageChange[];
  addedCoverage: ComparableCoverage[];
  removedCoverage: ComparableCoverage[];
  hasChanges: boolean;
}

/** Thrown for unreadable, oversized, malformed or incompatible exports. */
export class EvidenceCompareError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EvidenceCompareError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireText(value: unknown, where: string): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > MAX_FIELD_LENGTH) {
    throw new EvidenceCompareError(
      `${where} must be a non-empty string of at most ${MAX_FIELD_LENGTH} characters`,
    );
  }
  return value;
}

function contractKey(chain: string, name: string): string {
  return JSON.stringify([chain, name]);
}

function sameAddress(a: string, b: string): boolean {
  // EVM checksum casing is not a real change; other addresses compare exactly.
  const evm = /^0x[0-9a-fA-F]+$/;
  return evm.test(a) && evm.test(b) ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** Validate exported JSON text and keep only the fields the comparison uses. */
export function parseEvidenceExport(text: string, role: EvidenceRole): ComparableEvidence {
  const fail = (message: string): never => {
    throw new EvidenceCompareError(`${role}: ${message}`);
  };

  if (text.length > MAX_EVIDENCE_FILE_BYTES) {
    fail(`file is larger than ${MAX_EVIDENCE_FILE_BYTES / 1024} KiB`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return fail('file is not valid JSON');
  }
  if (!isRecord(raw)) return fail('export must be a JSON object');

  if (raw.networkMode !== 'testnet' && raw.networkMode !== 'mainnet') {
    fail('"networkMode" must be "testnet" or "mainnet"');
  }
  if (!Array.isArray(raw.contracts)) return fail('"contracts" must be an array');
  if (raw.contracts.length > MAX_CONTRACTS) fail(`too many contracts (max ${MAX_CONTRACTS})`);

  const seen = new Set<string>();
  const contracts: ComparableContract[] = raw.contracts.map((entry, index) => {
    if (!isRecord(entry)) return fail(`contracts[${index}] must be an object`);
    try {
      const name = requireText(entry.name, `contracts[${index}].name`);
      const chain = requireText(entry.chain, `contracts[${index}].chain`);
      const address = requireText(entry.address, `contracts[${index}].address`);
      const key = contractKey(chain, name);
      if (seen.has(key)) throw new EvidenceCompareError(`duplicate contract "${name}" on "${chain}"`);
      seen.add(key);
      return { name, chain, address };
    } catch (err) {
      if (err instanceof EvidenceCompareError) return fail(err.message);
      throw err;
    }
  });

  let testCoverage: ComparableCoverage[] | null = null;
  if (raw.testCoverage !== null && raw.testCoverage !== undefined) {
    if (!Array.isArray(raw.testCoverage)) return fail('"testCoverage" must be an array or null');
    if (raw.testCoverage.length > MAX_COVERAGE_ENTRIES) {
      fail(`too many coverage entries (max ${MAX_COVERAGE_ENTRIES})`);
    }
    const layers = new Set<string>();
    testCoverage = raw.testCoverage.map((entry, index) => {
      if (!isRecord(entry)) return fail(`testCoverage[${index}] must be an object`);
      try {
        const layer = requireText(entry.layer, `testCoverage[${index}].layer`);
        const framework = requireText(entry.framework, `testCoverage[${index}].framework`);
        const count = entry.testCount;
        if (typeof count !== 'number' || !Number.isInteger(count) || count < 0 || count > MAX_TEST_COUNT) {
          throw new EvidenceCompareError(`testCoverage[${index}].testCount must be a whole number`);
        }
        if (layers.has(layer)) throw new EvidenceCompareError(`duplicate coverage layer "${layer}"`);
        layers.add(layer);
        return { layer, testCount: count, framework };
      } catch (err) {
        if (err instanceof EvidenceCompareError) return fail(err.message);
        throw err;
      }
    });
  }

  return { networkMode: raw.networkMode as string, contracts, testCoverage };
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Compare two parsed exports of the same network. Order of entries is irrelevant. */
export function compareEvidence(
  first: ComparableEvidence,
  second: ComparableEvidence,
): EvidenceComparison {
  if (first.networkMode !== second.networkMode) {
    throw new EvidenceCompareError(
      `Network mismatch: the first export is ${first.networkMode}, the second is ${second.networkMode}. Compare exports from the same network.`,
    );
  }

  const before = new Map(first.contracts.map((c) => [contractKey(c.chain, c.name), c]));
  const after = new Map(second.contracts.map((c) => [contractKey(c.chain, c.name), c]));
  const addressChanges: AddressChange[] = [];
  const removedContracts: ComparableContract[] = [];
  const addedContracts: ComparableContract[] = [];
  for (const [key, c] of before) {
    const next = after.get(key);
    if (!next) removedContracts.push(c);
    else if (!sameAddress(c.address, next.address)) {
      addressChanges.push({ name: c.name, chain: c.chain, from: c.address, to: next.address });
    }
  }
  for (const [key, c] of after) if (!before.has(key)) addedContracts.push(c);

  const covBefore = new Map((first.testCoverage ?? []).map((c) => [c.layer, c]));
  const covAfter = new Map((second.testCoverage ?? []).map((c) => [c.layer, c]));
  const coverageChanges: CoverageChange[] = [];
  const removedCoverage: ComparableCoverage[] = [];
  const addedCoverage: ComparableCoverage[] = [];
  for (const [layer, c] of covBefore) {
    const next = covAfter.get(layer);
    if (!next) removedCoverage.push(c);
    else if (next.testCount !== c.testCount || next.framework !== c.framework) {
      coverageChanges.push({
        layer,
        from: { testCount: c.testCount, framework: c.framework },
        to: { testCount: next.testCount, framework: next.framework },
      });
    }
  }
  for (const [layer, c] of covAfter) if (!covBefore.has(layer)) addedCoverage.push(c);

  const byContract = (a: { name: string; chain: string }, b: { name: string; chain: string }) =>
    byText(a.chain, b.chain) || byText(a.name, b.name);
  addressChanges.sort(byContract);
  addedContracts.sort(byContract);
  removedContracts.sort(byContract);
  coverageChanges.sort((a, b) => byText(a.layer, b.layer));
  addedCoverage.sort((a, b) => byText(a.layer, b.layer));
  removedCoverage.sort((a, b) => byText(a.layer, b.layer));

  return {
    networkMode: first.networkMode,
    addressChanges,
    addedContracts,
    removedContracts,
    coverageChanges,
    addedCoverage,
    removedCoverage,
    hasChanges:
      addressChanges.length + addedContracts.length + removedContracts.length +
        coverageChanges.length + addedCoverage.length + removedCoverage.length > 0,
  };
}
