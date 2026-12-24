import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";

/**
 * Offline reconciliation between a saved order export and a listener
 * observation export (issue #575).
 *
 * This module is strictly read-only: it never imports the coordinator config,
 * never opens a database and never contacts an Ethereum or Soroban RPC.
 */

/** Hard limit for either local export file (bytes). */
export const MAX_EXPORT_BYTES = 1_048_576;
/** Hard limit for the number of orders / observations in one export. */
export const MAX_EXPORT_ENTRIES = 5_000;

const identifier = z.string().trim().min(1).max(256);
const optionalIdentifier = identifier
  .nullable()
  .optional()
  .transform((value) => value ?? null);
const optionalBlockNumber = z
  .number()
  .int()
  .nonnegative()
  .nullable()
  .optional()
  .transform((value) => value ?? null);

export const ExportChainSchema = z.enum(["ethereum", "stellar", "soroban"]);
export type ExportChain = z.infer<typeof ExportChainSchema>;
export type CanonicalChain = "ethereum" | "stellar";

function canonicalChain(chain: ExportChain): CanonicalChain {
  return chain === "ethereum" ? "ethereum" : "stellar";
}

const orderLegSchema = z.object({
  chain: ExportChainSchema,
  txHash: optionalIdentifier,
  orderId: optionalIdentifier
});

const orderEntrySchema = z.object({
  publicId: identifier,
  hashlock: identifier,
  src: orderLegSchema,
  dst: orderLegSchema
});

const ordersExportSchema = z.object({
  version: z.literal(1),
  network: identifier,
  orders: z.array(orderEntrySchema).max(MAX_EXPORT_ENTRIES)
});

const observationSchema = z.object({
  chain: ExportChainSchema,
  kind: z.enum(["lock", "claim", "refund"]),
  txHash: identifier,
  blockNumber: optionalBlockNumber,
  orderId: optionalIdentifier,
  hashlock: optionalIdentifier
});

const observationsExportSchema = z.object({
  version: z.literal(1),
  network: identifier,
  observations: z.array(observationSchema).max(MAX_EXPORT_ENTRIES)
});

export type OrdersExport = z.infer<typeof ordersExportSchema>;
export type ObservationsExport = z.infer<typeof observationsExportSchema>;
export type ExportObservation = z.infer<typeof observationSchema>;

export class ReconcileValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReconcileValidationError";
  }
}

function describeZodError(label: string, error: z.ZodError): string {
  const first = error.issues[0];
  if (!first) return `${label} is invalid`;
  const path = first.path.length > 0 ? `.${first.path.join(".")}` : "";
  return `${label}${path}: ${first.message}`;
}

function parseBoundedJson(text: string, label: string): unknown {
  if (Buffer.byteLength(text, "utf8") > MAX_EXPORT_BYTES) {
    throw new ReconcileValidationError(
      `${label} exceeds the ${MAX_EXPORT_BYTES}-byte limit`
    );
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ReconcileValidationError(`${label} is not valid JSON`);
  }
}

export function parseOrdersExport(text: string): OrdersExport {
  const parsed = ordersExportSchema.safeParse(parseBoundedJson(text, "orders export"));
  if (!parsed.success) {
    throw new ReconcileValidationError(describeZodError("orders export", parsed.error));
  }
  return parsed.data;
}

export function parseObservationsExport(text: string): ObservationsExport {
  const parsed = observationsExportSchema.safeParse(
    parseBoundedJson(text, "observations export")
  );
  if (!parsed.success) {
    throw new ReconcileValidationError(
      describeZodError("observations export", parsed.error)
    );
  }
  return parsed.data;
}

export interface OrderReference {
  publicId: string;
  network: string;
  chain: CanonicalChain;
  txHash: string | null;
  orderId: string | null;
  hashlock: string;
}

export interface NormalizedObservation {
  network: string;
  chain: CanonicalChain;
  kind: "lock" | "claim" | "refund";
  txHash: string;
  blockNumber: number | null;
  orderId: string | null;
  hashlock: string | null;
}

export interface UnmatchedObservation extends NormalizedObservation {
  reason: "network_mismatch" | "chain_mismatch" | "no_matching_reference";
}

export interface MissingReference extends OrderReference {
  reason: "network_mismatch" | "no_observation";
}

