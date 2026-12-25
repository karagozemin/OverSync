#!/usr/bin/env node
import { Command } from "commander";
import { runCommand } from "./commands/run.js";
import { registerCommand, statusCommand, unregisterCommand } from "./commands/register.js";
import { readinessCommand } from "./commands/readiness.js";
import { readinessHistoryCommand } from "./commands/readiness-history.js";
import { sourceOrderFixtureCommand } from "./commands/source-order-fixture.js";
import { planFixturesCommand } from "./commands/plan-fixtures.js";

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
  .command("compare")
  .description("Compare two validated fill plans for the same source order and direction (no RPC, no keys).")
  .argument("<planA>", "Path to the first fill plan JSON file")
  .argument("<planB>", "Path to the second fill plan JSON file")
  .option("--json", "Emit JSON output suitable for dashboards and monitoring")
  .action(async (planA: string, planB: string, options: { json?: boolean }) => {
    const { compareCommand } = await import("./commands/compare.js");
    await compareCommand({ planA, planB, json: Boolean(options.json) });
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
  .option("--json", "Emit a timestamped JSON report")
  .action(async (options: { json?: boolean }) => {
    const code = await readinessCommand({ json: Boolean(options.json) });
    process.exit(code);
  });

program
  .command("readiness-history")
  .description("Summarize bounded local readiness reports by network and check.")
  .argument("<directory>", "Directory containing timestamped readiness JSON reports")
  .option("--json", "Emit a JSON summary")
  .action(async (directory: string, options: { json?: boolean }) => {
    const code = await readinessHistoryCommand(directory, {
      json: Boolean(options.json)
    });
    process.exit(code);
  });

program
  .command("source-order")
  .description("Reconstruct a normalized source order from a local tagged fixture.")
  .argument("<fixture>", "Path to a JSON fixture")
  .option("--json", "Emit a normalized JSON summary")
  .action(async (fixture: string, options: { json?: boolean }) => {
    const code = await sourceOrderFixtureCommand(fixture, {
      json: Boolean(options.json)
    });
    process.exit(code);
  });

program
  .command("readiness-compare")
  .description(
    "Offline: compare two saved readiness JSON reports by check ID and report regressions, " +
      "improvements, added and missing checks. Prints only IDs and statuses; makes no RPC calls."
  )
  .argument("<baseline>", "Path to the earlier readiness JSON report")
  .argument("<candidate>", "Path to the later readiness JSON report")
  .option("--json", "Emit JSON output", false)
  .option("--fail-on-regression", "Exit with code 1 when any check regressed", false)
  .action(async (baseline: string, candidate: string, opts: { json: boolean; failOnRegression: boolean }) => {
    const { compareReadinessCommand } = await import("./commands/readiness-compare.js");
    process.exit(compareReadinessCommand(baseline, candidate, opts));
  });

program
  .command("plan-fixtures")
  .description(
    "Run deterministic fill-plan fixtures against the local planner adapter. " +
      "Compares expected public outputs and exits non-zero on any mismatch. Never signs or submits."
  )
  .argument("<path>", "Path to a planner fixture JSON file")
  .action((filePath: string) => {
    process.exitCode = planFixturesCommand(filePath);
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
