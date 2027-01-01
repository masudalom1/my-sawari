import express from "express";
import multer from "multer";
import rateLimit from "express-rate-limit";
import protect from "../middlewares/auth.middleware.js";
import requirePermission from "../middlewares/requirePermission.middleware.js";
import { PERMISSIONS } from "../config/rbacPermissions.js";
import ApiError from "../utils/ApiError.js";
import { MAX_FILE_BYTES } from "../integrations/messaging.js";
import { archiveConversation, getConversation, getConversations, getMessageFile, getMessages, getMessagingProviders, getTemplates, markConversation, resendMessage, sendFile, sendMessage, startConversation } from "../controllers/leadConversation.controller.js";
import { getConversationSync, beginConversationSync, cancelConversationSync } from "../controllers/leadConversation.controller.js";

const router = express.Router();
router.use(protect, requirePermission(PERMISSIONS.leads.view));
const perUser = (limit, message) => rateLimit({ windowMs: 60000, limit, keyGenerator: req => String(req.user._id), standardHeaders: true, legacyHeaders: false, message: { success: false, code: "SLOW_DOWN", message } });
const canSend = [requirePermission(PERMISSIONS.leads.edit), perUser(40, "Too many messages in one minute. Wait a moment and retry.")];
// Kept in memory only: the bytes are checked before anything is stored.
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_FILE_BYTES, files: 1, fields: 5, fieldSize: 8192, parts: 6 } }).single("file");
const receiveFile = (req, res, next) => upload(req, res, error => next(error?.code === "LIMIT_FILE_SIZE" ? new ApiError(400, "Files can be up to 16 MB.") : error ? new ApiError(400, "The file could not be read. Send one file at a time.") : undefined));

router.get("/", getConversations);
router.post("/", ...canSend, startConversation);
router.get("/providers", getMessagingProviders);
router.get("/sync/wati", getConversationSync);
router.post("/sync/wati", perUser(8, "Too many history synchronization requests. Retry shortly."), beginConversationSync);
router.post("/sync/wati/stop", perUser(8, "Too many history synchronization requests. Retry shortly."), cancelConversationSync);
router.post("/:id/sync/wati", perUser(12, "Too many history synchronization requests. Retry shortly."), beginConversationSync);
router.get("/messages/:messageId/file", getMessageFile);
router.post("/messages/:messageId/retry", ...canSend, resendMessage);
router.get("/:id", getConversation);
router.get("/:id/messages", getMessages);
router.post("/:id/messages", ...canSend, sendMessage);
router.post("/:id/files", ...canSend, receiveFile, sendFile);
router.get("/:id/templates", getTemplates);
router.post("/:id/read", markConversation);
router.post("/:id/archive", requirePermission(PERMISSIONS.leads.edit), archiveConversation);
export default router;
