import express from "express";
import rateLimit from "express-rate-limit";
import { cacheResponse } from "../realtime/responseCache.js";
import protect from "../middlewares/auth.middleware.js";
import requirePermission from "../middlewares/requirePermission.middleware.js";
import { PERMISSIONS } from "../config/rbacPermissions.js";
import {
  getManagedLeads, getManagedLead, getLeadManagementOptions, getManagedLeadStats, getLeadSalesExecutives,
  createManagedLead, updateManagedLead, addManagedFollowup, ingestManagedLead, markManagedLeadContacted,
  getLeadNotifications, markLeadNotificationsRead, exportManagedLeads, deleteManagedLead,
} from "../controllers/leadManagement.controller.js";

import {
  cancelBooking,
  checkLeadByMobile,
  createBookings,
  createLead,
  createLeadBooking,
  getBookingDetails,
  getBookingsDashboard,
  getAppInstalls,
  getAppUserDetail,
  getBookingCancellationDetails,
  getLeadBookingDetails,
  getLeadBookings,
  getLeadById,
  getLeadDashboardStats,
  getLeadHistory,
  getLeads,
  updateBooking,
  updateLead,
} from "../controllers/lead.controller.js";
import leadConversationRoutes from "./leadConversation.routes.js";
import { getLeadActivity } from "../controllers/leadConversation.controller.js";
import { createLeadActivity, getLeadActivities } from "../controllers/leadActivity.controller.js";
import { getUserInterestAnalytics } from "../controllers/userInterestAnalytics.controller.js";
import {
  createAbTest,
  getAbTests,
  getCustomerGlobalActivity,
  getCustomerIntelligenceDirectory,
  getCustomerIntelligenceSuite,
  getCustomerSingleIntelligence,
  triggerIntelligenceCampaign,
  updateAbTest,
} from "../controllers/customerIntelligence.controller.js";
import {
  getCustomerInterestLeadHistory,
  getInterestLeadTeam,
  getSmartLeadInsights,
  updateCustomerInterestLead,
} from "../controllers/smartLeads.controller.js";

const router = express.Router();

