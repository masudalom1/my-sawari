import express from "express";
import protect from "../middlewares/auth.middleware.js";
import hrRequest from "../middlewares/hrRequest.middleware.js";
import requirePermission from "../middlewares/requirePermission.middleware.js";
import { HR_PERMISSION_KEYS, HR_MODULE_DEFINITIONS } from "../../shared/hrPermissions.mjs";
import { PAYROLL_CONFIGURATION_VERSION, PAYROLL_CONFIGURATION_REQUIREMENTS, payrollConfigurationReadiness } from "../../shared/payrollConfiguration.mjs";
import Settings from "../models/employeePayrollSettings.model.js";
import { hrFilter } from "../services/hrAccess.service.js";
import { companyAttendanceDate } from "../../shared/attendanceCalculations.mjs";
import { hrConstraintReadiness } from "../services/hrConstraints.service.js";
import { readHrOperation } from "../services/hrOperation.service.js";
import { resolveRequestPermissions } from "../services/permissionResolver.js";
import asyncHandler from "../utils/asyncHandler.js";
import ApiError from "../utils/ApiError.js";

const router = express.Router();
router.use(protect, requirePermission(HR_PERMISSION_KEYS), hrRequest); // Intentionally ANY HR grant.
router.get("/context", asyncHandler(async (req, res) => {
  if (Object.keys(req.query).length) throw new ApiError(400, "HR configuration does not accept query parameters");
  const access = await resolveRequestPermissions(req);
  const constraints = await hrConstraintReadiness();
  const settings = await Settings.findOne(hrFilter(req.hrActor, { status: "approved", effectiveFrom: { $lte: companyAttendanceDate(new Date(), req.hrConfiguration.timezone) } })).select("configurationVersion configuration").sort({ effectiveFrom: -1 }).maxTimeMS(5000).lean();
  const readiness = settings?.configurationVersion === 2 ? payrollConfigurationReadiness(settings.configuration) : { ready: false, missing: settings ? ["version2Review"] : [...PAYROLL_CONFIGURATION_REQUIREMENTS], invalid: [] };
  res.json({ success: true, data: {
    configuration: { displayName: req.hrConfiguration.displayName, currency: req.hrConfiguration.currency, timezone: req.hrConfiguration.timezone },
    modules: Object.fromEntries(HR_MODULE_DEFINITIONS.map(module => [module.key, { implemented: ["attendance", "compensation", "payrollSettings", "advances", "payrollAdjustments", "payroll"].includes(module.key), authorized: module.actions.some(action => access.effectivePermissions[`page.${module.key}.${action}`] === true) }])),
    capabilities: { foundation: true, databaseConstraintsReady: constraints.ready, financialWritesEnabled: false, operationStatus: true },
    payrollConfiguration: { available: true, ready: readiness.ready, contractVersion: PAYROLL_CONFIGURATION_VERSION,
      missing: [...readiness.missing, ...readiness.invalid] },
  } });
}));
router.get("/operations/:namespace/:key", asyncHandler(async (req, res) => {
  if (Object.keys(req.query).length) throw new ApiError(400, "HR operation status does not accept query parameters");
  res.json({ success: true, data: await readHrOperation(req.hrActor, req.params.namespace, req.params.key) });
}));
export default router;