export type AmbiguousReason =
  | "duplicate_observations"
  | "ambiguous_match"
  | "duplicate_references";

export interface AmbiguousDuplicate {
  reason: AmbiguousReason;
  references: OrderReference[];
  observations: NormalizedObservation[];
}

export interface ReconcileCounts {
  orders: number;
  references: number;
  observations: number;
  matchedReferences: number;
  matchedObservations: number;
  unmatchedObservations: number;
  missingReferences: number;
  ambiguousDuplicates: number;
}

export interface ReconcileReport {
  network: {
    orders: string;
    observations: string;
  };
  counts: ReconcileCounts;
  status: "ok" | "differences";
  unmatchedObservations?: UnmatchedObservation[];
  missingReferences?: MissingReference[];
  ambiguousDuplicates?: AmbiguousDuplicate[];
}

function normalizeHash(value: string): string {
  return value.trim().toLowerCase();
}

function normalizeReference(
  order: OrdersExport["orders"][number],
  leg: OrdersExport["orders"][number]["src"],
  network: string
): OrderReference {
  return {
    publicId: order.publicId.trim(),
    network,
    chain: canonicalChain(leg.chain),
    txHash: leg.txHash ? normalizeHash(leg.txHash) : null,
    orderId: leg.orderId ? leg.orderId.trim() : null,
    hashlock: normalizeHash(order.hashlock)
  };
}

function normalizeObservation(
  observation: ExportObservation,
  network: string
): NormalizedObservation {
  return {
    network,
    chain: canonicalChain(observation.chain),
    kind: observation.kind,
    txHash: normalizeHash(observation.txHash),
    blockNumber: observation.blockNumber,
    orderId: observation.orderId ? observation.orderId.trim() : null,
    hashlock: observation.hashlock ? normalizeHash(observation.hashlock) : null
  };
}

function identifiersOverlap(
  reference: { txHash: string | null; orderId: string | null; hashlock: string | null },
  observation: { txHash: string | null; orderId: string | null; hashlock: string | null }
): boolean {
  if (reference.txHash && observation.txHash && reference.txHash === observation.txHash) {
    return true;
  }
  if (reference.orderId && observation.orderId && reference.orderId === observation.orderId) {
    return true;
  }
  if (reference.hashlock && observation.hashlock && reference.hashlock === observation.hashlock) {
    return true;
  }
  return false;
}

function referenceMatchesObservation(
  reference: OrderReference,
  observation: NormalizedObservation
): boolean {
  return (
    reference.network === observation.network &&
    reference.chain === observation.chain &&
    identifiersOverlap(reference, observation)
  );
}

function referenceKey(reference: OrderReference): string {
  return [
    reference.network,
    reference.chain,
    reference.publicId,
    reference.txHash ?? "",
    reference.orderId ?? "",
    reference.hashlock
  ].join("\u0000");
}

function observationKey(observation: NormalizedObservation): string {
  return [
    observation.network,
    observation.chain,
    observation.blockNumber === null
      ? ""
      : String(observation.blockNumber).padStart(20, "0"),
    observation.txHash,
    observation.kind,
    observation.orderId ?? "",
    observation.hashlock ?? ""
  ].join("\u0000");
}

function observationIdentityKey(observation: NormalizedObservation): string {
  return [
    observation.network,
    observation.chain,
    observation.kind,
    observation.txHash,
    observation.orderId ?? "",
    observation.hashlock ?? ""
  ].join("\u0000");
}

