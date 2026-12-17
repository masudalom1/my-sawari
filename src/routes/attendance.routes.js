import express from "express";
import rateLimit from "express-rate-limit";
import protect from "../middlewares/auth.middleware.js";
import hrRequest from "../middlewares/hrRequest.middleware.js";
import requirePermission from "../middlewares/requirePermission.middleware.js";
import { PERMISSIONS as P } from "../config/rbacPermissions.js";
import asyncHandler from "../utils/asyncHandler.js";
import { readAttendance, writeAttendance, attendanceHistory } from "../services/attendance.service.js";

const router = express.Router();
router.use(protect, requirePermission(P.attendance.view), hrRequest);
const writes = rateLimit({ windowMs: 60000, limit: 60, keyGenerator: req => String(req.user._id), standardHeaders: true, legacyHeaders: false, message: { success: false, message: "Too many attendance changes; retry shortly" } });
router.get("/", asyncHandler(async (req, res) => res.json({ success: true, data: await readAttendance(req) })));
router.get("/summary", asyncHandler(async (req, res) => res.json({ success: true, data: await readAttendance(req, true) })));
router.post("/mark", requirePermission(P.attendance.edit), writes, asyncHandler(async (req, res) => res.json({ success: true, data: { operation: await writeAttendance(req) } })));
router.post("/approve", requirePermission(P.attendance.approve), writes, asyncHandler(async (req, res) => res.json({ success: true, data: { operation: await writeAttendance(req, { approve: true }) } })));
router.get("/:id/history", requirePermission(P.employeeAudit.view), asyncHandler(async (req, res) => res.json({ success: true, data: await attendanceHistory(req) })));
export default router;
