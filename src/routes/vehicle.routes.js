import express from "express";
import upload from "../config/multer.js";
import {
  createVehicle,
  getAllVehicles,
  getFleetManagerVehicles,
  getSingleVehicle,
  updateVehicle,
  deleteVehicle,
  deactivateVehicle,
  getReactivationOptions,
  reactivateVehicle,
  updateVehicleStatus,
  getAvailableVehicles,
  getAll,
  createMaintenance,
  getMaintenances,
  getMaintenanceById,
  updateMaintenance,
  updateMaintenanceStatus,
  uploadMaintenanceImage,
} from "../controllers/vehicle.controller.js";

import protect from "../middlewares/auth.middleware.js";
import requirePermission from "../middlewares/requirePermission.middleware.js";
import { PERMISSIONS } from "../config/rbacPermissions.js";
import vehicleUpload from "../middlewares/vehicleUpload.js";
import { isActiveRentalRequest } from "../services/activeRental.service.js";

import { READ_POLICIES } from "../realtime/readPolicies.js";
import { cacheResponse } from "../realtime/responseCache.js";
const router = express.Router();
const fleetReadCache = cacheResponse(READ_POLICIES.fleet);
const maintenanceReadCache = cacheResponse(READ_POLICIES.maintenance);

router.use(protect);


router.post("/create", requirePermission(PERMISSIONS.dashboard.create), vehicleUpload.array("images", 5), createVehicle);

router.get("/fleet-manager", requirePermission(PERMISSIONS.vehicleManager.view), fleetReadCache, getFleetManagerVehicles);
router.get("/all", requirePermission(PERMISSIONS.dashboard.view), fleetReadCache, getAllVehicles);

// Showing Available car in handover screen
router.get("/available", (req, res, next) => requirePermission(
  isActiveRentalRequest(req)
    ? PERMISSIONS.activeRentals.view
    : [PERMISSIONS.bookings.view, PERMISSIONS.vehicleHandovers.create, PERMISSIONS.vehicleHandovers.edit],
)(req, res, next),
  (req, res, next) => isActiveRentalRequest(req) ? requirePermission(PERMISSIONS.activeRentals.edit)(req, res, next) : next(), getAvailableVehicles);
router.get("/getAll", protect, requirePermission(PERMISSIONS.dashboard.view), fleetReadCache, getAll);

// Maintenance 
router.post("/create-maintenance", requirePermission(PERMISSIONS.dashboard.create), createMaintenance);
router.post("/upload-maintenance-image",protect,requirePermission(PERMISSIONS.dashboard.edit),upload.single("image"),uploadMaintenanceImage,);
router.get("/list-maintenance", protect, requirePermission(PERMISSIONS.dashboard.view), maintenanceReadCache, getMaintenances);
router.get("/maintenance/:id", protect, requirePermission(PERMISSIONS.dashboard.view), maintenanceReadCache, getMaintenanceById);
router.patch("/maintenance/:id", protect, requirePermission(PERMISSIONS.dashboard.edit), updateMaintenance);
router.patch("/maintenance/:id/status", protect, requirePermission(PERMISSIONS.dashboard.edit), updateMaintenanceStatus);




// Fleet Manager Edit reads the saved vehicle, so Edit alone is enough to load it.
router.get("/:id", requirePermission([PERMISSIONS.dashboard.view, PERMISSIONS.dashboard.edit]), fleetReadCache, getSingleVehicle);

// Fleet Manager Edit. Photos are stored on Cloudinary, like Add Vehicle's.
router.put("/update/:id", requirePermission(PERMISSIONS.dashboard.edit), vehicleUpload.array("images", 5), updateVehicle);

// Fleet Manager Deactivate: unavailable for bookings from an effective date.
router.patch("/deactivate/:id", requirePermission(PERMISSIONS.dashboard.deactivate), deactivateVehicle);

// Fleet Manager Reactivate (same permission): eligibility and statuses, then the change.
router.get("/reactivation/:id", requirePermission(PERMISSIONS.dashboard.deactivate), getReactivationOptions);
router.patch("/reactivate/:id", requirePermission(PERMISSIONS.dashboard.deactivate), reactivateVehicle);

// NOT IN USED

router.patch("/status/:id", requirePermission(PERMISSIONS.dashboard.edit), updateVehicleStatus);

router.delete("/delete/:id", requirePermission(PERMISSIONS.dashboard.delete), deleteVehicle);

export default router;
