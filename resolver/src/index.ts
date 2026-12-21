#!/usr/bin/env node
import { Command } from "commander";
import { runCommand } from "./commands/run.js";
import { registerCommand, statusCommand, unregisterCommand } from "./commands/register.js";
import { readinessCommand } from "./commands/readiness.js";

const program = new Command();

program
  .name("oversync-resolver")
  .description("Reference resolver runner for the OverSync cross-chain bridge")
  .version("0.1.0");

program
  .command("run")
  .description("Start the resolver. Listens to both chains and reacts to HTLC events.")
  .option("--dry-run", "Plan destination orders without submitting anything", false)
  .action(async (opts: { dryRun: boolean }) => {
    await runCommand({ dryRun: opts.dryRun || process.env.RESOLVER_DRY_RUN === "true" });
  });

program
  .command("register")
  .description("Stake into the ResolverRegistry so this resolver is eligible to fill orders.")
  .argument("[amount]", "Stake amount in the registry's stake asset (default: minStake)")
  .option("--dry-run", "Validate on-chain state and print the registration plan without submitting transactions", false)
  .action(async (amount: string | undefined, opts: { dryRun: boolean }) => {
    await registerCommand(amount, { dryRun: opts.dryRun || process.env.RESOLVER_DRY_RUN === "true" });
  });

program
  .command("status")
  .description("Print the current registration status of this resolver.")
  .action(async () => {
    await statusCommand();
  });

program
  .command("unregister")
  .description("Withdraw stake and unregister this resolver.")
  .action(async () => {
    await unregisterCommand();
  });

program
  .command("check")
  .description("Run a preflight check to verify if the resolver is active in configured registries.")
  .option("--json", "Emit JSON output suitable for dashboards and monitoring")
  .action(async (options) => {
    const { checkCommand } = await import("./commands/check.js");
    await checkCommand({ json: Boolean(options.json) });
  });

program
  .command("preflight")
  .description("Validate local configuration and prints actionable setup guidance before registration or staking.")
  .action(async () => {
    const { preflightCommand } = await import("./commands/preflight.js");
    const code = await preflightCommand();
    process.exit(code);
  });

program
  .command("readiness")
  .description(
    "Dry-run onboarding check: validates env, RPC reachability, resolver registry address, " +
      "and detects the resolver's EVM/Stellar addresses without printing private keys. " +
      "Exits non-zero when required config is missing. No transactions are submitted."
  )
  .action(async () => {
    const code = await readinessCommand();
    process.exit(code);
  });
program
  .command("evaluate")
  .description(
    "Evaluate a bounded JSON fixture of recorded source orders against the planner at a fixed " +
      "reference time. Fully offline: reads no wallet config, makes no RPC calls and submits nothing. " +
      "Exits 0 when every row is accepted, 1 when any row is rejected, 2 when the fixture is unusable."
  )
  .argument("<fixture>", "Path to the JSON fixture (see resolver/fixtures/)")
  .option("--json", "Emit machine-readable JSON instead of the summary", false)
  .option("--fee-bps <bps>", "Resolver fee in basis points (default: planner default)")
  .option("--timelock-buffer <seconds>", "Timelock buffer in seconds (default: planner default)")
  .action(async (fixture: string, options: { json: boolean; feeBps?: string; timelockBuffer?: string }) => {
    const { evaluateCommand } = await import("./commands/evaluate.js");
    process.exit(evaluateCommand(fixture, options));
  });

program.parseAsync().catch((err) => {
  console.error(err);
  process.exit(1);
});
