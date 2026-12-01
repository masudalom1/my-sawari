import express from "express";
import protect from "../middlewares/auth.middleware.js";
import requirePermission from "../middlewares/requirePermission.middleware.js";
import { PERMISSIONS } from "../config/rbacPermissions.js";
import { vehicleReturnUpload } from "../middlewares/upload.middleware.js";
import { getReturnDetails, getServiceVehicles, getVehicleReturnsDashboard, markVehicleAvailable, receiveVehicle } from "../controllers/vehicleReturn.controller.js";

const router = express.Router();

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
router.get("/dashboard",readAccess(PERMISSIONS.dashboard.view),getVehicleReturnsDashboard);

// menu/service
router.get("/service",protect,requirePermission(PERMISSIONS.dashboard.view),getServiceVehicles);
router.put("/service/complete/:id",protect,requirePermission(PERMISSIONS.dashboard.edit),markVehicleAvailable);

export default router;
