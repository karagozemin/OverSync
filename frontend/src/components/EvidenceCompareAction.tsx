import { useMemo, useRef, useState } from 'react';
import { GitCompare } from 'lucide-react';
import {
  compareEvidence,
  EvidenceCompareError,
  MAX_EVIDENCE_FILE_BYTES,
  parseEvidenceExport,
  type ComparableEvidence,
  type EvidenceComparison,
  type EvidenceRole,
} from '../lib/evidence-compare';

type Slot = { evidence: ComparableEvidence | null; error: string | null };
const EMPTY: Slot = { evidence: null, error: null };

/**
 * Compare two evidence exports entirely in the browser. Files are read with
 * `File.text()` and never uploaded. Replacing or clearing either file drops
 * the previous result immediately.
 */
export default function EvidenceCompareAction() {
  const [first, setFirst] = useState<Slot>(EMPTY);
  const [second, setSecond] = useState<Slot>(EMPTY);
  const readToken = useRef({ first: 0, second: 0 });

  const load = async (which: 'first' | 'second', file: File | undefined) => {
    const set = which === 'first' ? setFirst : setSecond;
    const role: EvidenceRole = which === 'first' ? 'First export' : 'Second export';
    const token = ++readToken.current[which];
    // Reset first so a stale result is never shown against a new file.
    set(EMPTY);
    if (!file) return;
    if (file.size > MAX_EVIDENCE_FILE_BYTES) {
      set({ evidence: null, error: `${role}: file is larger than ${MAX_EVIDENCE_FILE_BYTES / 1024} KiB` });
      return;
    }
    try {
      const evidence = parseEvidenceExport(await file.text(), role);
      if (token === readToken.current[which]) set({ evidence, error: null });
    } catch (err) {
      if (token !== readToken.current[which]) return;
      set({
        evidence: null,
        error: err instanceof EvidenceCompareError ? err.message : `${role}: could not read the file`,
      });
    }
  };

  const outcome = useMemo<{ result: EvidenceComparison | null; error: string | null }>(() => {
    if (!first.evidence || !second.evidence) return { result: null, error: null };
    try {
      return { result: compareEvidence(first.evidence, second.evidence), error: null };
    } catch (err) {
      return { result: null, error: err instanceof Error ? err.message : 'Comparison failed' };
    }
  }, [first.evidence, second.evidence]);

  const error = first.error ?? second.error ?? outcome.error;
  const { result } = outcome;

  return (
    <div className="max-w-2xl" data-testid="evidence-compare">
      <p className="inline-flex items-center gap-2 text-sm font-semibold text-slate-200">
        <GitCompare className="h-4 w-4" />
        Compare two evidence exports
      </p>
      <div className="mt-2 grid gap-2 sm:grid-cols-2">
        <label className="text-xs text-slate-400">
          First export
          <input
            type="file"
            accept="application/json,.json"
            aria-label="First evidence export"
            className="mt-1 block w-full text-xs text-slate-300"
            onChange={(e) => void load('first', e.target.files?.[0])}
          />
        </label>
        <label className="text-xs text-slate-400">
          Second export
          <input
            type="file"
            accept="application/json,.json"
            aria-label="Second evidence export"
            className="mt-1 block w-full text-xs text-slate-300"
            onChange={(e) => void load('second', e.target.files?.[0])}
          />
        </label>
      </div>
      <p className="mt-1.5 text-xs leading-relaxed text-slate-400">
        Files stay in your browser. Generation timestamps and unrecognised fields are ignored.
      </p>
      {error && (
        <p role="alert" className="mt-1.5 text-xs leading-relaxed text-rose-400">
          {error}
        </p>
      )}
      {result && (
        <div role="region" aria-label="Evidence comparison" className="mt-2 space-y-2 text-xs text-slate-300">
          <p>
            Network: {result.networkMode}.{' '}
            {result.hasChanges ? 'Differences found.' : 'No differences in contracts or test coverage.'}
          </p>
          <Section title="Address changes" rows={result.addressChanges.map((c) => `${c.name} (${c.chain}): ${c.from} → ${c.to}`)} />
          <Section title="Added contracts" rows={result.addedContracts.map((c) => `${c.name} (${c.chain}): ${c.address}`)} />
          <Section title="Removed contracts" rows={result.removedContracts.map((c) => `${c.name} (${c.chain}): ${c.address}`)} />
          <Section
            title="Test coverage changes"
            rows={result.coverageChanges.map(
              (c) => `${c.layer}: ${c.from.testCount} (${c.from.framework}) → ${c.to.testCount} (${c.to.framework})`,
            )}
          />
          <Section title="Added coverage" rows={result.addedCoverage.map((c) => `${c.layer}: ${c.testCount} (${c.framework})`)} />
          <Section title="Removed coverage" rows={result.removedCoverage.map((c) => `${c.layer}: ${c.testCount} (${c.framework})`)} />
        </div>
      )}
    </div>
  );
}

function Section({ title, rows }: { title: string; rows: string[] }) {
  if (rows.length === 0) return null;
  return (
    <div>
      <h4 className="font-semibold text-slate-200">{title}</h4>
      <ul className="mt-0.5 list-disc pl-5 break-all">
        {rows.map((row) => (
          <li key={row}>{row}</li>
        ))}
      </ul>
    </div>
  );
}
