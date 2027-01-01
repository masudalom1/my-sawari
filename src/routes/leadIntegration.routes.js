import express from "express";
import rateLimit from "express-rate-limit";
import protect from "../middlewares/auth.middleware.js";
import requirePermission from "../middlewares/requirePermission.middleware.js";
import restrictTo from "../middlewares/restrictTo.middleware.js";
import { PERMISSIONS } from "../config/rbacPermissions.js";
import asyncHandler from "../utils/asyncHandler.js";
import { isLeadWebhookRequest } from "../integrations/config.js";
import { testWatiOperation } from "../controllers/leadIntegration.controller.js";
import { leadIntegrationStatus, leadIntegrationAdminStatus, testLeadIntegrationConnection, leadIntegrationReviews, resolveLeadIntegrationReview, syncProviderLeads, syncAllWatiLeads, syncNewLeads, startLeadHistorySync, leadHistorySyncStatus, stopLeadHistorySync, requireLeadReceiver, receiveLeadWebhook } from "../controllers/leadIntegration.controller.js";

const router = express.Router();
router.use((req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
// Match the existing Settings console's protected SUPER_ADMIN policy.
const adminStatusAccess = [protect, restrictTo("SUPER_ADMIN"), requirePermission(PERMISSIONS.settings.view), requirePermission(PERMISSIONS.leads.view)];
router.get("/admin/status", ...adminStatusAccess, asyncHandler(leadIntegrationAdminStatus));
router.post("/admin/wati/test/:operation", ...adminStatusAccess,
  rateLimit({ windowMs: 60000, limit: 8, keyGenerator: req => String(req.user._id), standardHeaders: true, legacyHeaders: false,
    message: { success: false, message: "Too many read-only connection checks. Retry later." } }), asyncHandler(testWatiOperation));
router.post("/admin/:provider/test-connection", ...adminStatusAccess,
  rateLimit({ windowMs: 60000, limit: 8, keyGenerator: req => String(req.user._id), standardHeaders: true, legacyHeaders: false,
    message: { success: false, message: "Too many connection checks. Retry later." } }), asyncHandler(testLeadIntegrationConnection));
router.get("/status", protect, requirePermission(PERMISSIONS.leads.view), requirePermission(PERMISSIONS.leads.create), requirePermission(PERMISSIONS.leads.sync), asyncHandler(leadIntegrationStatus));
router.get("/reviews", protect, requirePermission(PERMISSIONS.leads.view), requirePermission(PERMISSIONS.leads.create), requirePermission(PERMISSIONS.leads.sync), asyncHandler(leadIntegrationReviews));
router.post("/reviews/:id/resolve", protect, requirePermission(PERMISSIONS.leads.view), requirePermission(PERMISSIONS.leads.create), requirePermission(PERMISSIONS.leads.sync),
  requirePermission(PERMISSIONS.leads.edit), asyncHandler(resolveLeadIntegrationReview));
router.post("/sync/new", protect, requirePermission(PERMISSIONS.leads.view), requirePermission(PERMISSIONS.leads.create), requirePermission(PERMISSIONS.leads.sync),
  rateLimit({ windowMs: 60000, limit: 30, keyGenerator: req => String(req.user._id), standardHeaders: true, legacyHeaders: false,
    message: { success: false, message: "Too many sync requests. Retry later." } }), asyncHandler(syncNewLeads));
const syncAccess = [protect, requirePermission(PERMISSIONS.leads.view), requirePermission(PERMISSIONS.leads.create), requirePermission(PERMISSIONS.leads.sync)];
const historyLimit = rateLimit({ windowMs: 60000, limit: 30, keyGenerator: req => String(req.user._id), standardHeaders: true, legacyHeaders: false,
  message: { success: false, message: "Too many sync requests. Retry later." } });
router.get("/sync/history", ...syncAccess, asyncHandler(leadHistorySyncStatus));
router.post("/sync/history", ...syncAccess, historyLimit, asyncHandler(startLeadHistorySync));
router.post("/sync/history/stop", ...syncAccess, historyLimit, asyncHandler(stopLeadHistorySync));
router.post("/sync/wati/all", protect, requirePermission(PERMISSIONS.leads.view), requirePermission(PERMISSIONS.leads.create), requirePermission(PERMISSIONS.leads.sync),
  rateLimit({ windowMs: 60000, limit: 60, keyGenerator: req => String(req.user._id), standardHeaders: true, legacyHeaders: false,
    message: { success: false, message: "Too many sync requests. Retry later." } }), asyncHandler(syncAllWatiLeads));
router.post("/sync/:provider", protect, requirePermission(PERMISSIONS.leads.view), requirePermission(PERMISSIONS.leads.create), requirePermission(PERMISSIONS.leads.sync),
  rateLimit({ windowMs: 60000, limit: 60, keyGenerator: req => String(req.user._id), standardHeaders: true, legacyHeaders: false,
    message: { success: false, message: "Too many sync requests. Retry later." } }), asyncHandler(syncProviderLeads));
router.use("/webhooks", rateLimit({
  windowMs: 60000, limit: 300, standardHeaders: true, legacyHeaders: false,
  message: { success: false, message: "Too many webhook requests. Retry later." },
}), (req, res, next) => {
  if (!["GET", "POST"].includes(req.method)) return res.status(405).json({ success: false, message: "Method not allowed." });
  next();
});
// Only provider callbacks bypass JWT. Their own authentication runs before any
// database write. Meta's HMAC is verified over the exact, uninflated raw bytes.
router.get("/webhooks/:provider", requireLeadReceiver, asyncHandler(receiveLeadWebhook));
router.post("/webhooks/:provider", requireLeadReceiver,
  express.raw({ type: ["application/json", "application/x-www-form-urlencoded"], limit: "1mb", inflate: false }),
  asyncHandler(receiveLeadWebhook));
router.use("/webhooks", (req, res) => res.status(404).json({ success: false, message: "Webhook endpoint not found." }));
router.use((error, req, res, next) => {
  if (!isLeadWebhookRequest(req)) {
    const code = Number(error.statusCode || error.status);
    const status = [400, 401, 403, 404, 409, 429, 502, 503].includes(code) ? code : 500;
    return res.status(status).json({ success: false, message: status < 500 && typeof error.message === "string" ? error.message
      : status === 502 ? "Provider history could not be read. Check the configuration and retry."
      : status === 503 ? "Lead integration is not ready. Retry later." : "Unable to complete the integration request." });
  }
  const code = Number(error.statusCode || error.status);
  const status = [400, 401, 403, 404, 405, 413, 415, 429, 503].includes(code) ? code : 500;
  const messages = { 400: "Invalid webhook payload.", 401: "Webhook authentication failed.",
    403: "Webhook account does not match the configured account.", 404: "Webhook endpoint not found.",
    405: "Method not allowed.", 413: "Webhook payload is too large.", 415: "Unsupported webhook content type.",
    429: "Too many webhook requests. Retry later.", 503: "Lead integration is not ready. Retry later.",
    500: "Unable to accept the webhook. Retry later." };
  // Parser, ODM and authentication errors can contain payload values or URLs.
  // Never pass their messages/stacks into logs or HTTP responses.
  res.status(status).json({ success: false, message: messages[status] });
});
export default router;