function compareKeys(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function sortReferences(references: OrderReference[]): OrderReference[] {
  return [...references].sort((a, b) => compareKeys(referenceKey(a), referenceKey(b)));
}

function sortObservations(observations: NormalizedObservation[]): NormalizedObservation[] {
  return [...observations].sort((a, b) =>
    compareKeys(observationKey(a), observationKey(b))
  );
}

function ambiguousGroupKey(group: AmbiguousDuplicate): string {
  const firstRef = group.references[0] ? referenceKey(group.references[0]) : "";
  const firstObs = group.observations[0] ? observationKey(group.observations[0]) : "";
  return [group.reason, firstRef, firstObs].join("\u0000");
}

/**
 * Offline reconciliation core. Exports are validated by `parseOrdersExport`
 * and `parseObservationsExport` before this function sees them.
 */
export function reconcileExports(
  ordersExport: OrdersExport,
  observationsExport: ObservationsExport,
  options: { detail?: boolean } = {}
): ReconcileReport {
  const ordersNetwork = ordersExport.network.trim();
  const observationsNetwork = observationsExport.network.trim();

  const references: OrderReference[] = [];
  for (const order of ordersExport.orders) {
    references.push(normalizeReference(order, order.src, ordersNetwork));
    references.push(normalizeReference(order, order.dst, ordersNetwork));
  }
  const observations = observationsExport.observations.map((observation) =>
    normalizeObservation(observation, observationsNetwork)
  );

  const ambiguousGroups: AmbiguousDuplicate[] = [];
  const ambiguousReferenceIndexes = new Set<number>();
  const ambiguousObservationIndexes = new Set<number>();

  // 1. Exact duplicate references are ambiguous on their own.
  const referencesByKey = new Map<string, number[]>();
  references.forEach((reference, index) => {
    const key = referenceKey(reference);
    const list = referencesByKey.get(key);
    if (list) list.push(index);
    else referencesByKey.set(key, [index]);
  });
  for (const indexes of referencesByKey.values()) {
    if (indexes.length < 2) continue;
    indexes.forEach((index) => ambiguousReferenceIndexes.add(index));
    ambiguousGroups.push({
      reason: "duplicate_references",
      references: sortReferences(indexes.map((index) => references[index]!)),
      observations: []
    });
  }

  // 2. Exact duplicate observations (same network, chain, kind and txHash).
  const observationsByIdentity = new Map<string, number[]>();
  observations.forEach((observation, index) => {
    const key = observationIdentityKey(observation);
    const list = observationsByIdentity.get(key);
    if (list) list.push(index);
    else observationsByIdentity.set(key, [index]);
  });
  const duplicateObservationIndexes = new Set<number>();
  for (const indexes of observationsByIdentity.values()) {
    if (indexes.length < 2) continue;
    indexes.forEach((index) => duplicateObservationIndexes.add(index));
  }

  // 3. Match each observation to references on the same network and chain.
  const matchesByObservation: number[][] = observations.map((observation) =>
    references
      .map((reference, index) =>
        referenceMatchesObservation(reference, observation) ? index : -1
      )
      .filter((index) => index >= 0)
  );

  const unmatchedIndexes: number[] = [];
  const activePairs: Array<{ observationIndex: number; referenceIndex: number }> = [];
  const coveredReferenceIndexes = new Set<number>();

  observations.forEach((observation, observationIndex) => {
    const matches = matchesByObservation[observationIndex]!;
    const isDuplicateObservation = duplicateObservationIndexes.has(observationIndex);

    if (matches.length === 0) {
      if (!isDuplicateObservation) unmatchedIndexes.push(observationIndex);
      return;
    }

    const activeMatches = matches.filter(
      (index) => !ambiguousReferenceIndexes.has(index)
    );
    const matchedAmbiguousReference = matches.some((index) =>
      ambiguousReferenceIndexes.has(index)
    );

    if (activeMatches.length > 1) {
      ambiguousObservationIndexes.add(observationIndex);
      activeMatches.forEach((index) => coveredReferenceIndexes.add(index));
      ambiguousGroups.push({
        reason: "ambiguous_match",
        references: sortReferences(
          activeMatches.map((index) => references[index]!)
        ),
        observations: [observation]
      });
      return;
    }

    if (matchedAmbiguousReference) {
      ambiguousObservationIndexes.add(observationIndex);
      // Attach the observation to the duplicate-reference group it touches.
      const group = ambiguousGroups.find(
        (candidate) =>
          candidate.reason === "duplicate_references" &&
          candidate.references.some((reference) =>
            identifiersOverlap(reference, observation)
          ) &&
          matches.some((index) =>
            candidate.references.some(
              (reference) => referenceKey(reference) === referenceKey(references[index]!)
            )
          )
      );
      if (group) group.observations.push(observation);
      else {
        ambiguousGroups.push({
          reason: "ambiguous_match",
          references: sortReferences(
            matches
              .filter((index) => ambiguousReferenceIndexes.has(index))
              .map((index) => references[index]!)
          ),
          observations: [observation]
        });
      }
      return;
    }

    if (activeMatches.length === 1) {
      const referenceIndex = activeMatches[0]!;
      coveredReferenceIndexes.add(referenceIndex);
      if (isDuplicateObservation) {
        ambiguousObservationIndexes.add(observationIndex);
        activePairs.push({ observationIndex, referenceIndex });
      } else {
        activePairs.push({ observationIndex, referenceIndex });
      }
    }
  });

  // Collapse duplicate observation groups and attach any reference they hit.
  for (const indexes of observationsByIdentity.values()) {
    if (indexes.length < 2) continue;
    const matchedReferences = new Set<number>();
    for (const index of indexes) {
      for (const referenceIndex of matchesByObservation[index]!) {
        matchedReferences.add(referenceIndex);
      }
    }
    ambiguousGroups.push({
      reason: "duplicate_observations",
      references: sortReferences(
        [...matchedReferences].map((index) => references[index]!)
      ),
      observations: sortObservations(indexes.map((index) => observations[index]!))
    });
  }

  // Remove duplicate observations from active pairs: they are reported above.
  const remainingPairs = activePairs.filter(
    (pair) => !duplicateObservationIndexes.has(pair.observationIndex)
  );

  // 4. A reference may legitimately be referenced by observations of different
  //    kinds (for example a lock and a claim). Two observations of the same
  //    kind for one reference are ambiguous.
  const pairsByReference = new Map<number, number[]>();
  for (const pair of remainingPairs) {
    const list = pairsByReference.get(pair.referenceIndex);
    if (list) list.push(pair.observationIndex);
    else pairsByReference.set(pair.referenceIndex, [pair.observationIndex]);
  }

  const matchedObservationIndexes = new Set<number>();
  const matchedReferenceIndexes = new Set<number>();
  for (const [referenceIndex, observationIndexes] of pairsByReference.entries()) {
    const byKind = new Map<string, number[]>();
    for (const observationIndex of observationIndexes) {
      const kind = observations[observationIndex]!.kind;
      const list = byKind.get(kind);
      if (list) list.push(observationIndex);
      else byKind.set(kind, [observationIndex]);
    }
    const ambiguousIndexes: number[] = [];
    for (const list of byKind.values()) {
      if (list.length > 1) ambiguousIndexes.push(...list);
    }
    if (ambiguousIndexes.length > 0) {
      ambiguousIndexes.forEach((index) => ambiguousObservationIndexes.add(index));
      ambiguousReferenceIndexes.add(referenceIndex);
      ambiguousGroups.push({
        reason: "duplicate_observations",
        references: [references[referenceIndex]!],
        observations: sortObservations(
          ambiguousIndexes.map((index) => observations[index]!)
        )
      });
      // Other kinds for this reference are still matched.
      for (const observationIndex of observationIndexes) {
        if (ambiguousIndexes.includes(observationIndex)) continue;
        matchedObservationIndexes.add(observationIndex);
        matchedReferenceIndexes.add(referenceIndex);
      }
    } else {
      for (const observationIndex of observationIndexes) {
        matchedObservationIndexes.add(observationIndex);
      }
      matchedReferenceIndexes.add(referenceIndex);
    }
  }

  // 5. Build deterministic detail lists.
  const unmatchedObservations: UnmatchedObservation[] = unmatchedIndexes.map(
    (index) => {
      const observation = observations[index]!;
      let reason: UnmatchedObservation["reason"] = "no_matching_reference";
      if (ordersNetwork !== observation.network) {
        reason = "network_mismatch";
      } else if (
        references.some(
          (reference) =>
            reference.chain !== observation.chain &&
            reference.network === observation.network &&
            identifiersOverlap(reference, observation)
        )
      ) {
        reason = "chain_mismatch";
      }
      return { ...observation, reason };
    }
  );
  unmatchedObservations.sort((a, b) =>
    compareKeys(observationKey(a), observationKey(b))
  );

  const missingReferences: MissingReference[] = references
    .filter(
      (_reference, index) =>
        !matchedReferenceIndexes.has(index) &&
        !ambiguousReferenceIndexes.has(index) &&
        !coveredReferenceIndexes.has(index)
    )
    .map((reference) => ({
      ...reference,
      reason:
        ordersNetwork !== observationsNetwork
          ? ("network_mismatch" as const)
          : ("no_observation" as const)
    }));
  missingReferences.sort((a, b) =>
    compareKeys(referenceKey(a), referenceKey(b))
  );

  const sortedAmbiguousGroups = ambiguousGroups
    .map((group) => ({
      reason: group.reason,
      references: sortReferences(group.references),
      observations: sortObservations(group.observations)
    }))
    .sort((a, b) => compareKeys(ambiguousGroupKey(a), ambiguousGroupKey(b)));

  const counts: ReconcileCounts = {
    orders: ordersExport.orders.length,
    references: references.length,
    observations: observations.length,
    matchedReferences: matchedReferenceIndexes.size,
    matchedObservations: matchedObservationIndexes.size,
    unmatchedObservations: unmatchedObservations.length,
    missingReferences: missingReferences.length,
    ambiguousDuplicates: sortedAmbiguousGroups.length
  };

  const hasDifferences =
    counts.unmatchedObservations > 0 ||
    counts.missingReferences > 0 ||
    counts.ambiguousDuplicates > 0;

  const report: ReconcileReport = {
    network: { orders: ordersNetwork, observations: observationsNetwork },
    counts,
    status: hasDifferences ? "differences" : "ok"
  };
  if (options.detail) {
    report.unmatchedObservations = unmatchedObservations;
    report.missingReferences = missingReferences;
    report.ambiguousDuplicates = sortedAmbiguousGroups;
  }
  return report;
}

export interface ReconcileCliArgs {
  ordersPath: string;
  observationsPath: string;
  mode: "summary" | "detail";
}

export function parseReconcileArgs(argv: string[]): ReconcileCliArgs {
  const values: Record<string, string> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (!arg.startsWith("--")) {
      throw new ReconcileValidationError(`Unexpected argument: ${arg}`);
    }
    const withoutPrefix = arg.slice(2);
    const equalsIndex = withoutPrefix.indexOf("=");
    if (equalsIndex >= 0) {
      values[withoutPrefix.slice(0, equalsIndex)] = withoutPrefix.slice(equalsIndex + 1);
      continue;
    }
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("--")) {
      throw new ReconcileValidationError(`Missing value for --${withoutPrefix}`);
    }
    values[withoutPrefix] = next;
    index += 1;
  }

  const allowed = new Set(["orders", "observations", "mode"]);
  for (const key of Object.keys(values)) {
    if (!allowed.has(key)) {
      throw new ReconcileValidationError(`Unknown option: --${key}`);
    }
  }

  const ordersPath = values.orders;
  const observationsPath = values.observations;
  if (!ordersPath) {
    throw new ReconcileValidationError("Missing required option: --orders <path>");
  }
  if (!observationsPath) {
    throw new ReconcileValidationError(
      "Missing required option: --observations <path>"
    );
  }
  const rawMode = values.mode ?? "summary";
  if (rawMode !== "summary" && rawMode !== "detail") {
    throw new ReconcileValidationError(
      `Invalid --mode: ${rawMode} (expected "summary" or "detail")`
    );
  }
  return { ordersPath, observationsPath, mode: rawMode };
}

