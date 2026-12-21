/**
 * Canonical testnet deployment evidence for the OverSync cross-chain bridge.
 *
 * The data lives in `deployments.testnet.json` (loaded below via
 * `resolveJsonModule`) and is exposed through frozen, read-only records so
 * that downstream consumers (frontend, SCF evidence docs, investor data
 * room) cannot accidentally mutate the canonical metadata.
 *
 * The shape intentionally contains no secrets, no private RPC URLs, and no
 * signing material — only public chain + contract metadata suitable for
 * public reporting.
 */

import raw from "./deployments.testnet.json";

export type DeploymentStatus =
  | "testnet-live"
  | "mainnet-gated"
  | "mainnet-live"
  | "deprecated";

export type DeploymentChain = "Ethereum" | "Stellar";

/**
 * Frozen, immutable deployment evidence row. The helper functions below
 * always return deeply frozen instances — callers must not mutate them.
 */
export interface DeploymentEvidence {
  readonly chain: DeploymentChain;
  readonly network: string;
  readonly contractName: string;
  readonly address: string;
  readonly explorerUrl: string;
  readonly sourcePath: string;
  readonly status: DeploymentStatus;
  readonly deployedAt: string;
  readonly notes?: string;
}

interface RawEvidenceRow {
  chain: string;
  network: string;
  contractName: string;
  address: string;
  explorerUrl: string;
  sourcePath: string;
  status: string;
  deployedAt: string;
  notes?: string;
}

interface RawEvidenceFile {
  generatedAt: string;
  deployments: RawEvidenceRow[];
}

const KNOWN_CHAINS = new Set<DeploymentChain>(["Ethereum", "Stellar"]);
const KNOWN_STATUSES = new Set<DeploymentStatus>([
  "testnet-live",
  "mainnet-gated",
  "mainnet-live",
  "deprecated",
]);

const data: RawEvidenceFile = raw as RawEvidenceFile;

let cachedEvidence: ReadonlyArray<DeploymentEvidence> | null = null;

function assertValidRow(row: RawEvidenceRow, idx: number): void {
  if (!KNOWN_CHAINS.has(row.chain as DeploymentChain)) {
    throw new Error(
      `deployment-evidence: row #${idx} has unknown chain "${row.chain}"`
    );
  }
  if (!KNOWN_STATUSES.has(row.status as DeploymentStatus)) {
    throw new Error(
      `deployment-evidence: row #${idx} has unknown status "${row.status}"`
    );
  }
  if (row.chain === "Ethereum" && !/^0x[0-9a-fA-F]{40}$/.test(row.address)) {
    throw new Error(
      `deployment-evidence: row #${idx} (Ethereum) has malformed address "${row.address}"`
    );
  }
  if (row.chain === "Stellar" && !/^C[A-Z2-7]{55}$/.test(row.address)) {
    throw new Error(
      `deployment-evidence: row #${idx} (Stellar) has malformed address "${row.address}"`
    );
  }
  if (!row.explorerUrl.startsWith("https://")) {
    throw new Error(
      `deployment-evidence: row #${idx} explorerUrl must use https://`
    );
  }
  if (row.chain === "Ethereum" && !row.sourcePath.endsWith(".sol")) {
    throw new Error(
      `deployment-evidence: row #${idx} (Ethereum) sourcePath must end in .sol`
    );
  }
  if (row.chain === "Stellar" && !row.sourcePath.endsWith(".rs")) {
    throw new Error(
      `deployment-evidence: row #${idx} (Stellar) sourcePath must end in .rs`
    );
  }
  if (Number.isNaN(Date.parse(row.deployedAt))) {
    throw new Error(
      `deployment-evidence: row #${idx} deployedAt is not a valid ISO-8601 timestamp`
    );
  }
}

function buildEvidence(): ReadonlyArray<DeploymentEvidence> {
  data.deployments.forEach(assertValidRow);
  const rows = data.deployments.map((row) => Object.freeze({
    chain: row.chain as DeploymentChain,
    network: row.network,
    contractName: row.contractName,
    address: row.address,
    explorerUrl: row.explorerUrl,
    sourcePath: row.sourcePath,
    status: row.status as DeploymentStatus,
    deployedAt: row.deployedAt,
    ...(row.notes !== undefined ? { notes: row.notes } : {}),
  }) as DeploymentEvidence);
  return Object.freeze(rows);
}

/**
 * Return every canonical testnet deployment evidence record. The result is
 * memoized: subsequent calls return the same frozen reference.
 */
export function getDeploymentEvidence(): ReadonlyArray<DeploymentEvidence> {
  if (cachedEvidence === null) {
    cachedEvidence = buildEvidence();
  }
  return cachedEvidence;
}

/**
 * Find a single evidence record by chain + contract name. Both arguments
 * are matched case-insensitively. Returns `undefined` when no match exists.
 */
export function getEvidenceByContract(
  chain: string,
  contractName: string
): DeploymentEvidence | undefined {
  const wantedChain = chain.trim().toLowerCase();
  const wantedContract = contractName.trim().toLowerCase();
  return getDeploymentEvidence().find(
    (row) =>
      row.chain.toLowerCase() === wantedChain &&
      row.contractName.toLowerCase() === wantedContract
  );
}

