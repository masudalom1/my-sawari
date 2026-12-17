import express from "express";

import protect from "../middlewares/auth.middleware.js";
import requirePermission from "../middlewares/requirePermission.middleware.js";
import { PERMISSIONS } from "../config/rbacPermissions.js";
import {
  createMaintenance,
  getBookingDashboardRevenue,
  getBookingPayments,
  getBookingsForImport,
  getDashboardStats,
  getMaintenances,
  getPaymentsForImport,
  getTimelineBookings,
  getTimelineMaintenances,
  getVehicleRevenue,
  getVehiclesForImport,
} from "../controllers/dashboard.controller.js";
import {
  getRevenueReport,
  revenueReportContext,
} from "../controllers/revenueReport.controller.js";
import { cacheResponse } from "../realtime/responseCache.js";
import { READ_POLICIES, vehicleRevenuePolicy } from "../realtime/readPolicies.js";

// Reused only until the data changes (see realtime/responseCache.js).
// Time-dependent results ("on rent now", the live window) also expire after
// 30 s, the old polling interval; the rest after 5 min as a safety net.
const TIME_DEPENDENT_MS = 30_000;
const DATA_ONLY_MS = 5 * 60_000;
const tenantCacheKey = (req) => JSON.stringify([req.user?._id, req.user?.company?._id || req.user?.company, req.user?.businessName, req.user?.role, req.originalUrl]);
// These projections contain no employee fields. User balance/lock updates do
// not change them; authentication still runs afresh before every cache lookup.
const sharedTenantCacheKey = (req) => JSON.stringify([req.user?.company?._id || req.user?.company, req.user?.businessName, req.user?.role, req.originalUrl]);
const catalog = cacheResponse({ maxAgeMs: 15_000, cacheKey: sharedTenantCacheKey, topics: ["vehicles", "permissions"] });
const maintenance = cacheResponse({ maxAgeMs: 30_000, cacheKey: sharedTenantCacheKey, topics: ["maintenances", "vehicles", "permissions"] });
const untilChanged = cacheResponse({
  maxAgeMs: DATA_ONLY_MS,
  cacheKey: sharedTenantCacheKey,
  topics: ["bookings", "handovers", "returns", "payments", "staff", "permissions"],
});
// The two full-history imports (Home, Revenue) read only these collections. A
// write anywhere else (expenses, users, service tasks…) used to drop them too,
// so in busy hours they were almost never reused. Any write to a collection
// they read, from this API or the mobile backend (change stream), still does.
const bookingImport = cacheResponse({
  maxAgeMs: DATA_ONLY_MS,
  cacheKey: sharedTenantCacheKey,
  topics: ["bookings", "handovers", "returns", "vehicles", "permissions"],
});
const paymentImport = cacheResponse({ maxAgeMs: DATA_ONLY_MS, cacheKey: tenantCacheKey, topics: ["payments", "vehicles", "permissions"] });
const timeDependent = cacheResponse({
  maxAgeMs: TIME_DEPENDENT_MS,
  cacheKey: sharedTenantCacheKey,
  topics: ["vehicles", "bookings", "handovers", "returns", "maintenances", "permissions"],
});
const timeline = cacheResponse({
  maxAgeMs: (req) =>
    req.query.scope === "availability"
      ? 0
      : req.query.scope === "range" || req.query.scope === "customers"
        ? DATA_ONLY_MS
        : TIME_DEPENDENT_MS,
  cacheKey: sharedTenantCacheKey,
  topics: ["bookings", "handovers", "returns", "vehicles", "permissions"],
});
const bookingRevenue = cacheResponse({
  maxAgeMs: READ_POLICIES.bookingRevenue.maxAgeMs,
  cacheKey: tenantCacheKey,
  topics: ["payments", "bookings", "handovers", "returns", "permissions"],
});
const vehicleRevenue = cacheResponse({
  maxAgeMs: (req) => vehicleRevenuePolicy(req).maxAgeMs,
  cacheKey: sharedTenantCacheKey,
  topics: ["vehicles", "payments", "bookings", "handovers", "returns", "maintenances", "permissions"],
});
const revenueReportCache = cacheResponse({
  maxAgeMs: (req) => req.revenueReport?.maxAgeMs,
  cacheKey: (req) =>
    JSON.stringify([
      req.revenueReport?.scopeHash,
      req.user?.businessName,
      req.user?.role,
      req.revenueReport?.params,
    ]),
  topics: ["vehicles", "bookings", "handovers", "returns", "payments", "maintenances", "permissions"],
});


const router = express.Router();
router.use((_req, res, next) => { res.set("Cache-Control", "private, no-store"); next(); });

router.get("/import", protect, requirePermission(PERMISSIONS.dashboard.view), catalog, getVehiclesForImport);
router.get("/bookings/import", protect, requirePermission(PERMISSIONS.dashboard.view), bookingImport, getBookingsForImport);
router.get("/bookings/timeline", protect, requirePermission(PERMISSIONS.dashboard.view), timeline, getTimelineBookings); // fast: live / range
router.get("/payments/import", protect, requirePermission(PERMISSIONS.revenue.view), paymentImport, getPaymentsForImport);
router.post("/maintenance", protect, requirePermission(PERMISSIONS.dashboard.create), createMaintenance);
router.get("/maintenance", protect, requirePermission(PERMISSIONS.dashboard.view), getMaintenances);
router.get("/maintenance/timeline", protect, requirePermission(PERMISSIONS.dashboard.view), maintenance, getTimelineMaintenances); // fast: no populate
router.get("/stats", protect, requirePermission(PERMISSIONS.dashboard.view), timeDependent, getDashboardStats);
// The compact report combines the same fleet and payment data as the legacy
// Revenue imports. Enforce both permissions before preparing or reusing it.
router.get("/revenue/report", protect, requirePermission(PERMISSIONS.revenue.view), requirePermission(PERMISSIONS.dashboard.view), revenueReportContext, revenueReportCache, getRevenueReport);
router.get("/revenue/vehicles", protect, requirePermission(PERMISSIONS.vehicleRevenue.view), vehicleRevenue, getVehicleRevenue);
router.get("/bookingrevenue", protect, requirePermission(PERMISSIONS.revenue.view), bookingRevenue, getBookingDashboardRevenue);
router.get("/payments/booking", protect, requirePermission(PERMISSIONS.bookings.view), untilChanged, getBookingPayments);

export default router;
