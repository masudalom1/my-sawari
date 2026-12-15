import express from "express";
import protect from "../middlewares/auth.middleware.js";
import requirePermission from "../middlewares/requirePermission.middleware.js";
import { PERMISSIONS } from "../config/rbacPermissions.js";
import { vehicleReturnUpload } from "../middlewares/upload.middleware.js";
import { cacheResponse } from "../realtime/responseCache.js";
import { cacheResponsePreservingNoStore } from "../realtime/routeCacheHelpers.js";
import { getReturnDetails, getServiceVehicles, getVehicleReturnsDashboard, markVehicleAvailable, receiveVehicle } from "../controllers/vehicleReturn.controller.js";

const router = express.Router();
const returnReadCache = cacheResponsePreservingNoStore({
  maxAgeMs: 15_000,
  topics: ["returns", "handovers", "bookings", "vehicles", "payments", "users", "permissions"],
});
const serviceVehicleCache = cacheResponse({
  maxAgeMs: 15_000,
  topics: ["returns", "vehicles", "maintenances", "users", "permissions"],
});

router.use(protect);
// The website variant exposes only the whitelisted, read-only tracking DTO.
// Existing mobile reads retain their original permission requirements.
const trackingAccess = requirePermission(PERMISSIONS.vehicleReturns.view);
const readAccess = legacyKey => {
  const legacyAccess = requirePermission(legacyKey);
  return (req, res, next) => {
    if (req.query.view === "tracking") res.set("Cache-Control", "no-store");
    return (req.query.view === "tracking" ? trackingAccess : legacyAccess)(req, res, next);
  };
};

router.post("/receive/:handoverId",requirePermission(PERMISSIONS.bookings.edit),vehicleReturnUpload,receiveVehicle);
router.get("/details/:handoverId", readAccess(PERMISSIONS.bookings.view), getReturnDetails);
router.get("/dashboard",readAccess(PERMISSIONS.dashboard.view), returnReadCache, getVehicleReturnsDashboard);

// menu/service
router.get("/service",protect,requirePermission(PERMISSIONS.dashboard.view), serviceVehicleCache, getServiceVehicles);
router.put("/service/complete/:id",protect,requirePermission(PERMISSIONS.dashboard.edit),markVehicleAvailable);

export default router;
