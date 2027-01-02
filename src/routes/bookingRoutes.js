import express from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { searchBookingCustomer, getBookingCustomer } from "../controllers/bookingCustomerLookup.controller.js";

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
  verifyHandoverOtp,
  bypassHandoverOtp,
  getHandoverOtpStatus,
} from "../controllers/bookingController.js";

const router = express.Router();
router.use("/customers", (_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
const customerLookupLimiter = rateLimit({
  windowMs: 60_000, max: 60, standardHeaders: true, legacyHeaders: false,
  keyGenerator: req => req.user?._id?.toString() || ipKeyGenerator(req.ip),
  message: { success: false, message: "Too many customer lookups. Please wait a minute and try again." },
});
router.get("/customers/search", protect, requirePermission(PERMISSIONS.bookings.create), customerLookupLimiter, searchBookingCustomer);
router.get("/customers/:source/:id", protect, requirePermission(PERMISSIONS.bookings.create), customerLookupLimiter, getBookingCustomer);
router.get("/cancelled", protect, requirePermission(PERMISSIONS.bookings.view), cacheResponse(READ_POLICIES.cancelledBookings), getCancelledBookings);
router.get("/vehicles", protect, requirePermission(PERMISSIONS.bookings.create), cacheResponse(READ_POLICIES.vehicleCatalog), getBookingVehicles);

router.get("/drivers", protect, requirePermission(PERMISSIONS.bookings.view), getDrivers);

router.post("/:id/verify-handover-otp", protect, requirePermission([PERMISSIONS.bookings.create, PERMISSIONS.bookings.edit, PERMISSIONS.vehicleHandovers.create, PERMISSIONS.vehicleHandovers.edit]), verifyHandoverOtp);
router.post("/:id/bypass-handover-otp", protect, requirePermission([PERMISSIONS.bookings.create, PERMISSIONS.bookings.edit, PERMISSIONS.vehicleHandovers.create, PERMISSIONS.vehicleHandovers.edit]), bypassHandoverOtp);
router.get("/:id/handover-otp-status", protect, requirePermission([PERMISSIONS.bookings.view, PERMISSIONS.vehicleHandovers.create, PERMISSIONS.vehicleHandovers.edit]), getHandoverOtpStatus);

router.put("/:id/assign-driver", protect, requirePermission(PERMISSIONS.bookings.edit), assignDriver);
router.put("/:id/assign-driver-handover", protect, requirePermission(PERMISSIONS.bookings.edit), assignDriverHandover);

router.get("/:id/details", protect, requirePermission([PERMISSIONS.bookings.view, PERMISSIONS.vehicleHandovers.create, PERMISSIONS.vehicleHandovers.edit]), getBookingDetails);

router.get("/:id", protect, requirePermission(PERMISSIONS.bookings.view), getBookingById);

export default router;
