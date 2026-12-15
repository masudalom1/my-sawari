import express from "express";
import protect from "../middlewares/auth.middleware.js";
import requirePermission from "../middlewares/requirePermission.middleware.js";
import { PERMISSIONS } from "../config/rbacPermissions.js";
import { cacheResponse } from "../realtime/responseCache.js";
import { getAllExtensionRequests, getExtensionRequest, updateExtensionStatus } from "../controllers/extendBooking.controller.js";

const router = express.Router();
const extensionReadCache = cacheResponse({
  maxAgeMs: 15_000,
  topics: ["extensions", "bookings", "handovers", "vehicles", "users", "permissions"],
});
router.use(protect, requirePermission(PERMISSIONS.extensionRequests.view));
router.use((_req, res, next) => { res.set("Cache-Control", "private, no-store"); next(); });
router.get("/", extensionReadCache, getAllExtensionRequests);
router.get("/:id", extensionReadCache, getExtensionRequest);
router.patch("/:id/status", requirePermission(PERMISSIONS.extensionRequests.edit), updateExtensionStatus);
// Customer creation belongs to the customer application's authentication
// boundary; do not expose the supplied customer handler to employee tokens.
export default router;
