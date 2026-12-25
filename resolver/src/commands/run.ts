import { loadConfig } from "../config.js";
import { getLogger } from "../logger.js";
import { EthereumListener } from "../listeners/ethereum.js";
import { SorobanListener } from "../listeners/soroban.js";
import { checkDeploymentAddresses, checkPreflight } from "./check.js";
import { buildPlan } from "../planner/index.js";
import { observedFromEthereumEvent } from "../planner/index.js";
import { checkCoordinatorNetwork, checkResolverNetworkAgreement } from "../network-agreement.js";

export interface RunOptions {
  dryRun?: boolean;
}

export async function runCommand(opts: RunOptions = {}): Promise<void> {
  const dryRun = opts.dryRun ?? process.env.RESOLVER_DRY_RUN === "true";
  const cfg = loadConfig();
  const log = getLogger(cfg.logLevel);
  log.info({ network: cfg.network, dryRun }, "OverSync resolver starting");

  await checkDeploymentAddresses(cfg);

  // Check resolver's own RPC network agreement
  const resolverAgreement = await checkResolverNetworkAgreement(
    cfg.network,
    cfg.ethereum.rpcUrl,
    cfg.soroban.rpcUrl,
    cfg.soroban.networkPassphrase
  );
  if (resolverAgreement.status === "fail") {
    throw new Error(`Network agreement failed: ${resolverAgreement.detail}. Observed: EVM=${resolverAgreement.observed.evm.rpcUrl} (chainId=${resolverAgreement.observed.evm.chainId}), Soroban=${resolverAgreement.observed.soroban.rpcUrl} (passphrase=${resolverAgreement.observed.soroban.networkPassphrase})`);
  }

  // Refuse to start when the configured coordinator targets a different
  // chain. Unreachable coordinators remain a warning so observation mode can
  // still be used during local setup.
  const networkAgreement = await checkCoordinatorNetwork(
    cfg.coordinatorUrl,
    cfg.network,
    cfg.ethereum.chainId
  );
  if (networkAgreement.status === "fail") {
    throw new Error(`Coordinator/resolver network mismatch: ${networkAgreement.detail}`);
  }
  if (networkAgreement.status === "warn") {
    log.warn({ reason: networkAgreement.detail }, "Could not verify coordinator network agreement");
  }
  await checkDeploymentAddresses(cfg);

  // Run preflight check in warning mode
  const preflightResults = await checkPreflight();
  for (const r of preflightResults) {
    if (!r.configured) {
      log.warn({ chain: r.chain, reason: r.reason }, "Registry not configured; running in observation/dry-run mode for this chain");
    } else if (r.active === false) {
      log.warn({ chain: r.chain }, "Resolver is inactive/unstaked. Fills will fail until registered.");
    } else if (r.active === "unknown") {
      log.warn({ chain: r.chain, reason: r.reason }, "Could not verify active status");
    }
  }

  const eth = new EthereumListener(cfg.ethereum, log, cfg.maxRpcResponseBytes);
  const stellar = new SorobanListener(cfg.soroban, cfg.pollIntervalMs, log, cfg.maxRpcResponseBytes);

  await eth.start({
    onOrderCreated: (e) => {
      log.info({ orderId: e.orderId.toString(), hashlock: e.hashlock, amount: e.amount.toString() }, "ETH order created");

      const order = observedFromEthereumEvent(e);
      const result = buildPlan(order, cfg, { dryRun });

      if (!result.ok) {
        log.warn({ errors: result.errors, orderId: e.orderId.toString() }, "Planner rejected ETH order");
        return;
      }

      const { plan } = result;
      log.info(
        {
          direction: plan.direction,
          destinationChain: plan.destination.destinationChain,
          destinationAmount: plan.destination.amount.toString(),
          destinationTimelock: plan.destination.timelockSeconds.toString(),
          hashlock: plan.destination.hashlock,
          fee: (order.amount - plan.destination.amount).toString()
        },
        dryRun
          ? "[DRY-RUN] Would fill ETH order on Soroban"
          : "Planned fill for ETH order on Soroban"
      );
    },
    onOrderClaimed: (e) => {
      log.info({ orderId: e.orderId.toString(), preimage: e.preimage }, "ETH order claimed");
    },
    onOrderRefunded: (e) => {
      log.info({ orderId: e.orderId.toString() }, "ETH order refunded");
    }
  });

  await stellar.start({
    onContractEvent: (e) => {
      log.info({ ledger: e.ledger, txHash: e.txHash, topics: e.topics.length }, "Soroban event");
      // Soroban event parsing for the planner will be added once the
      // oversync-htlc contract's event schema is finalised. Until then
      // the Soroban listener is observe-only.
    }
  });

  const shutdown = async () => {
    log.info("shutting down");
    await eth.stop();
    stellar.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  log.info("resolver running; press Ctrl-C to exit");
}
