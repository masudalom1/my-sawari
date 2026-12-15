import express from "express";
import protect from "../middlewares/auth.middleware.js"; 
import requirePermission from "../middlewares/requirePermission.middleware.js";
import { PERMISSIONS } from "../config/rbacPermissions.js";
import { getPaymentsHistory } from "../controllers/paymentHistory.js";
import { collectCashPayment, getCashCollectionPayments } from "../controllers/paymentHistory.controller.js";
import { getUpiVerification, verifyUpiPayment } from "../controllers/upiVerification.controller.js";
import { cacheResponse } from "../realtime/responseCache.js";
import { addDayKeys, dayStartIST, toDayKey } from "../utils/revenue.utils.js";

const msUntilIstMidnight = () =>
  Math.max(1000, dayStartIST(addDayKeys(toDayKey(new Date()), 1)).getTime() - Date.now());
const paymentReadTtl = () => Math.min(60_000, msUntilIstMidnight());
const paymentHistoryCache = cacheResponse({
  maxAgeMs: paymentReadTtl,
  topics: ["payments", "bookings", "permissions"],
});
const scopedCollectionReadCache = cacheResponse({
  maxAgeMs: paymentReadTtl,
  topics: ["payments", "users", "bookings", "permissions"],
});
const globalCollectionReadCache = cacheResponse({
  maxAgeMs: paymentReadTtl,
  cacheKey: (req) => JSON.stringify([req.user?.businessName, req.user?.role, req.originalUrl]),
  topics: ["payments", "staff", "permissions"],
});
const collectionReadCache = (req, res, next) =>
  (process.env.PAYMENTS_SCOPE_BY_COMPANY === "true"
    ? scopedCollectionReadCache
    : globalCollectionReadCache)(req, res, next);

const router = express.Router();

router.get("/", protect, requirePermission(PERMISSIONS.paymentsHistory.view), paymentHistoryCache, getPaymentsHistory);
router.get("/cash", protect, requirePermission(PERMISSIONS.pendingToCollect.view), collectionReadCache, getCashCollectionPayments);
router.post("/cash/:id/collect", protect, requirePermission(PERMISSIONS.pendingToCollect.collect), collectCashPayment);
router.get("/upi", protect, requirePermission(PERMISSIONS.verifyUpiCollections.view), collectionReadCache, getUpiVerification);
router.post("/upi/:id/verify", protect, requirePermission(PERMISSIONS.verifyUpiCollections.verify), verifyUpiPayment);

export default router;
