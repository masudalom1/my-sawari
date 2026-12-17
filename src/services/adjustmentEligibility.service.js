import mongoose from "mongoose";
import { hrFilter } from "./hrAccess.service.js";
import { companyAttendanceDate } from "../../shared/attendanceCalculations.mjs";
import { adjustmentEffect, assertAdjustmentDeduction, assertAdjustmentPayrollLimits } from "../../shared/employeeAdjustments.mjs";
import ApiError from "../utils/ApiError.js";

const fail = message => { throw new ApiError(409, message); };
export async function adjustmentSettings(scope, period, session) {
  return mongoose.model("EmployeePayrollSettings").findOne(hrFilter(scope, { status: "approved", effectiveFrom: { $lte: `${period}-01` } })).sort({ effectiveFrom: -1 }).session(session);
}
export async function validateAdjustmentEligibility(row, scope, session, configuration = null, timezone = "Asia/Kolkata", asOfDate = null) {
  if (row.contractVersion !== 2) fail("Legacy adjustments require an explicit review under the current contract");
  const settings = configuration ? null : await adjustmentSettings(scope, row.payrollPeriod, session), config = configuration || settings?.configuration;
  const policy = adjustmentEffect(row) < 0 ? config?.lawfulDeductionApproval : config?.incentiveApproval;
  if (!policy?.required || policy.policyReference !== row.policyReference) fail("Adjustment must reference the effective approved company policy");
  try { assertAdjustmentDeduction(row, config); } catch (error) { fail(error.message); }
  if (row.entryType === "reversal") {
    const original = await mongoose.model("EmployeeAdjustment").findOne(hrFilter(scope, { _id: row.reversesAdjustmentId, employeeId: row.employeeId })).session(session);
    if (!original || original.contractVersion !== 2 || original.entryType !== "standard" || original.approvalStatus !== "approved" || original.kind !== row.kind || original.adjustmentType !== row.adjustmentType || original.amountPaise !== row.amountPaise || row.payrollPeriod <= original.payrollPeriod) fail("A reversal must fully offset one original adjustment in a later payroll period");
    const posted = await mongoose.model("EmployeePayroll").exists(hrFilter(scope, { employeeId: row.employeeId, status: "posted", "adjustments.adjustmentId": original._id })).session(session);
    if (!posted) fail("Only an adjustment applied to posted payroll can be reversed; withdraw an unused approval instead");
    if (await mongoose.model("EmployeeAdjustment").exists(hrFilter(scope, { _id: { $ne: row._id }, reversesAdjustmentId: original._id, approvalStatus: "approved" })).session(session)) fail("This adjustment already has an approved reversal");
  }
  if (row.kind === "penalty" && adjustmentEffect(row) < 0) {
    const employee = await mongoose.model("Employee").findOne(hrFilter(scope, { _id: row.employeeId })).select("+dateOfBirth").session(session);
    const adultOn = employee?.dateOfBirth && `${Number(employee.dateOfBirth.slice(0, 4)) + 15}${employee.dateOfBirth.slice(4)}`;
    const expires = new Date(`${row.incidentOn}T00:00:00Z`); expires.setUTCDate(expires.getUTCDate() + 90);
    const today = asOfDate || companyAttendanceDate(new Date(), timezone);
    if (!adultOn || row.incidentOn < adultOn || row.incidentOn < employee.joiningDate || row.incidentOn > row.adjustmentDate || today > expires.toISOString().slice(0, 10) || row.payrollPeriod > expires.toISOString().slice(0, 7)) fail("Fine eligibility requires a verified age of at least 15, an employment incident and recovery within 90 days");
  }
  if (row.adjustmentType === "overtime" && row.entryType !== "reversal") {
    const salary = await mongoose.model("EmployeeSalaryStructure").findOne(hrFilter(scope, { employeeId: row.employeeId, status: "approved", effectiveFrom: { $lte: row.adjustmentDate } })).sort({ effectiveFrom: -1 }).session(session);
    if (salary?.overtimeEligible !== true) fail("Overtime requires an effective approved salary structure with overtime eligibility");
  }
}
export async function eligiblePayrollAdjustments(payroll, scope, session, timezone) {
  const rows = await mongoose.model("EmployeeAdjustment").find(hrFilter(scope, { employeeId: payroll.employeeId, payrollPeriod: payroll.payrollPeriod, approvalStatus: "approved" })).limit(101).session(session);
  if (rows.length > 100) fail("Review this employee's adjustments before payroll calculation");
  for (const row of rows) {
    await validateAdjustmentEligibility(row, scope, session, payroll.configurationSnapshot, timezone);
    if (await mongoose.model("EmployeePayroll").exists(hrFilter(scope, { _id: { $ne: payroll._id }, status: { $in: ["approved", "posted"] }, "adjustments.adjustmentId": row._id })).session(session)) fail("Adjustment is already reserved or applied to another payroll");
  }
  try { assertAdjustmentPayrollLimits(payroll, rows); } catch (error) { fail(error.message); }
  return rows;
}
