/**
 * RouteAvailabilityView
 *
 * Read-only view over the SDK capability matrix. Visitors can inspect which
 * directions and asset pairs are supported and what restrictions apply,
 * without connecting a wallet and without triggering any bridge action.
 */

import { useState } from 'react';
import { getCapabilityMatrix, type CapabilityMatrix, type CapabilityRoute } from '@oversync/sdk';
import { isTestnet } from '../config/networks';

export type AvailabilityNetwork = 'testnet' | 'mainnet';

export interface RouteAvailabilityViewProps {
  /** Capability matrix to render. Defaults to the SDK matrix. */
  matrix?: CapabilityMatrix;
  /** Initial network selection. Defaults to the app network mode. */
  initialNetwork?: AvailabilityNetwork;
}

type RouteDirection = CapabilityRoute['direction'];
type AvailabilityTone = 'available' | 'gated' | 'unsupported' | 'missing';

interface AvailabilitySummary {
  tone: AvailabilityTone;
  heading: string;
  detail: string;
}

function pairKey(asset: CapabilityRoute['supportedAssets'][number]): string {
  return `${asset.fromAsset}=>${asset.toAsset}`;
}

function chainLabel(chain: CapabilityRoute['fromChain']): string {
  return chain === 'ethereum' ? 'Ethereum' : 'Stellar';
}

function directionLabel(route: CapabilityRoute): string {
  return `${chainLabel(route.fromChain)} to ${chainLabel(route.toChain)}`;
}

