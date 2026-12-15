import express from "express";
import authMiddleware from "../middlewares/auth.middleware.js";
import restrictTo from "../middlewares/restrictTo.middleware.js";
import { cacheResponse } from "../realtime/responseCache.js";
import { getApiActivityLogs, getApiActivityLogChanges } from "../controllers/apiActivityLog.controller.js";

const router = express.Router();
const activityCache = cacheResponse({
  maxAgeMs: 10_000,
  topics: ["activityLogs", "bookings", "handovers", "vehicles", "payments", "refunds", "expenses", "maintenances", "extensions", "serviceTasks", "memberships", "users", "permissions"],
});

router.get("/", authMiddleware, restrictTo("SUPER_ADMIN"), activityCache, getApiActivityLogs);
router.get("/:id/changes", authMiddleware, restrictTo("SUPER_ADMIN"), activityCache, getApiActivityLogChanges);

export default router;