// Static management routes must precede the existing /:id booking/mobile routes.
const leadRead = [protect, requirePermission(PERMISSIONS.leads.view)];
router.use("/manage", (req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
router.use("/manage/conversations", leadConversationRoutes);
router.get("/manage/options", ...leadRead, getLeadManagementOptions);
router.get("/manage/stats", ...leadRead, getManagedLeadStats);
router.get("/manage/sales-executives", ...leadRead, getLeadSalesExecutives);
router.get("/manage/notifications", ...leadRead, getLeadNotifications);
router.post("/manage/notifications/read", ...leadRead, markLeadNotificationsRead);
router.get("/manage/export", ...leadRead, requirePermission(PERMISSIONS.leads.export),
  rateLimit({ windowMs: 60000, limit: 10, keyGenerator: req => String(req.user._id), standardHeaders: true, legacyHeaders: false,
    message: { success: false, message: "Too many exports. Retry in a minute." } }), exportManagedLeads);
router.get("/manage", ...leadRead, getManagedLeads);
router.post("/manage", ...leadRead, requirePermission(PERMISSIONS.leads.create), createManagedLead);
router.post("/manage/ingest", ...leadRead, requirePermission(PERMISSIONS.leads.create), ingestManagedLead);
router.get("/manage/:id", ...leadRead, getManagedLead);
router.get("/manage/:id/activity", ...leadRead, getLeadActivity);
router.put("/manage/:id", ...leadRead, requirePermission(PERMISSIONS.leads.edit), updateManagedLead);
router.patch("/manage/:id", ...leadRead, requirePermission(PERMISSIONS.leads.edit), updateManagedLead);
router.delete("/manage/:id", ...leadRead, requirePermission(PERMISSIONS.leads.delete), deleteManagedLead);
router.post("/manage/:id/followups", ...leadRead, requirePermission(PERMISSIONS.leads.edit), addManagedFollowup);
router.post("/manage/:id/contacted", ...leadRead, requirePermission(PERMISSIONS.leads.edit), markManagedLeadContacted);

const appUsersReadCache = cacheResponse({
  maxAgeMs: 20_000,
  topics: ["memberships", "bookings", "handovers", "vehicles", "staff", "users", "permissions"],
});
router.get("/dashboard", protect, requirePermission(PERMISSIONS.bookings.view), getLeadDashboardStats);
router.get("/booking", protect, requirePermission(PERMISSIONS.bookings.view), getBookingsDashboard);
router.get("/", protect, requirePermission(PERMISSIONS.bookings.view), getLeads);
router.post("/", protect, requirePermission(PERMISSIONS.bookings.create), createLead);
router.get("/app-installs/analytics", protect, requirePermission(PERMISSIONS.appUsers.view), appUsersReadCache, getUserInterestAnalytics);
router.get("/app-installs/intelligence", protect, requirePermission(PERMISSIONS.appUsers.view), appUsersReadCache, getCustomerIntelligenceSuite);
router.get("/app-installs/intelligence/directory", protect, requirePermission(PERMISSIONS.appUsers.view), appUsersReadCache, getCustomerIntelligenceDirectory);
router.get("/app-installs/intelligence/activity", protect, requirePermission(PERMISSIONS.appUsers.view), appUsersReadCache, getCustomerGlobalActivity);
router.post(
  "/app-installs/intelligence/campaigns",
  protect,
  requirePermission(PERMISSIONS.appUsers.view),
  requirePermission(PERMISSIONS.bookings.edit),
  triggerIntelligenceCampaign,
);
router.get("/app-installs/intelligence/ab-tests", protect, requirePermission(PERMISSIONS.appUsers.view), getAbTests);
router.post(
  "/app-installs/intelligence/ab-tests",
  protect,
  requirePermission(PERMISSIONS.appUsers.view),
  requirePermission(PERMISSIONS.bookings.edit),
  createAbTest,
);
router.patch(
  "/app-installs/intelligence/ab-tests/:id",
  protect,
  requirePermission(PERMISSIONS.appUsers.view),
  requirePermission(PERMISSIONS.bookings.edit),
  updateAbTest,
);
router.get("/app-installs/:id/intelligence", protect, requirePermission(PERMISSIONS.appUsers.view), getCustomerSingleIntelligence);
router.get(
  "/app-installs/smart-insights",
  protect,
  requirePermission(PERMISSIONS.appUsers.view),
  requirePermission(PERMISSIONS.bookings.view),
  appUsersReadCache,
  getSmartLeadInsights,
);
router.get(
  "/app-installs/interest-leads/team",
  protect,
  requirePermission(PERMISSIONS.appUsers.view),
  requirePermission(PERMISSIONS.bookings.edit),
  appUsersReadCache,
  getInterestLeadTeam,
);
router.get("/app-installs", protect, requirePermission(PERMISSIONS.appUsers.view), appUsersReadCache, getAppInstalls);
router.get(
  "/app-installs/:id/interest-lead",
  protect,
  requirePermission(PERMISSIONS.appUsers.view),
  requirePermission(PERMISSIONS.bookings.view),
  getCustomerInterestLeadHistory,
);
router.patch(
  "/app-installs/:id/interest-lead",
  protect,
  requirePermission(PERMISSIONS.appUsers.view),
  requirePermission(PERMISSIONS.bookings.edit),
  updateCustomerInterestLead,
);
router.get("/app-installs/:id", protect, requirePermission(PERMISSIONS.appUsers.view), getAppUserDetail);
router.get("/:id", protect, requirePermission(PERMISSIONS.bookings.view), getLeadById);
router.get(
  "/:id/cancellation-details",
  protect,
  requirePermission(PERMISSIONS.bookings.cancel),
  getBookingCancellationDetails,
);
router.put("/:id", protect, requirePermission(PERMISSIONS.bookings.edit), updateLead);

router.get("/:id/history", protect, requirePermission(PERMISSIONS.bookings.view), getLeadHistory);

router.post("/:id/activity", protect, requirePermission(PERMISSIONS.bookings.edit), createLeadActivity);
router.get("/:id/activity", protect, requirePermission(PERMISSIONS.bookings.view), getLeadActivities);

router.get("/check/:mobile",protect,requirePermission(PERMISSIONS.bookings.create),checkLeadByMobile);

router.put("/:id/create-booking",protect,requirePermission(PERMISSIONS.bookings.create),createLeadBooking);
router.get("/:id/create-booking",protect,requirePermission(PERMISSIONS.bookings.view),getLeadBookingDetails);
router.get("/:id/bookings",protect,requirePermission(PERMISSIONS.bookings.view),getLeadBookings);
router.post("/create",protect,requirePermission(PERMISSIONS.bookings.create),createBookings);
router.get("/booking-details/:id", protect, requirePermission([PERMISSIONS.bookings.view, PERMISSIONS.vehicleHandovers.create, PERMISSIONS.vehicleHandovers.edit]), getBookingDetails);
router.put("/booking-update/:id", protect, requirePermission(PERMISSIONS.bookings.edit), updateBooking);
router.put("/:id/cancel", protect, requirePermission(PERMISSIONS.bookings.cancel), cancelBooking);

export default router;