/**
 * Return all deployment evidence records for a single chain. Chain name
 * is matched case-insensitively. The returned array is frozen.
 */
export function getEvidenceByChain(
  chain: string
): ReadonlyArray<DeploymentEvidence> {
  const wanted = chain.trim().toLowerCase();
  return Object.freeze(
    getDeploymentEvidence().filter(
      (row) => row.chain.toLowerCase() === wanted
    )
  );
}

/**
 * Return the ISO-8601 timestamp at which the included evidence bundle was
 * generated.
 */
export function getEvidenceGeneratedAt(): string {
  return data.generatedAt;
}

export type DeploymentChainFamily = "evm" | "soroban";
export type DeploymentLogicalRole = "htlc" | "resolver-registry";

export interface PublicDeploymentComponent {
  readonly networkId: string;
  readonly address: string;
}

export type DeploymentReconciliationStatus =
  | "match"
  | "address-change"
  | "address-conflict"
  | "missing"
  | "ambiguous";

export interface DeploymentComponentReconciliation {
  readonly chainFamily: DeploymentChainFamily;
  readonly role: DeploymentLogicalRole;
  readonly status: DeploymentReconciliationStatus;
  readonly left?: PublicDeploymentComponent;
  readonly right?: PublicDeploymentComponent;
  readonly missingFrom?: "left" | "right" | "both";
  readonly ambiguousIn?: "left" | "right" | "both";
}

export interface DeploymentEvidenceReconciliationReport {
  readonly environments: {
    readonly left: string;
    readonly right: string;
  };
  readonly components: ReadonlyArray<DeploymentComponentReconciliation>;
}

interface NormalizedComponent {
  networkId: string;
  address: string;
  chainFamily: DeploymentChainFamily;
  role: DeploymentLogicalRole;
}

