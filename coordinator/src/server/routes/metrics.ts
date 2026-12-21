import { Router } from "express";
import { registry, refreshOrderMetricsGauges } from "../../metrics.js";
import type { OrderService } from "../../services/order-service.js";

export function metricsRoutes(orders?: OrderService): Router {
  const router = Router();

  router.get("/metrics", async (_req, res) => {
    try {
      // Refresh the bounded order gauges from the store on every scrape so
      // stages/directions absent from the database are reported as 0.
      if (orders) {
        await refreshOrderMetricsGauges(orders);
      }
      res.set("Content-Type", registry.contentType);
      res.end(await registry.metrics());
    } catch (err) {
      res.status(500).end(String(err));
    }
  });

  return router;
}

export function orderMetricsRoutes(orders: OrderService): Router {
  const router = Router();

  router.get("/metrics", async (_req, res, next) => {
    try {
      const metrics = await orders.getOrderMetrics();
      res.json(metrics);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
