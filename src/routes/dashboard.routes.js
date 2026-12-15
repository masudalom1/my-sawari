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

// Reused only until the data changes (see realtime/responseCache.js).
// Time-dependent results ("on rent now", the live window) also expire after
// 30 s, the old polling interval; the rest after 5 min as a safety net.
const TIME_DEPENDENT_MS = 30_000;
const DATA_ONLY_MS = 5 * 60_000;
const tenantCacheKey = (req) => JSON.stringify([req.user?._id, req.user?.company?._id || req.user?.company, req.user?.businessName, req.user?.role, req.originalUrl]);
// These projections contain no employee fields. User balance/lock updates do
// not change them; authentication still runs afresh before every cache lookup.
const catalog = cacheResponse({ maxAgeMs: 15_000, cacheKey: tenantCacheKey, topics: ["vehicles", "permissions"] });
const maintenance = cacheResponse({ maxAgeMs: 30_000, cacheKey: tenantCacheKey, topics: ["maintenances", "vehicles", "permissions"] });
const untilChanged = cacheResponse({ maxAgeMs: DATA_ONLY_MS, cacheKey: tenantCacheKey });
// The two full-history imports (Home, Revenue) read only these collections. A
// write anywhere else (expenses, users, service tasks…) used to drop them too,
// so in busy hours they were almost never reused. Any write to a collection
// they read, from this API or the mobile backend (change stream), still does.
const bookingImport = cacheResponse({ maxAgeMs: DATA_ONLY_MS, cacheKey: tenantCacheKey, topics: ["bookings", "handovers", "vehicles", "permissions"] });
const paymentImport = cacheResponse({ maxAgeMs: DATA_ONLY_MS, cacheKey: tenantCacheKey, topics: ["payments", "vehicles", "permissions"] });
const timeDependent = cacheResponse({ maxAgeMs: TIME_DEPENDENT_MS, cacheKey: tenantCacheKey });
const timeline = cacheResponse({
  maxAgeMs: (req) =>
    req.query.scope === "range" ? DATA_ONLY_MS : TIME_DEPENDENT_MS,
  cacheKey: tenantCacheKey,
});
const revenueReport = cacheResponse({
  maxAgeMs: (req) => req.revenueReport.maxAgeMs,
  cacheKey: (req) => JSON.stringify([
    "revenue-report-v1",
    tenantCacheKey(req),
    req.revenueReport.scopeHash,
    req.revenueReport.params,
  ]),
  topics: ["vehicles", "bookings", "handovers", "payments", "maintenances", "users", "permissions"],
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
router.get("/revenue/report", protect, requirePermission(PERMISSIONS.revenue.view), requirePermission(PERMISSIONS.dashboard.view), revenueReportContext, revenueReport, getRevenueReport);
router.get("/revenue/vehicles", protect, requirePermission(PERMISSIONS.vehicleRevenue.view), getVehicleRevenue);
router.get("/bookingrevenue", protect, requirePermission(PERMISSIONS.revenue.view), getBookingDashboardRevenue);
router.get("/payments/booking", protect, requirePermission(PERMISSIONS.bookings.view), untilChanged, getBookingPayments);

export default router;
