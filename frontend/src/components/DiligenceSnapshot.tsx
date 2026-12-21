import React from 'react';
import { useDeploymentContext } from '../context/DeploymentContext';
import { ETHEREUM_NETWORKS } from '../config/networks';
import {
  diffDeploymentRecords,
  getDeploymentRecord,
  type DeploymentRecord,
} from '../config/deployment';

interface LegacyDeploymentRecord {
  registryAddress: string;
  escrowAddress: string;
  networkId: string;
  bytecodeHashes: Record<string, string>;
}

interface DiligenceSnapshotProps {
  record?: DeploymentRecord;
  selfCheckRecord?: DeploymentRecord | LegacyDeploymentRecord;
}

function isSharedRecord(
  record: DeploymentRecord | LegacyDeploymentRecord | undefined,
): record is DeploymentRecord {
  return Boolean(record && 'ethereum' in record && 'stellar' in record);
}

function LegacySnapshot({
  deploymentRecord,
  selfCheckRecord,
}: {
  deploymentRecord: LegacyDeploymentRecord;
  selfCheckRecord: LegacyDeploymentRecord;
}) {
  const isMatchingRecord =
    deploymentRecord.registryAddress.toLowerCase() === selfCheckRecord.registryAddress.toLowerCase() &&
    deploymentRecord.escrowAddress.toLowerCase() === selfCheckRecord.escrowAddress.toLowerCase() &&
    deploymentRecord.networkId === selfCheckRecord.networkId;
  const hasBytecodeMismatch = Object.entries(selfCheckRecord.bytecodeHashes).some(
    ([contractName, hash]) =>
      deploymentRecord.bytecodeHashes[contractName]?.toLowerCase() !== hash.toLowerCase(),
  );

  if (!isMatchingRecord || hasBytecodeMismatch) {
    const differingFields: string[] = [];
    if (deploymentRecord.registryAddress.toLowerCase() !== selfCheckRecord.registryAddress.toLowerCase()) {
      differingFields.push(
        `registry: expected ${selfCheckRecord.registryAddress}, got ${deploymentRecord.registryAddress}`,
      );
    }
    if (deploymentRecord.escrowAddress.toLowerCase() !== selfCheckRecord.escrowAddress.toLowerCase()) {
      differingFields.push(
        `escrow: expected ${selfCheckRecord.escrowAddress}, got ${deploymentRecord.escrowAddress}`,
      );
    }
    if (deploymentRecord.networkId !== selfCheckRecord.networkId) {
      differingFields.push(`network: expected ${selfCheckRecord.networkId}, got ${deploymentRecord.networkId}`);
    }
    if (hasBytecodeMismatch) differingFields.push('bytecode hashes do not match');

    return (
      <div className="dil-snapshot dil-snapshot--hidden" data-testid="dil-snapshot-hidden">
        <div className="dil-snapshot__warning">Snapshot hidden due to mismatched deployment record</div>
        <div className="dil-snapshot__differences">
          {differingFields.map((field) => <div key={field}>{field}</div>)}
        </div>
      </div>
    );
  }

  const networkConfig = Object.values(ETHEREUM_NETWORKS).find(
    (network) => String(network.id) === deploymentRecord.networkId,
  );

  return (
    <div className="dil-snapshot" data-testid="dil-snapshot-visible">
      <h3>Diligence Snapshot</h3>
      <div className="dil-snapshot__field">
        <span className="dil-snapshot__label">Network:</span>
        <span className="dil-snapshot__value">
          {networkConfig?.displayName || deploymentRecord.networkId}
        </span>
      </div>
      <div className="dil-snapshot__field">
        <span className="dil-snapshot__label">Registry:</span>
        <span className="dil-snapshot__value">{deploymentRecord.registryAddress}</span>
      </div>
      <div className="dil-snapshot__field">
        <span className="dil-snapshot__label">Escrow:</span>
        <span className="dil-snapshot__value">{deploymentRecord.escrowAddress}</span>
      </div>
      <div className="dil-snapshot__field">
        <span className="dil-snapshot__label">Bytecode Hashes:</span>
        <div className="dil-snapshot__hashes">
          {Object.entries(deploymentRecord.bytecodeHashes).map(([contractName, hash]) => (
            <div key={contractName}>
              {`${contractName}: ${hash.slice(0, 8)}...${hash.slice(-6)}`}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export const DiligenceSnapshot: React.FC<DiligenceSnapshotProps> = ({
  record,
  selfCheckRecord,
}) => {
  const { deploymentRecord: contextRecord } = useDeploymentContext();

  if (contextRecord && !isSharedRecord(selfCheckRecord)) {
    return (
      <LegacySnapshot
        deploymentRecord={contextRecord}
        selfCheckRecord={selfCheckRecord ?? contextRecord}
      />
    );
  }

  const snapshot = record ?? getDeploymentRecord();
  const expected = isSharedRecord(selfCheckRecord) ? selfCheckRecord : getDeploymentRecord();
  const differences = diffDeploymentRecords(snapshot, expected);

  if (differences.length > 0) {
    return (
      <div className="dil-snapshot dil-snapshot--hidden" data-testid="diligence-snapshot-mismatch">
        <div>Snapshot hidden due to mismatched deployment record</div>
        {differences.map((field) => <div key={field}>{field}</div>)}
      </div>
    );
  }

  const fields: Array<[string, string | null]> = [
    ['Ethereum HTLCEscrow address', snapshot.ethereum.escrow],
    ['Ethereum ResolverRegistry address', snapshot.ethereum.registry],
    ['Stellar Testnet HTLC address', snapshot.stellar.escrow],
    ['Stellar Testnet ResolverRegistry address', snapshot.stellar.registry],
    ['Ethereum HTLCEscrow bytecode hash', snapshot.ethereum.escrowCodeHash],
    ['Ethereum ResolverRegistry bytecode hash', snapshot.ethereum.registryCodeHash],
    ['Stellar Testnet HTLC wasm hash', snapshot.stellar.escrowCodeHash],
    ['Stellar Testnet ResolverRegistry wasm hash', snapshot.stellar.registryCodeHash],
  ];

  return (
    <div className="dil-snapshot" data-testid="dil-snapshot-visible">
      <h3>Diligence Snapshot</h3>
      <div data-testid="diligence-snapshot-network">{snapshot.network ?? 'unknown'}</div>
      {fields.map(([label, value]) => (
        <div className="dil-snapshot__field" key={label}>
          <span>{label}</span>
          <span>{value ?? 'Not recorded'}</span>
        </div>
      ))}
    </div>
  );
};
