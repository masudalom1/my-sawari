import { Router } from "express";
import mongoose from "mongoose";
import { lifecycle } from "../utils/serverLifecycle.js";

export function createAvailabilityRouter({ state = lifecycle,
  databaseConnected = () => mongoose.connection.readyState === 1 } = {}) {
  const router = Router();
  const privateResponse = res => res.set("Cache-Control", "private, no-store");

  router.get("/health/live", (_req, res) => {
    privateResponse(res).status(200).json({ status: "ok" });
  });
  router.get("/health/ready", (_req, res) => {
    // Driver connection state only: probes never execute a financial read,
    // open a Redis connection or compete for a MongoDB pool connection.
    const ready = !state.isDraining() && databaseConnected();
    privateResponse(res).status(ready ? 200 : 503).json({ status: ready ? "ready" : "unavailable" });
  });
  router.use((_req, res, next) => {
    if (!state.isDraining()) return next();
    privateResponse(res).set({ Connection: "close", "Retry-After": "1" }).status(503)
      .json({ success: false, message: "Service is restarting. Please retry shortly." });
  });
  return router;
}

export default createAvailabilityRouter();