export interface DeploymentEvidenceReconciliationOptions {
  readonly leftNetworkId?: string;
  readonly rightNetworkId?: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function chainFamily(chain: unknown): DeploymentChainFamily | undefined {
  if (!nonEmptyString(chain)) return undefined;
  const normalized = chain.trim().toLowerCase();
  if (["ethereum", "evm"].includes(normalized)) return "evm";
  if (["stellar", "soroban"].includes(normalized)) return "soroban";
  return undefined;
}

function logicalRole(contractName: unknown): DeploymentLogicalRole | undefined {
  if (!nonEmptyString(contractName)) return undefined;
  const normalized = contractName.toLowerCase().replace(/[^a-z]/g, "");
  if (normalized === "htlc" || normalized === "htlcescrow") return "htlc";
  if (normalized === "resolverregistry") return "resolver-registry";
  return undefined;
}

function validateFlatEvidenceRow(row: unknown, index: number): RawEvidenceRow {
  if (!isObject(row)) {
    throw new Error(`deployment-evidence: row #${index} must be an object`);
  }
  const candidate = row as unknown as RawEvidenceRow;
  for (const field of [
    "chain",
    "network",
    "contractName",
    "address",
    "explorerUrl",
    "sourcePath",
    "status",
    "deployedAt",
  ] as const) {
    if (!nonEmptyString(candidate[field])) {
      throw new Error(`deployment-evidence: row #${index} is missing ${field}`);
    }
  }
  assertValidRow(candidate, index);
  return candidate;
}

function networkIdFromInput(input: unknown, fallback: string | undefined): string {
  if (isObject(input) && nonEmptyString(input.networkId)) return input.networkId;
  if (isObject(input) && nonEmptyString(input.network)) return input.network;
  if (fallback) return fallback;
  return "unknown";
}

function normalizeFlatInput(input: unknown): NormalizedComponent[] {
  let bundle: unknown = input;
  if (isObject(input) && Array.isArray(input.deployments)) {
    bundle = input.deployments;
  }
  if (!Array.isArray(bundle)) {
    throw new Error("deployment-evidence: evidence input must be an array or evidence bundle");
  }

  const defaultNetworkId = isObject(input)
    ? (nonEmptyString(input.networkId)
      ? input.networkId
      : nonEmptyString(input.network)
        ? input.network
        : undefined)
    : undefined;
  return bundle.map((raw, index) => {
    const row = validateFlatEvidenceRow(raw, index);
    const family = chainFamily(row.chain);
    const role = logicalRole(row.contractName);
    if (family === undefined || role === undefined) {
      throw new Error(
        `deployment-evidence: row #${index} has unsupported chain or contract role`
      );
    }
    return {
      networkId: nonEmptyString(row.network) ? row.network : defaultNetworkId ?? "unknown",
      address: row.address,
      chainFamily: family,
      role,
    };
  });
}

function normalizeManifest(input: unknown): NormalizedComponent[] {
  if (!isObject(input) || !nonEmptyString(input.network)) {
    throw new Error("deployment-evidence: deployment manifest requires network");
  }
  const networkId = input.network;
  const components: NormalizedComponent[] = [];
  const chains: Array<[string, DeploymentChainFamily]> = [
    ["ethereum", "evm"],
    ["stellar", "soroban"],
  ];
  for (const [chainName, family] of chains) {
    const chain = input[chainName];
    if (!isObject(chain) || !isObject(chain.contracts)) {
      throw new Error(`deployment-evidence: manifest requires ${chainName}.contracts`);
    }
    for (const [contractName, address] of Object.entries(chain.contracts)) {
      const role = logicalRole(contractName);
      if (role === undefined) continue;
      if (!nonEmptyString(address)) {
        throw new Error(
          `deployment-evidence: ${chainName}.contracts.${contractName} must be an address`
        );
      }
      if (
        (family === "evm" && !/^0x[0-9a-fA-F]{40}$/.test(address)) ||
        (family === "soroban" && !/^C[A-Z2-7]{55}$/.test(address))
      ) {
        throw new Error(
          `deployment-evidence: ${chainName}.contracts.${contractName} has an invalid address`
        );
      }
      components.push({ networkId, address, chainFamily: family, role });
    }
  }
  return components;
}

function normalizeInput(input: unknown): NormalizedComponent[] {
  if (isObject(input) && isObject(input.ethereum) && isObject(input.stellar)) {
    return normalizeManifest(input);
  }
  return normalizeFlatInput(input);
}

function componentKey(family: DeploymentChainFamily, role: DeploymentLogicalRole): string {
  return `${family}:${role}`;
}

/**
 * Reconcile two public, local deployment evidence inputs without RPC or
 * private configuration access. Evidence bundles and canonical local
 * deployment manifests are accepted.
 */
export function reconcileDeploymentEvidence(
  leftInput: unknown,
  rightInput: unknown,
  options: DeploymentEvidenceReconciliationOptions = {}
): DeploymentEvidenceReconciliationReport {
  const left = normalizeInput(leftInput);
  const right = normalizeInput(rightInput);
  const leftNetworkId =
    options.leftNetworkId ?? networkIdFromInput(leftInput, left[0]?.networkId);
  const rightNetworkId =
    options.rightNetworkId ?? networkIdFromInput(rightInput, right[0]?.networkId);

  const roles: ReadonlyArray<DeploymentLogicalRole> = ["htlc", "resolver-registry"];
  const families: ReadonlyArray<DeploymentChainFamily> = ["evm", "soroban"];
  const components: DeploymentComponentReconciliation[] = [];

  for (const family of families) {
    for (const role of roles) {
      const leftMatches = left.filter(
        (component) => component.chainFamily === family && component.role === role
      );
      const rightMatches = right.filter(
        (component) => component.chainFamily === family && component.role === role
      );

      if (leftMatches.length > 1 || rightMatches.length > 1) {
        const ambiguousIn =
          leftMatches.length > 1 && rightMatches.length > 1
            ? "both"
            : leftMatches.length > 1
              ? "left"
              : "right";
        components.push({
          chainFamily: family,
          role,
          status: "ambiguous",
          ...(leftMatches.length === 1
            ? { left: { networkId: leftNetworkId, address: leftMatches[0].address } }
            : {}),
          ...(rightMatches.length === 1
            ? { right: { networkId: rightNetworkId, address: rightMatches[0].address } }
            : {}),
          ambiguousIn,
        } as DeploymentComponentReconciliation);
        continue;
      }

      if (leftMatches.length === 0 || rightMatches.length === 0) {
        const missingFrom =
          leftMatches.length === 0 && rightMatches.length === 0
            ? "both"
            : leftMatches.length === 0
              ? "left"
              : "right";
        components.push({
          chainFamily: family,
          role,
          status: "missing",
          ...(leftMatches.length === 1
            ? { left: { networkId: leftNetworkId, address: leftMatches[0].address } }
            : {}),
          ...(rightMatches.length === 1
            ? { right: { networkId: rightNetworkId, address: rightMatches[0].address } }
            : {}),
          missingFrom,
        } as DeploymentComponentReconciliation);
        continue;
      }

      const leftComponent = leftMatches[0];
      const rightComponent = rightMatches[0];
      const addressesMatch =
        leftComponent.address.toLowerCase() === rightComponent.address.toLowerCase();
      components.push({
        chainFamily: family,
        role,
        status: addressesMatch
          ? "match"
          : leftNetworkId !== rightNetworkId
            ? "address-change"
            : "address-conflict",
        left: { networkId: leftNetworkId, address: leftComponent.address },
        right: { networkId: rightNetworkId, address: rightComponent.address },
      });
    }
  }

  return Object.freeze({
    environments: Object.freeze({ left: leftNetworkId, right: rightNetworkId }),
    components: Object.freeze(components),
  });
}

/** Alias for integrators that use "compare" terminology. */
export const compareDeploymentEvidence = reconcileDeploymentEvidence;

/**
 * Serialize only the public reconciliation fields. This intentionally does
 * not accept or emit RPC URLs, private configuration, or source evidence.
 */
export function deploymentEvidenceReportToJson(
  report: DeploymentEvidenceReconciliationReport
): string {
  return JSON.stringify(report, null, 2);
}

export const sanitizeDeploymentEvidenceReport = deploymentEvidenceReportToJson;
