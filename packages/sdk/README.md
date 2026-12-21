# @oversync/sdk

## Offline deployment evidence reconciliation

`reconcileDeploymentEvidence(left, right)` compares two local evidence bundles
(or canonical `deployments.<network>.json` manifests) without making RPC calls
or reading private configuration. Components are aligned by EVM/Soroban chain
family and logical role.

```ts
import {
  reconcileDeploymentEvidence,
  deploymentEvidenceReportToJson,
} from "@oversync/sdk";

const testnet = {
  network: "testnet",
  deployments: [{
    chain: "Ethereum",
    network: "testnet",
    contractName: "HTLC",
    address: "0x1111111111111111111111111111111111111111",
    explorerUrl: "https://example.com/address/0x1111111111111111111111111111111111111111",
    sourcePath: "contracts/HTLC.sol",
    status: "testnet-live",
    deployedAt: "2026-01-01T00:00:00Z",
  }],
};

const mainnet = {
  network: "mainnet",
  deployments: [{
    ...testnet.deployments[0],
    network: "mainnet",
    address: "0x2222222222222222222222222222222222222222",
  }],
};

const report = reconcileDeploymentEvidence(testnet, mainnet);
console.log(deploymentEvidenceReportToJson(report));
```

The relevant component entry is deterministic and public-only:

```json
{
  "chainFamily": "evm",
  "role": "htlc",
  "status": "address-change",
  "left": {
    "networkId": "testnet",
    "address": "0x1111111111111111111111111111111111111111"
  },
  "right": {
    "networkId": "mainnet",
    "address": "0x2222222222222222222222222222222222222222"
  }
}
```

The report distinguishes `address-change` (different network IDs),
`address-conflict` (same network ID with differing addresses), `missing`,
and `ambiguous` (duplicate roles). It does not include RPC URLs or private
manifest fields.
