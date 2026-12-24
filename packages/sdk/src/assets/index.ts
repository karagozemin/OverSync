export type AssetMappingNetwork = "testnet" | "mainnet";

export interface CanonicalStellarAsset {
  code: string;
  issuer?: string;
}

export const NATIVE_ETH_ADDRESS = "0x0000000000000000000000000000000000000000";
export const NATIVE_STELLAR_ASSET: CanonicalStellarAsset = { code: "XLM" };

const TESTNET_ETH_TO_STELLAR: Record<string, CanonicalStellarAsset> = {
  [NATIVE_ETH_ADDRESS]: NATIVE_STELLAR_ASSET,
  "0xa0b86a33e6417c4fd30ad9d05d6b9b7cd6dd11b": {
    code: "USDC",
    issuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
  },
};

const TESTNET_STELLAR_TO_ETH: Record<string, string> = {
  XLM: NATIVE_ETH_ADDRESS,
  "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5":
    "0xa0b86a33e6417c4fd30ad9d05d6b9b7cd6dd11b",
};

const MAINNET_ETH_TO_STELLAR: Record<string, CanonicalStellarAsset> = {
  [NATIVE_ETH_ADDRESS]: NATIVE_STELLAR_ASSET,
};

const MAINNET_STELLAR_TO_ETH: Record<string, string> = {
  XLM: NATIVE_ETH_ADDRESS,
};

const MAPPINGS: Record<AssetMappingNetwork, {
  ethToStellar: Record<string, CanonicalStellarAsset>;
  stellarToEth: Record<string, string>;
}> = {
  testnet: {
    ethToStellar: TESTNET_ETH_TO_STELLAR,
    stellarToEth: TESTNET_STELLAR_TO_ETH,
  },
  mainnet: {
    ethToStellar: MAINNET_ETH_TO_STELLAR,
    stellarToEth: MAINNET_STELLAR_TO_ETH,
  },
};

function normalizeEthereumAddress(address: string): string {
  return address.trim().toLowerCase();
}

function stellarAssetKey(asset: string | CanonicalStellarAsset): string {
  if (typeof asset === "string") {
    return asset.trim();
  }

  return asset.issuer ? `${asset.code}:${asset.issuer}` : asset.code;
}

export function resolveStellarAsset(
  ethereumTokenAddress: string,
  network: AssetMappingNetwork = "testnet"
): CanonicalStellarAsset {
  const normalized = normalizeEthereumAddress(ethereumTokenAddress);
  const mapping = MAPPINGS[network]?.ethToStellar || MAPPINGS.testnet.ethToStellar;
  return mapping[normalized] ?? NATIVE_STELLAR_ASSET;
}

export function resolveEthereumToken(
  stellarAsset: string | CanonicalStellarAsset,
  network: AssetMappingNetwork = "testnet"
): string {
  const key = stellarAssetKey(stellarAsset);
  const mapping = MAPPINGS[network]?.stellarToEth || MAPPINGS.testnet.stellarToEth;
  return mapping[key] ?? NATIVE_ETH_ADDRESS;
}

/**
 * Supported assets and how finely they can be divided.
 *
 * The precision of an asset is a property of the token contract, not of the
 * bridge. It is listed here only for assets OverSync supports, so that an
 * amount helper never has to guess how many atomic units make one whole unit.
 * An unsupported asset gets no precision: resolving it returns `undefined`
 * instead of silently assuming the native coin's decimals.
 */
export type AssetChain = "ethereum" | "stellar";

export interface AssetPrecision {
  chain: AssetChain;
  /** Ethereum address, or Stellar asset code / `code:issuer`. */
  id: string;
  /** Human-readable symbol shown to callers. */
  code: string;
  /** Decimal places of the asset's smallest unit. */
  decimals: number;
}

export interface TokenPairPrecision {
  network: AssetMappingNetwork;
  from: AssetPrecision;
  to: AssetPrecision;
}

const STELLAR_USDC_KEY = "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const TESTNET_USDC_ETH_ADDRESS = "0xa0b86a33e6417c4fd30ad9d05d6b9b7cd6dd11b";

const ETHEREUM_PRECISION: Record<AssetMappingNetwork, Record<string, AssetPrecision>> = {
  testnet: {
    [NATIVE_ETH_ADDRESS]: {
      chain: "ethereum",
      id: NATIVE_ETH_ADDRESS,
      code: "ETH",
      decimals: 18,
    },
    [TESTNET_USDC_ETH_ADDRESS]: {
      chain: "ethereum",
      id: TESTNET_USDC_ETH_ADDRESS,
      code: "USDC",
      decimals: 6,
    },
  },
  mainnet: {
    [NATIVE_ETH_ADDRESS]: {
      chain: "ethereum",
      id: NATIVE_ETH_ADDRESS,
      code: "ETH",
      decimals: 18,
    },
  },
};

const STELLAR_PRECISION: Record<AssetMappingNetwork, Record<string, AssetPrecision>> = {
  testnet: {
    XLM: {
      chain: "stellar",
      id: "XLM",
      code: "XLM",
      decimals: 7,
    },
    [STELLAR_USDC_KEY]: {
      chain: "stellar",
      id: STELLAR_USDC_KEY,
      code: "USDC",
      decimals: 7,
    },
  },
  mainnet: {
    XLM: {
      chain: "stellar",
      id: "XLM",
      code: "XLM",
      decimals: 7,
    },
  },
};

/**
 * Returns the decimal precision of a supported Ethereum asset, or `undefined`
 * when the address is not in the selected network's support list.
 */
export function getEthereumAssetPrecision(
  address: string,
  network: AssetMappingNetwork = "testnet"
): AssetPrecision | undefined {
  const normalized = normalizeEthereumAddress(address);
  return ETHEREUM_PRECISION[network]?.[normalized];
}

/**
 * Returns the decimal precision of a supported Stellar asset, or `undefined`
 * when the asset is not in the selected network's support list.
 */
export function getStellarAssetPrecision(
  stellarAsset: string | CanonicalStellarAsset,
  network: AssetMappingNetwork = "testnet"
): AssetPrecision | undefined {
  const key = stellarAssetKey(stellarAsset);
  return STELLAR_PRECISION[network]?.[key];
}

/**
 * Resolves both sides of a selected token pair to their asset precision.
 *
 * Returns `undefined` if either side is not a supported asset for the network.
 * This function deliberately does not fall back to native decimals: guessing a
 * precision is how an amount quietly moves between representations.
 */
export function getTokenPairPrecision(input: {
  network?: AssetMappingNetwork;
  from: { chain: AssetChain; asset: string | CanonicalStellarAsset };
  to: { chain: AssetChain; asset: string | CanonicalStellarAsset };
}): TokenPairPrecision | undefined {
  const network = input.network ?? "testnet";

  const from =
    input.from.chain === "ethereum"
      ? getEthereumAssetPrecision(input.from.asset as string, network)
      : getStellarAssetPrecision(input.from.asset as string | CanonicalStellarAsset, network);
  const to =
    input.to.chain === "ethereum"
      ? getEthereumAssetPrecision(input.to.asset as string, network)
      : getStellarAssetPrecision(input.to.asset as string | CanonicalStellarAsset, network);

  if (!from || !to) {
    return undefined;
  }

  return { network, from, to };
}

export * from "./capabilities.js";