function readBoundedFile(path: string, label: string): string {
  let size: number;
  try {
    size = statSync(path).size;
  } catch {
    throw new ReconcileValidationError(`${label} could not be read: ${path}`);
  }
  if (size > MAX_EXPORT_BYTES) {
    throw new ReconcileValidationError(
      `${label} exceeds the ${MAX_EXPORT_BYTES}-byte limit`
    );
  }
  try {
    return readFileSync(path, "utf8");
  } catch {
    throw new ReconcileValidationError(`${label} could not be read: ${path}`);
  }
}

export function runReconcileFiles(args: ReconcileCliArgs): ReconcileReport {
  const ordersExport = parseOrdersExport(
    readBoundedFile(args.ordersPath, "orders export")
  );
  const observationsExport = parseObservationsExport(
    readBoundedFile(args.observationsPath, "observations export")
  );
  return reconcileExports(ordersExport, observationsExport, {
    detail: args.mode === "detail"
  });
}

export async function main(argv: string[]): Promise<void> {
  try {
    const args = parseReconcileArgs(argv);
    const report = runReconcileFiles(args);
    console.log(JSON.stringify(report, null, 2));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(JSON.stringify({ error: message }, null, 2));
    process.exitCode = 1;
  }
}

// ESM entry point check
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  void main(process.argv.slice(2));
}