function nonEmpty(value: string | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function summarizeAvailability(
  route: CapabilityRoute | undefined,
  matrix: CapabilityMatrix,
  network: AvailabilityNetwork,
  asset: CapabilityRoute['supportedAssets'][number] | undefined,
  selectedPairKey: string,
): AvailabilitySummary {
  if (!route) {
    const caveat =
      nonEmpty(matrix.caveatsForUnsupportedRoutes[selectedPairKey]) ??
      'Missing evidence: no capability entry is recorded for this direction.';
    return {
      tone: 'unsupported',
      heading: 'Route not supported',
      detail: caveat,
    };
  }

  if (!asset) {
    const caveat =
      nonEmpty(matrix.caveatsForUnsupportedRoutes[selectedPairKey]) ??
      'Missing evidence: this asset pair is not listed in the capability matrix.';
    return {
      tone: 'unsupported',
      heading: 'Unsupported asset pair',
      detail: caveat,
    };
  }

  if (network === 'testnet') {
    const reference = nonEmpty(asset.testnetAddressOrCode);
    return {
      tone: reference ? 'available' : 'missing',
      heading: 'Available on testnet',
      detail: reference
        ? `Testnet asset reference: ${reference}`
        : 'Missing evidence: no testnet asset address or code is recorded for this pair.',
    };
  }

  const caveat = nonEmpty(route.mainnetCaveatText);

  switch (route.mainnetStatus) {
    case 'gated_until_audit':
      return {
        tone: 'gated',
        heading: 'Gated on mainnet until audit',
        detail:
          caveat ??
          'Missing evidence: no mainnet caveat text is recorded for this route.',
      };
    case 'live_production_v1':
      return {
        tone: 'available',
        heading: 'Available on mainnet (production v1)',
        detail: caveat ?? 'No mainnet caveat is recorded for this route.',
      };
    case 'not_supported':
      return {
        tone: 'unsupported',
        heading: 'Not supported on mainnet',
        detail:
          caveat ??
          'Missing evidence: no explanation is recorded for this unsupported route.',
      };
    default:
      return {
        tone: 'missing',
        heading: 'Unknown mainnet status',
        detail: 'Missing evidence: the matrix does not describe mainnet availability for this route.',
      };
  }
}

const TONE_CLASSES: Record<AvailabilityTone, string> = {
  available: 'border-emerald-300/25 bg-emerald-300/10 text-emerald-100',
  gated: 'border-amber-300/25 bg-amber-300/10 text-amber-100',
  unsupported: 'border-rose-300/25 bg-rose-300/10 text-rose-100',
  missing: 'border-slate-300/25 bg-slate-300/10 text-slate-200',
};

export default function RouteAvailabilityView({
  matrix = getCapabilityMatrix(),
  initialNetwork,
}: RouteAvailabilityViewProps) {
  const routes = matrix.routes;
  const initialRoute = routes[0];
  const initialAsset = initialRoute?.supportedAssets[0];

  const [network, setNetwork] = useState<AvailabilityNetwork>(
    () => initialNetwork ?? (isTestnet() ? 'testnet' : 'mainnet'),
  );
  const [direction, setDirection] = useState<RouteDirection>(
    () => initialRoute?.direction ?? 'eth_to_xlm',
  );
  const [selectedPairKey, setSelectedPairKey] = useState<string>(
    () => (initialAsset ? pairKey(initialAsset) : ''),
  );

  const route = routes.find((candidate) => candidate.direction === direction);
  const assets = route?.supportedAssets ?? [];
  const selectedAsset = assets.find((asset) => pairKey(asset) === selectedPairKey);
  const availability = summarizeAvailability(route, matrix, network, selectedAsset, selectedPairKey);

  const requiredItems = route?.requiredContractsAndServices ?? [];
  const unsupportedCaveats = Object.entries(matrix.caveatsForUnsupportedRoutes);

  const handleDirectionChange = (nextDirection: RouteDirection) => {
    if (nextDirection === direction) return;

    setDirection(nextDirection);
    // Reset the asset pair to the first pair the new direction supports so a
    // pair from the previous direction can never stay selected.
    const nextRoute = routes.find((candidate) => candidate.direction === nextDirection);
    const nextAsset = nextRoute?.supportedAssets[0];
    setSelectedPairKey(nextAsset ? pairKey(nextAsset) : '');
  };

  if (routes.length === 0) {
    return (
      <section className="route-panel max-w-2xl" aria-labelledby="route-availability-heading">
        <h2 id="route-availability-heading" className="text-lg font-semibold text-white">
          Route availability
        </h2>
        <p role="status" className="mt-3 rounded-lg border border-slate-300/25 bg-slate-300/10 px-3 py-2.5 text-sm text-slate-200">
          Missing evidence: the SDK capability matrix does not list any routes.
        </p>
      </section>
    );
  }

  return (
    <section className="route-panel max-w-2xl" aria-labelledby="route-availability-heading">
      <div className="flex items-start justify-between gap-4 border-b border-white/10 pb-4">
        <div>
          <p className="text-xs uppercase tracking-[0.24em] text-cyan-100/55">
            Capability matrix
          </p>
          <h2 id="route-availability-heading" className="mt-1 text-lg font-semibold text-white">
            Route availability
          </h2>
        </div>
      </div>

      <p className="mt-4 text-xs leading-relaxed text-slate-400">
        Read-only view. No wallet connection is needed and no transaction can be started from here.
      </p>

      <fieldset className="mt-5">
        <legend className="text-xs font-semibold uppercase tracking-[0.18em] text-slate-300">
          Network
        </legend>
        <div className="mt-2 flex flex-wrap gap-3">
          {(['testnet', 'mainnet'] as const).map((option) => (
            <label
              key={option}
              className="inline-flex cursor-pointer items-center gap-2 rounded-full border border-white/10 bg-white/[0.04] px-3 py-1.5 text-sm text-slate-200 has-[:checked]:border-cyan-200/40 has-[:checked]:bg-cyan-200/10 has-[:checked]:text-white"
            >
              <input
                type="radio"
                name="route-availability-network"
                value={option}
                checked={network === option}
                onChange={() => setNetwork(option)}
                className="accent-cyan-300"
              />
              {option === 'testnet' ? 'Testnet' : 'Mainnet'}
            </label>
          ))}
        </div>
      </fieldset>

      <fieldset className="mt-5">
        <legend className="text-xs font-semibold uppercase tracking-[0.18em] text-slate-300">
          Direction
        </legend>
        <div className="mt-2 flex flex-col gap-2">
          {routes.map((candidate) => (
            <label
              key={candidate.direction}
              className="inline-flex cursor-pointer items-center gap-2 text-sm text-slate-200 has-[:checked]:text-white"
            >
              <input
                type="radio"
                name="route-availability-direction"
                value={candidate.direction}
                checked={direction === candidate.direction}
                onChange={() => handleDirectionChange(candidate.direction)}
                className="accent-cyan-300"
              />
              {directionLabel(candidate)}
            </label>
          ))}
        </div>
      </fieldset>

      <div className="mt-5">
        <label
          htmlFor="route-asset-pair"
          className="block text-xs font-semibold uppercase tracking-[0.18em] text-slate-300"
        >
          Asset pair
        </label>
        <select
          id="route-asset-pair"
          value={selectedAsset ? selectedPairKey : ''}
          onChange={(event) => setSelectedPairKey(event.target.value)}
          disabled={assets.length === 0}
          className="mt-2 w-full rounded-lg border border-white/15 bg-[#0a1128] px-3 py-2 text-sm text-white focus:border-cyan-200/50 focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
        >
          {assets.length === 0 && <option value="">No supported asset pair</option>}
          {assets.length > 0 && !selectedAsset && (
            <option value="">Select a supported asset pair</option>
          )}
          {assets.map((asset) => (
            <option key={pairKey(asset)} value={pairKey(asset)}>
              {asset.fromAsset} to {asset.toAsset}
            </option>
          ))}
        </select>
      </div>

      <div
        role="status"
        data-testid="route-availability-status"
        className={`mt-5 rounded-lg border px-3 py-3 text-sm ${TONE_CLASSES[availability.tone]}`}
      >
        <p className="font-semibold">{availability.heading}</p>
        <p className="mt-1 leading-relaxed">{availability.detail}</p>
      </div>

      <div className="mt-5">
        <h3 className="text-xs font-semibold uppercase tracking-[0.18em] text-slate-300">
          Required contracts and services
        </h3>
        {requiredItems.length > 0 ? (
          <ul className="mt-2 space-y-1.5" data-testid="route-required-services">
            {requiredItems.map((item) => (
              <li
                key={item}
                className="rounded-lg border border-white/[0.06] bg-white/[0.03] px-3 py-2 text-sm text-slate-200"
              >
                {item}
              </li>
            ))}
          </ul>
        ) : (
          <p
            className="mt-2 rounded-lg border border-slate-300/25 bg-slate-300/10 px-3 py-2 text-sm text-slate-200"
            data-testid="route-required-services-missing"
          >
            Missing evidence: no required contracts or services are recorded for this selection.
          </p>
        )}
      </div>

      {unsupportedCaveats.length > 0 && (
        <div className="mt-5 border-t border-white/10 pt-4">
          <h3 className="text-xs font-semibold uppercase tracking-[0.18em] text-slate-300">
            Unsupported routes and assets
          </h3>
          <ul className="mt-2 space-y-2">
            {unsupportedCaveats.map(([name, caveat]) => (
              <li key={name} className="text-sm leading-relaxed text-slate-300">
                <span className="font-semibold text-white">{name}:</span>{' '}
                {nonEmpty(caveat) ?? 'Missing evidence: no caveat text is recorded.'}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
