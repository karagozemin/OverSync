import { Registry, Counter, Gauge, Histogram, collectDefaultMetrics } from "prom-client";
import { redactSensitive } from "./redaction.js";

class RedactingRegistry extends Registry {
  override async metrics(): Promise<string> {
    return redactSensitive(await super.metrics());
  }
}

export const registry = new RedactingRegistry();

collectDefaultMetrics({ register: registry, prefix: "coordinator_" });

/** Total orders by status label */
export const ordersTotal = new Counter({
  name: "coordinator_orders_total",
  help: "Total number of orders by status",
  labelNames: ["status"] as const,
  registers: [registry]
});

/**
 * Illegal / refused order transitions, labelled with the stable failure
 * code from the order state machine. A non-zero rate here means a chain
 * listener or a client tried to skip, repeat or rewind a lifecycle step.
 */
export const illegalOrderTransitions = new Counter({
  name: "coordinator_illegal_order_transitions_total",
  help: "Total refused order transitions by stable failure code",
  labelNames: ["code"] as const,
  registers: [registry]
});

/** Fixed-window rejected-transition aggregates. Gauges are reset on every
 * scrape so repeated collection cannot increment counts.
 */
export const rejectedTransitionsRecent = new Gauge({
  name: "coordinator_rejected_transitions_recent",
  help: "Rejected order transitions in the recent fixed window",
  labelNames: ["category", "code"] as const,
  registers: [registry]
});

export const rejectedTransitionsRecentTotal = new Gauge({
  name: "coordinator_rejected_transitions_recent_total",
  help: "Total rejected order transitions in the recent fixed window",
  registers: [registry]
});

export const rejectedTransitionSummaryReadFailed = new Gauge({
  name: "coordinator_rejected_transition_summary_read_failed",
  help: "Whether the latest rejected-transition window read failed",
  registers: [registry]
});

export const rejectedTransitionSummaryEmpty = new Gauge({
  name: "coordinator_rejected_transition_summary_empty",
  help: "Whether the latest rejected-transition window was empty",
  registers: [registry]
});

export interface RejectedTransitionMetricsSummary {
  total: number;
  byCategory: Record<string, number>;
  byCode: Record<string, number>;
}

export function publishRejectedTransitionMetrics(
  summary: RejectedTransitionMetricsSummary
): void {
  rejectedTransitionsRecent.reset();
  rejectedTransitionSummaryReadFailed.set(0);
  rejectedTransitionSummaryEmpty.set(summary.total === 0 ? 1 : 0);
  rejectedTransitionsRecentTotal.set(summary.total);
  const categories = Object.keys(summary.byCategory);
  const codes = Object.keys(summary.byCode);

  // Category and code are independent bounded dimensions. Known categories
  // and unknown codes are emitted without order IDs or raw event fields.
  for (const category of categories) {
    rejectedTransitionsRecent.set(
      { category, code: "all" },
      summary.byCategory[category] ?? 0
    );
  }
  for (const code of codes) {
    rejectedTransitionsRecent.set(
      { category: "all", code },
      summary.byCode[code] ?? 0
    );
  }
  if (summary.total === 0) {
    rejectedTransitionsRecent.set({ category: "none", code: "none" }, 0);
  }
}

export function markRejectedTransitionMetricsReadFailed(): void {
  rejectedTransitionsRecent.reset();
  rejectedTransitionsRecentTotal.set(0);
  rejectedTransitionSummaryEmpty.set(0);
  rejectedTransitionSummaryReadFailed.set(1);
  rejectedTransitionsRecent.set({ category: "unknown", code: "unknown" }, 0);
}

/** Last block number seen by each listener */
export const listenerLastBlock = new Gauge({
  name: "coordinator_listener_last_block",
  help: "Most recent block processed by each chain listener",
  labelNames: ["chain"] as const,
  registers: [registry]
});

/** HTTP request duration histogram */
export const httpRequestDuration = new Histogram({
  name: "coordinator_http_request_duration_seconds",
  help: "Duration of HTTP requests in seconds",
  labelNames: ["method", "route", "status_code"] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
  registers: [registry]
});
