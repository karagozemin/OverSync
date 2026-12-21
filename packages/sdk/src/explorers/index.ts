// ---------------------------------------------------------------------------
// OverSync SDK — Explorer URL helpers
//
// Build public block-explorer links for Ethereum and Stellar transactions,
// addresses, Stellar accounts, and Soroban contracts. Future mainnet/public
// network variants are gated by the `network` argument; invalid network or
// missing/empty inputs return `null`.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------
// Types
// ---------------------------------------------------------------

/** Supported Ethereum network identifiers. */
export type EthereumNetwork = "sepolia" | "mainnet";

/** Supported Stellar network identifiers. */
export type StellarNetwork = "testnet" | "public";

/** Supported public transfer receipt networks. */
export type ExplorerNetwork = "testnet" | "mainnet";

export type ExplorerChain = "ethereum" | "stellar";
export type ExplorerLeg = "source" | "destination";
export type ExplorerLinkStatus = "available" | "missing" | "invalid";

export interface ExplorerReferences {
  ethereum?: Partial<Record<ExplorerLeg, string>>;
  stellar?: Partial<Record<ExplorerLeg, string>>;
}

export interface ExplorerLink {
  chain: ExplorerChain;
  leg: ExplorerLeg;
  status: ExplorerLinkStatus;
  reference: string | null;
  url: string | null;
}

export interface ExplorerLinkBundle {
  network: ExplorerNetwork;
  supported: boolean;
  links: ExplorerLink[];
}

// ---------------------------------------------------------------
// Base URLs
// ---------------------------------------------------------------

const ETHEREUM_BASE_URLS: Record<EthereumNetwork, string> = {
  sepolia: "https://sepolia.etherscan.io",
  mainnet: "https://etherscan.io",
};

const STELLAR_BASE_URLS: Record<StellarNetwork, string> = {
  testnet: "https://stellar.expert/explorer/testnet",
  public: "https://stellar.expert/explorer/public",
};

const ETHEREUM_TX_RE = /^0x[0-9a-fA-F]{64}$/;
const STELLAR_TX_RE = /^[0-9a-fA-F]{64}$/;

function buildLink(
  chain: ExplorerChain,
  leg: ExplorerLeg,
  reference: string | undefined,
  network: ExplorerNetwork,
): ExplorerLink {
  if (reference === undefined || reference.trim().length === 0) {
    return { chain, leg, status: "missing", reference: null, url: null };
  }

  const trimmed = reference.trim();
  const valid = chain === "ethereum"
    ? ETHEREUM_TX_RE.test(trimmed)
    : STELLAR_TX_RE.test(trimmed);
  if (!valid) {
    return { chain, leg, status: "invalid", reference: trimmed, url: null };
  }

  const url = chain === "ethereum"
    ? ethereumTxUrl(network === "testnet" ? "sepolia" : "mainnet", trimmed)
    : stellarTxUrl(network === "testnet" ? "testnet" : "public", trimmed);

  return {
    chain,
    leg,
    status: url ? "available" : "invalid",
    reference: trimmed,
    url
  };
}

/**
 * Build a stable, ordered bundle of public transaction links for a receipt.
 *
 * The returned entries are always ordered by chain (Ethereum, Stellar) and
 * leg (source, destination). Missing references remain explicit so callers
 * can render partial receipts without guessing which leg is absent.
 */
export function buildExplorerLinkBundle(
  network: ExplorerNetwork,
  references: ExplorerReferences = {},
): ExplorerLinkBundle {
  if (network !== "testnet" && network !== "mainnet") {
    return {
      network,
      supported: false,
      links: []
    };
  }

  const links: ExplorerLink[] = [];
  for (const chain of ["ethereum", "stellar"] as const) {
    for (const leg of ["source", "destination"] as const) {
      links.push(buildLink(chain, leg, references[chain]?.[leg], network));
    }
  }

  return { network, supported: true, links };
}

// ---------------------------------------------------------------
// Validation helper
// ---------------------------------------------------------------

function isValidInput(input: unknown): input is string {
  return typeof input === "string" && input.trim().length > 0;
}

// ---------------------------------------------------------------
// URL builders
// ---------------------------------------------------------------

/**
 * Build an Etherscan transaction URL for the given Ethereum network.
 *
 * @param network - Target network (`"sepolia"` or `"mainnet"`).
 * @param txHash  - 0x-prefixed transaction hash.
 * @returns The full explorer URL, or `null` if the network is
 *          unrecognised or input is empty/invalid.
 */
export function ethereumTxUrl(
  network: EthereumNetwork,
  txHash: string,
): string | null {
  if (!isValidInput(txHash)) return null;
  const base = ETHEREUM_BASE_URLS[network];
  if (!base) return null;
  return `${base}/tx/${txHash.trim()}`;
}

/**
 * Build an Etherscan address URL for the given Ethereum network.
 *
 * @param network - Target network (`"sepolia"` or `"mainnet"`).
 * @param address - 0x-prefixed address.
 * @returns The full explorer URL, or `null` if the network is
 *          unrecognised or input is empty/invalid.
 */
export function ethereumAddressUrl(
  network: EthereumNetwork,
  address: string,
): string | null {
  if (!isValidInput(address)) return null;
  const base = ETHEREUM_BASE_URLS[network];
  if (!base) return null;
  return `${base}/address/${address.trim()}`;
}

/**
 * Build a Stellar Expert transaction URL for the given Stellar network.
 *
 * @param network - Target network (`"testnet"` or `"public"`).
 * @param txHash  - Stellar transaction hash.
 * @returns The full explorer URL, or `null` if the network is
 *          unrecognised or input is empty/invalid.
 */
export function stellarTxUrl(
  network: StellarNetwork,
  txHash: string,
): string | null {
  if (!isValidInput(txHash)) return null;
  const base = STELLAR_BASE_URLS[network];
  if (!base) return null;
  return `${base}/tx/${txHash.trim()}`;
}

/**
 * Build a Stellar Expert account URL for the given Stellar network.
 *
 * @param network   - Target network (`"testnet"` or `"public"`).
 * @param accountId - Stellar account ID (G...).
 * @returns The full explorer URL, or `null` if the network is
 *          unrecognised or input is empty/invalid.
 */
export function stellarAccountUrl(
  network: StellarNetwork,
  accountId: string,
): string | null {
  if (!isValidInput(accountId)) return null;
  const base = STELLAR_BASE_URLS[network];
  if (!base) return null;
  return `${base}/account/${accountId.trim()}`;
}

/**
 * Build a Stellar Expert contract / Soroban contract URL for the given Stellar
 * network.
 *
 * @param network    - Target network (`"testnet"` or `"public"`).
 * @param contractId - Soroban contract ID (C...).
 * @returns The full explorer URL, or `null` if the network is
 *          unrecognised or input is empty/invalid.
 */
export function stellarContractUrl(
  network: StellarNetwork,
  contractId: string,
): string | null {
  if (!isValidInput(contractId)) return null;
  const base = STELLAR_BASE_URLS[network];
  if (!base) return null;
  return `${base}/contract/${contractId.trim()}`;
}
