import express from "express";
import rateLimit from "express-rate-limit";
import protect from "../middlewares/auth.middleware.js";
import hrRequest from "../middlewares/hrRequest.middleware.js";
import requirePermission, { requireAllPermissions } from "../middlewares/requirePermission.middleware.js";
import employeeUpload from "../middlewares/employeeUpload.middleware.js";
import { PERMISSIONS } from "../config/rbacPermissions.js";
import { HR_PERMISSION_KEYS } from "../../shared/hrPermissions.mjs";
import { admitEmployeeUpload, changeEmployeeStatus, createEmployee, getEmployee, getEmployeeFile, getEmployeeHistory, getEmployees, getEmployeeSummary, updateEmployee, uploadEmployeeFile } from "../controllers/employee.controller.js";
import asyncHandler from "../utils/asyncHandler.js";
import { employeeProfileData } from "../services/employeeProfileData.service.js";
import { readPayrollConfiguration, salaryPreview, writePayrollConfiguration } from "../services/payrollConfiguration.service.js";

const router = express.Router();
router.use((_req, res, next) => { res.set("Cache-Control", "private, no-store"); next(); });
router.use(protect, requirePermission(HR_PERMISSION_KEYS), hrRequest);
const uploads = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, keyGenerator: req => String(req.user._id), standardHeaders: true, legacyHeaders: false,
  message: { success: false, message: "Too many employee uploads; retry later" } });
router.get("/summary", requirePermission(PERMISSIONS.employees.view), getEmployeeSummary);
router.get("/", requirePermission(PERMISSIONS.employees.view), getEmployees);
router.post("/", requirePermission(PERMISSIONS.employees.create), createEmployee);
router.get("/:id/salary-structures", requirePermission(PERMISSIONS.compensation.view), asyncHandler(async (req, res) => res.json({ success: true, data: await readPayrollConfiguration(req, true) })));
router.get("/:id/salary-preview", requireAllPermissions(PERMISSIONS.compensation.view, PERMISSIONS.attendance.view), asyncHandler(async (req, res) => res.json({ success: true, data: await salaryPreview(req) })));
router.post("/:id/salary-structures", requireAllPermissions(PERMISSIONS.compensation.view, PERMISSIONS.compensation.create), asyncHandler(async (req, res) => res.json({ success: true, data: { operation: await writePayrollConfiguration(req, { salary: true }) } })));
router.patch("/:id/salary-structures/:salaryId", requireAllPermissions(PERMISSIONS.compensation.view, PERMISSIONS.compensation.create), asyncHandler(async (req, res) => res.json({ success: true, data: { operation: await writePayrollConfiguration(req, { salary: true, action: "update" }) } })));
for (const action of ["approve", "reject"]) router.post(`/:id/salary-structures/:salaryId/${action}`, requireAllPermissions(PERMISSIONS.compensation.view, PERMISSIONS.compensation.approve),
  asyncHandler(async (req, res) => res.json({ success: true, data: { operation: await writePayrollConfiguration(req, { salary: true, action }) } })));
router.get("/:id/history", requirePermission(PERMISSIONS.employeeAudit.view), getEmployeeHistory);
router.get("/:id/profile-data", asyncHandler(async (req, res) => res.json({ success: true, data: await employeeProfileData(req) })));
router.get("/:id/profile-image", requirePermission([PERMISSIONS.employees.view, PERMISSIONS.employees.edit]), getEmployeeFile(true));
router.post("/:id/profile-image", requirePermission(PERMISSIONS.employees.edit), uploads, admitEmployeeUpload(true), employeeUpload, uploadEmployeeFile(true));
router.get("/:id/documents/:documentId", requirePermission(PERMISSIONS.employeeDocuments.view), getEmployeeFile(false));
router.post("/:id/documents", requirePermission(PERMISSIONS.employeeDocuments.create), uploads, admitEmployeeUpload(false), employeeUpload, uploadEmployeeFile(false));
router.patch("/:id/status", requirePermission(PERMISSIONS.employees.deactivate), changeEmployeeStatus);
// A writer needs the basic record/version to edit or attach a document. This
// never grants directory, private-profile, salary, bank or document-download access.
router.get("/:id", requirePermission([PERMISSIONS.employees.view, PERMISSIONS.employees.edit, PERMISSIONS.employeeDocuments.create]), getEmployee);
router.patch("/:id", requirePermission(PERMISSIONS.employees.edit), updateEmployee);
export default router;
