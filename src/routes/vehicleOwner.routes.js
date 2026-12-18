import express from "express";
import protect from "../middlewares/auth.middleware.js";
import requirePermission, { requireAllPermissions } from "../middlewares/requirePermission.middleware.js";
import { PERMISSIONS } from "../config/rbacPermissions.js";
import { listVehicleOwners, getVehicleOwnerSummary, getVehicleOwner, createVehicleOwner, updateVehicleOwner,
  getVehicleOwnerOptions, vehicleOwnerErrorHandler } from "../controllers/vehicleOwner.controller.js";

const router = express.Router();
router.use((_req, res, next) => { res.set("Cache-Control", "private, no-store"); next(); });
router.use(protect);

// Static routes must precede /:id. No Redis dependency or financial side effects.
router.get("/summary", requirePermission(PERMISSIONS.vehicleOwners.view), getVehicleOwnerSummary);
router.get("/vehicle-options", requirePermission(PERMISSIONS.vehicleOwners.view), getVehicleOwnerOptions);
router.get("/", requirePermission(PERMISSIONS.vehicleOwners.view), listVehicleOwners);
router.get("/:id", requirePermission(PERMISSIONS.vehicleOwners.view), getVehicleOwner);
router.post("/", requireAllPermissions(PERMISSIONS.vehicleOwners.view, PERMISSIONS.vehicleOwners.create), createVehicleOwner);
router.patch("/:id", requireAllPermissions(PERMISSIONS.vehicleOwners.view, PERMISSIONS.vehicleOwners.edit), updateVehicleOwner);
router.use(vehicleOwnerErrorHandler);

export default router;
