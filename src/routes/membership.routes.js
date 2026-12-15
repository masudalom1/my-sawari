import express from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import protect from "../middlewares/auth.middleware.js";
import requirePermission from "../middlewares/requirePermission.middleware.js";
import { PERMISSIONS } from "../config/rbacPermissions.js";
import { checkMembership, quoteMembershipDiscount } from "../controllers/membership.controller.js";
import {
  createMembershipSale,
  exportMembershipRecords,
  getMembershipRecord,
  getMembershipBookingRecords,
  getMembershipSummary,
  listMembershipRecords,
  lookupMembershipSaleCustomer,
  revokeMembershipRecord,
} from "../controllers/membershipManagement.controller.js";
import { READ_POLICIES } from "../realtime/readPolicies.js";
import { cacheResponsePreservingNoStore } from "../realtime/routeCacheHelpers.js";
import { trackWriteRequests } from "../realtime/changeFeed.js";

const router = express.Router();

// Membership status is personal data and must be checked fresh each time.
router.use((_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

// Runs after protect, so each staff account gets its own bucket. Stops the
// lookup being used to enumerate which mobile numbers are customers.
const membershipCheckLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user?._id?.toString() || ipKeyGenerator(req.ip),
  message: {
    success: false,
    message: "Too many membership checks. Please wait a few minutes and try again.",
  },
});

const staffLimiter = (max, windowMs, message) => rateLimit({
  windowMs,
  max,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user?._id?.toString() || ipKeyGenerator(req.ip),
  message: { success: false, message },
});
const saleCustomerLookupLimiter = staffLimiter(
  30,
  5 * 60 * 1000,
  "Too many customer lookups. Please wait a few minutes and try again.",
);
const membershipWriteLimiter = staffLimiter(
  30,
  15 * 60 * 1000,
  "Too many membership changes. Please wait a few minutes and try again.",
);

router.post(
  "/check",
  protect,
  requirePermission(PERMISSIONS.bookings.create),
  membershipCheckLimiter,
  checkMembership,
);
router.post(
  "/discount",
  protect,
  requirePermission(PERMISSIONS.bookings.create),
  membershipCheckLimiter,
  quoteMembershipDiscount,
);

// ---------- Memberships page (Payments) ----------
// Reads stay out of write tracking (this router is mounted before it in
// app.js). Sales and revokes opt in per route, so other dashboards refresh.
const canViewMemberships = requirePermission(PERMISSIONS.memberships.view);

const membershipCache = cacheResponsePreservingNoStore(READ_POLICIES.memberships);
const membershipSummaryCache = cacheResponsePreservingNoStore(READ_POLICIES.membershipSummary || READ_POLICIES.memberships);
router.get("/summary", protect, canViewMemberships, membershipSummaryCache, getMembershipSummary);
router.get(
  "/export",
  protect,
  canViewMemberships,
  requirePermission(PERMISSIONS.memberships.export),
  exportMembershipRecords,
);
router.get("/", protect, canViewMemberships, membershipCache, listMembershipRecords);
router.post(
  "/customer-lookup",
  protect,
  canViewMemberships,
  requirePermission(PERMISSIONS.memberships.create),
  saleCustomerLookupLimiter,
  lookupMembershipSaleCustomer,
);
router.post(
  "/",
  protect,
  canViewMemberships,
  requirePermission(PERMISSIONS.memberships.create),
  membershipWriteLimiter,
  trackWriteRequests,
  createMembershipSale,
);
router.post(
  "/:id/revoke",
  protect,
  canViewMemberships,
  requirePermission(PERMISSIONS.memberships.revoke),
  membershipWriteLimiter,
  trackWriteRequests,
  revokeMembershipRecord,
);
router.get("/:id/bookings", protect, canViewMemberships, membershipCache, getMembershipBookingRecords);
router.get("/:id", protect, canViewMemberships, membershipCache, getMembershipRecord);

export default router;
