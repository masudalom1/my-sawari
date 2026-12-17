import express from "express";
import rateLimit from "express-rate-limit";
import protect from "../middlewares/auth.middleware.js";
import hrRequest from "../middlewares/hrRequest.middleware.js";
import requirePermission, { requireAllPermissions } from "../middlewares/requirePermission.middleware.js";
import { PERMISSIONS as P } from "../config/rbacPermissions.js";
import asyncHandler from "../utils/asyncHandler.js";
import { readPayrollConfiguration, writePayrollConfiguration } from "../services/payrollConfiguration.service.js";

const router = express.Router();
router.use(protect, requirePermission(P.payrollSettings.view), hrRequest);
const writes = rateLimit({ windowMs: 60000, limit: 30, keyGenerator: req => String(req.user._id), standardHeaders: true, legacyHeaders: false });
router.get("/", asyncHandler(async (req, res) => res.json({ success: true, data: await readPayrollConfiguration(req) })));
router.post("/", requirePermission(P.payrollSettings.edit), writes, asyncHandler(async (req, res) => res.json({ success: true, data: { operation: await writePayrollConfiguration(req) } })));
router.patch("/:settingsId", requirePermission(P.payrollSettings.edit), writes, asyncHandler(async (req, res) => res.json({ success: true, data: { operation: await writePayrollConfiguration(req, { action: "update" }) } })));
for (const action of ["approve", "reject"]) router.post(`/:settingsId/${action}`, requireAllPermissions(P.payrollSettings.edit, P.payroll.approve), writes,
  asyncHandler(async (req, res) => res.json({ success: true, data: { operation: await writePayrollConfiguration(req, { action }) } })));
export default router;
