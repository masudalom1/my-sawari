import express from "express";

import protect from "../middlewares/auth.middleware.js";
import requirePermission from "../middlewares/requirePermission.middleware.js";
import { PERMISSIONS } from "../config/rbacPermissions.js";
import { getCancelledBookings } from "../controllers/cancelledBookings.controller.js";
import { READ_POLICIES } from "../realtime/readPolicies.js";
import { cacheResponse } from "../realtime/responseCache.js";
import {
  getBookingById,
  getBookingVehicles,
  getBookingDetails,
  getDrivers,
  assignDriver,
  assignDriverHandover,
} from "../controllers/bookingController.js";

const router = express.Router();
router.get("/cancelled", protect, requirePermission(PERMISSIONS.bookings.view), cacheResponse(READ_POLICIES.cancelledBookings), getCancelledBookings);
router.get("/vehicles", protect, requirePermission(PERMISSIONS.bookings.create), cacheResponse(READ_POLICIES.vehicleCatalog), getBookingVehicles);

router.get("/drivers", protect, requirePermission(PERMISSIONS.bookings.view), getDrivers);

router.put("/:id/assign-driver", protect, requirePermission(PERMISSIONS.bookings.edit), assignDriver);
router.put("/:id/assign-driver-handover", protect, requirePermission(PERMISSIONS.bookings.edit), assignDriverHandover);

router.get("/:id/details", protect, requirePermission(PERMISSIONS.bookings.view), getBookingDetails);

router.get("/:id", protect, requirePermission(PERMISSIONS.bookings.view), getBookingById);

export default router;
