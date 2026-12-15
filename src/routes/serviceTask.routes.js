import express from "express";
import protect from "../middlewares/auth.middleware.js";
import requirePermission from "../middlewares/requirePermission.middleware.js";
import { PERMISSIONS } from "../config/rbacPermissions.js";
import { cacheResponse } from "../realtime/responseCache.js";
import { getServiceTasks, getServiceTaskById, getTasksForBookings, getTeamMembers, assignServiceTask, startServiceTask, reachServiceTask, completeServiceTask } from "../controllers/serviceTaskController.js";

const router = express.Router();
const serviceReadCache = cacheResponse({
  maxAgeMs: 15_000,
  topics: ["serviceTasks", "bookings", "users", "permissions"],
});
router.use(protect, requirePermission(PERMISSIONS.pickupDrop.view));
router.use((_req, res, next) => { res.set("Cache-Control", "private, no-store"); next(); });
router.get("/", serviceReadCache, getServiceTasks);
router.get("/team-members", requirePermission(PERMISSIONS.pickupDrop.edit), getTeamMembers);
router.get("/by-bookings", serviceReadCache, getTasksForBookings);
router.get("/:id", getServiceTaskById);
router.patch("/:id/assign", requirePermission(PERMISSIONS.pickupDrop.edit), assignServiceTask);
router.patch("/:id/start", requirePermission(PERMISSIONS.pickupDrop.edit), startServiceTask);
router.patch("/:id/reach", requirePermission(PERMISSIONS.pickupDrop.edit), reachServiceTask);
router.patch("/:id/complete", requirePermission(PERMISSIONS.pickupDrop.edit), completeServiceTask);
// The supplied cancel/drop/bill/payment/refund handlers also change financial
// records. They are intentionally outside this task-management router.
export default router;
