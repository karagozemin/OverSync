import { openDatabase } from "./persistence/db.js";
import { OrdersRepository } from "./persistence/orders-repo.js";
import { serializeDailyOrderReportCsv, serializeDailyOrderReportJson } from "./services/order-service.js";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function main(): Promise<void> {
  const from = arg("--from");
  const to = arg("--to");
  const format = arg("--format") ?? "json";
  const database = arg("--database") ?? process.env.COORDINATOR_DATABASE_URL ?? "file:coordinator.db";
  if (!from || !to) throw new Error("Usage: report:daily --from YYYY-MM-DD --to YYYY-MM-DD [--format json|csv]");
  if (format !== "json" && format !== "csv") throw new Error("--format must be json or csv");

  const db = await openDatabase(database);
  const report = await new OrdersRepository(db).getDailyOrderCompletionReport(from, to);
  process.stdout.write(format === "csv"
    ? serializeDailyOrderReportCsv(report)
    : serializeDailyOrderReportJson(report));
  if ("close" in db) (db as { close: () => void }).close();
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
