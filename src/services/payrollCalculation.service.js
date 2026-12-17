import { createHash } from "node:crypto";
import mongoose from "mongoose";
import "../models/employeeModels.js";
import { hrFilter, assertHrActor } from "./hrAccess.service.js";
import { advanceFacts } from "./advanceBalances.service.js";
import { validateAdjustmentEligibility } from "./adjustmentEligibility.service.js";
import { attendanceDates, companyAttendanceDate } from "../../shared/attendanceCalculations.mjs";
import { isScheduledDay } from "../../shared/salaryCalculation.mjs";
import { calculatePayroll, canonicalPayrollJson, PAYROLL_ENGINE_VERSION } from "../../shared/payrollCalculation.mjs";
import { payrollAmounts } from "../../shared/payrollMoney.mjs";
import { employeeWriteContext } from "./employeeWriteContext.js";
import ApiError from "../utils/ApiError.js";

export const validPayrollPeriod = period => typeof period === "string" && /^(20|21)\d{2}-(0[1-9]|1[0-2])$/.test(period);
const fail = (status, message) => { throw new ApiError(status, message); };
const plain = value => JSON.parse(JSON.stringify(value));
export const payrollSourceHash = inputs => createHash("sha256").update(canonicalPayrollJson(inputs)).digest("hex");
export async function collectPayrollInputs(scope, employeeId, period, session, { excludePayrollId = null, timezone = "Asia/Kolkata", asOfDate = null } = {}) {
  assertHrActor(scope);
  if (!validPayrollPeriod(period) || !mongoose.isObjectIdOrHexString(employeeId)) fail(400, "Choose an employee and valid payroll month");
  const first = `${period}-01`, end = new Date(`${first}T00:00:00Z`); end.setUTCMonth(end.getUTCMonth() + 1, 0); const last = end.toISOString().slice(0, 10);
  const employee = await mongoose.model("Employee").findOne(hrFilter(scope, { _id: employeeId })).select("employeeCode fullName role department joiningDate leavingDate employmentType").session(session).maxTimeMS(5000).lean();
  if (!employee) fail(404, "Employee not found");
  const settings = await mongoose.model("EmployeePayrollSettings").findOne(hrFilter(scope, { status: "approved", effectiveFrom: { $lte: first } })).select("status revision effectiveFrom configuration configurationVersion").sort({ effectiveFrom: -1 }).session(session).maxTimeMS(5000).lean();
  timezone = settings?.configuration.timezone || timezone;
  const scoped = extra => hrFilter(scope, { employeeId: employee._id, ...extra }), salaryProjection = "contractVersion revision effectiveFrom status paymentCycle paymentDue overtimeEligible applicableStatutoryCodes components";
  // MongoDB sessions do not support parallel operations in a transaction.
  const prior = await mongoose.model("EmployeeSalaryStructure").findOne(scoped({ status: "approved", effectiveFrom: { $lte: first } })).select(salaryProjection).sort({ effectiveFrom: -1 }).session(session).maxTimeMS(5000).lean();
  const within = await mongoose.model("EmployeeSalaryStructure").find(scoped({ status: "approved", effectiveFrom: { $gt: first, $lte: last } })).select(salaryProjection).sort({ effectiveFrom: 1 }).limit(32).session(session).maxTimeMS(5000).lean();
  const attendance = await mongoose.model("EmployeeAttendance").find(scoped({ localDate: { $gte: employee.joiningDate > first ? employee.joiningDate : first, $lte: employee.leavingDate && employee.leavingDate < last ? employee.leavingDate : last } })).select("localDate status approvalStatus intervals workedMinutes overtimeMinutes leaveType version").sort({ localDate: 1 }).limit(32).session(session).maxTimeMS(5000).lean();
  const adjustments = await mongoose.model("EmployeeAdjustment").find(scoped({ approvalStatus: "approved", payrollPeriod: period })).select("employeeId contractVersion adjustmentType kind code amountPaise payrollPeriod adjustmentDate entryType reversesAdjustmentId reason evidenceReference policyReference deductionAuthorization incidentOn approvalStatus approvalReference version").sort({ _id: 1 }).limit(101).session(session).maxTimeMS(5000).lean();
  const advances = await mongoose.model("EmployeeAdvance").find(scoped({ approvalStatus: "approved" })).select("contractVersion approvalStatus approvedAmountPaise recoveryStartsOn recoveryType recoveryStartPeriod recoveryConsent scheduledRecoveryPaise recoveryPriority version").sort({ _id: 1 }).limit(501).session(session).maxTimeMS(5000).lean();
  const facts = await advanceFacts(scope, advances.map(row => row._id), { session, period, excludePayrollId, timezone });
  const externalStatutory = await mongoose.model("EmployeeStatutoryAssessment").aggregate([{ $match: scoped({ status: "approved", payrollPeriod: period }) }, { $sort: { code: 1, revision: -1 } }, { $group: { _id: "$code", assessment: { $first: "$$ROOT" } } }, { $replaceRoot: { newRoot: "$assessment" } }, { $project: { employeeId: 1, payrollPeriod: 1, code: 1, revision: 1, status: 1, ruleVersionReference: 1, amountPaise: 1, approvalReference: 1 } }, { $sort: { code: 1 } }]).session(session).option({ maxTimeMS: 5000 });
  const date = asOfDate || companyAttendanceDate(new Date(), timezone), sourceBlockers = [];
  if (within.length > 31 || attendance.length > 31 || adjustments.length > 100 || advances.length > 500) sourceBlockers.push("Source history exceeds the bounded payroll calculation limit; review before processing.");
  for (const row of adjustments) {
    row.eligibilityErrors = [];
    try { await validateAdjustmentEligibility(row, scope, session, settings?.configuration, timezone, date); }
    catch (error) { if (error instanceof ApiError && error.statusCode < 500) row.eligibilityErrors.push(error.message); else throw error; }
  }
  for (const row of advances) {
    row.facts = facts.get(String(row._id));
    if (row.contractVersion !== 2 && row.facts.remainingAmountPaise > 0 && row.recoveryStartsOn && row.recoveryStartsOn <= last) sourceBlockers.push("Legacy advance recovery terms require explicit review before automatic payroll recovery.");
  }
  return plain({ period, asOfDate: date, employee, settings, structures: [...(prior ? [prior] : []), ...within], attendance, adjustments, advances, externalStatutory, sourceBlockers });
}
export async function calculateEmployeePayroll(scope, employeeId, period, session, options = {}) {
  const inputs = await collectPayrollInputs(scope, employeeId, period, session, options), result = calculatePayroll(inputs);
  return { inputs, result, sourceHash: payrollSourceHash(inputs) };
}
function attendanceSnapshot(inputs, result) {
  const first = `${inputs.period}-01`, end = new Date(`${first}T00:00:00Z`); end.setUTCMonth(end.getUTCMonth() + 1, 0);
  const dates = attendanceDates(first, end.toISOString().slice(0, 10)), config = inputs.settings?.configuration;
  const recordMap = new Map(inputs.attendance.map(row => [row.localDate, row])), calculated = new Map((result.salary.attendanceDays || []).map(row => [row.localDate, row]));
  const totals = { calendarDays: dates.length, eligibleDays: 0, presentDays: 0, absentDays: 0, halfDays: 0, paidLeaveDays: 0, unpaidLeaveDays: 0, weeklyOffDays: 0, holidayDays: 0, notMarkedDays: 0, pendingDays: 0, payableUnitsBps: 0, workedMinutes: 0, overtimeMinutes: 0, days: [] };
  const counts = { present: "presentDays", absent: "absentDays", half_day: "halfDays", paid_leave: "paidLeaveDays", unpaid_leave: "unpaidLeaveDays", weekly_off: "weeklyOffDays", holiday: "holidayDays", not_marked: "notMarkedDays" };
  for (const localDate of dates) {
    if (localDate < inputs.employee.joiningDate || inputs.employee.leavingDate && localDate > inputs.employee.leavingDate) continue;
    const row = recordMap.get(localDate), auto = !row && config?.policyVersion === 2 && !isScheduledDay(localDate, config), status = row?.approvalStatus === "rejected" ? "not_marked" : row?.status || (auto ? config.holidayCalendar.some(day => day.date === localDate) ? "holiday" : "weekly_off" : "not_marked");
    const payableUnitsBps = calculated.get(localDate)?.payableUnitsBps || 0;
    totals.eligibleDays++; totals[counts[status]]++; totals.payableUnitsBps += payableUnitsBps;
    if (row && row.approvalStatus !== "approved" && status !== "not_marked") totals.pendingDays++;
    if (row?.approvalStatus === "approved") { totals.workedMinutes += row.workedMinutes; totals.overtimeMinutes += row.overtimeMinutes; }
    totals.days.push({ localDate, status, payableUnitsBps, source: row ? "attendance" : auto ? "calendar" : "missing", ...(row && { attendanceId: row._id, version: row.version }) });
  }
  return totals;
}
export function payrollSnapshotFields(calculation) {
  const { inputs, result, sourceHash } = calculation, e = inputs.employee;
  return {
    employeeSnapshot: Object.fromEntries(["employeeCode", "fullName", "role", "department", "joiningDate", "leavingDate", "employmentType"].filter(key => e[key] != null).map(key => [key, e[key]])),
    ...(inputs.settings && { settingsId: inputs.settings._id, settingsRevision: inputs.settings.revision, configurationSnapshot: inputs.settings.configuration, timezone: inputs.settings.configuration.timezone }),
    dueDate: result.salary.dueDate || `${inputs.period}-01`, calculationVersion: PAYROLL_ENGINE_VERSION, roundingRule: "configured_segment_component",
    calculationState: result.state, calculationSourceReady: result.sourceReady, calculationInputs: inputs, sourceHash, calculationErrors: result.blockers,
    salaryComponents: result.salaryComponents, adjustments: result.adjustments, recoveries: result.recoveries, statutoryLines: result.statutoryLines, attendanceSnapshot: attendanceSnapshot(inputs, result),
  };
}
export function applyCalculatedPayroll(document, calculation, context) {
  const fields = payrollSnapshotFields(calculation);
  Object.assign(document, fields, { calculatedAt: new Date(), calculationInvalidation: undefined, updatedBy: context.scope.userId });
  if (document.workflowVersion === 1) Object.assign(document, { reviewState: "draft", submittedBy: undefined, submittedAt: undefined, submittedSourceHash: undefined });
  (context.payrollCalculationProofs ||= new Map()).set(String(document._id), calculation.sourceHash);
  return document;
}
const comparable = document => {
  const row = document.toObject ? document.toObject({ virtuals: false }) : document;
  const keys = ["employeeSnapshot", "settingsId", "settingsRevision", "configurationSnapshot", "timezone", "dueDate", "calculationVersion", "roundingRule", "calculationState", "calculationSourceReady", "sourceHash", "calculationErrors", "salaryComponents", "adjustments", "recoveries", "statutoryLines", "attendanceSnapshot"];
  return plain(Object.fromEntries(keys.map(key => [key, row[key]])));
};
export function verifyFrozenPayroll(document) {
  const inputs = document.calculationInputs;
  // Hash the original evidence, including any historical metadata, unchanged.
  // The shared dataset identifies payroll by employee and period only.
  if (!inputs || inputs.period !== document.payrollPeriod || String(inputs.employee?._id) !== String(document.employeeId) || payrollSourceHash(inputs) !== document.sourceHash) fail(409, "Payroll calculation source snapshot requires review");
  const result = calculatePayroll(inputs), expected = payrollSnapshotFields({ inputs, result, sourceHash: document.sourceHash });
  if (canonicalPayrollJson(comparable(document)) !== canonicalPayrollJson(comparable(expected))) fail(409, "Payroll amounts or evidence differ from the authoritative calculation");
  return result;
}
export async function validateEnginePayrollWrite(document, previous, context) {
  const result = verifyFrozenPayroll(document);
  if (["approved", "posted"].includes(document.status) && (!result.ready || document.calculationInvalidation)) fail(409, "Recalculate and review payroll before approval or posting");
  if (previous?.status === "approved" || previous?.status === "posted") return result;
  if (document.status === "approved" || context.payrollCalculationProofs?.get(String(document._id)) !== document.sourceHash) {
    const fresh = await calculateEmployeePayroll(context.scope, document.employeeId, document.payrollPeriod, context.session, { excludePayrollId: document._id, timezone: context.timezone });
    if (fresh.sourceHash !== document.sourceHash) fail(409, "Payroll sources changed; use the current backend calculation");
  }
  return result;
}
export async function saveCalculatedDraft(document, scope, session, timezone) {
  const context = employeeWriteContext(session), calculation = await calculateEmployeePayroll(scope, document.employeeId, document.payrollPeriod, session, { excludePayrollId: document._id, timezone });
  if (!calculation.inputs.settings) fail(409, "Approve company payroll settings before saving a draft; the read-only preview explains missing sources");
  applyCalculatedPayroll(document, calculation, context); await document.save({ session }); return calculation;
}
// Source writes mark durable draft invalidation in the same transaction. A
// bounded immediate refresh handles ordinary edits; all remaining draft reads
// evaluate current sources automatically, without a company-wide write fanout.
export async function markPayrollSourcesChanged(document, session) {
  const name = document.constructor.modelName;
  if (!["Employee", "EmployeeAttendance", "EmployeeSalaryStructure", "EmployeePayrollSettings", "EmployeeAdvance", "EmployeeAdjustment", "EmployeePayment", "EmployeeStatutoryAssessment", "EmployeePayroll"].includes(name) || name === "EmployeePayroll" && document.status === "draft") return;
  if (name === "EmployeePayment" && document.kind === "salary") return;
  const context = employeeWriteContext(session);
  if (context.refreshingPayrollDrafts) return;
  if (["EmployeePayrollSettings", "EmployeeSalaryStructure"].includes(name) && document.status !== "approved") return;
  const filter = { calculationVersion: PAYROLL_ENGINE_VERSION, status: "draft", ...(name !== "EmployeePayrollSettings" && { employeeId: name === "Employee" ? document._id : document.employeeId }), ...(name === "EmployeeAttendance" && { payrollPeriod: document.localDate.slice(0, 7) }), ...(["EmployeeAdjustment", "EmployeeStatutoryAssessment"].includes(name) && { payrollPeriod: document.payrollPeriod }), ...(["EmployeePayrollSettings", "EmployeeSalaryStructure"].includes(name) && { payrollPeriod: { $gte: document.effectiveFrom.slice(0, 7) } }), ...(name === "EmployeePayroll" && { _id: { $ne: document._id } }) };
  const key = canonicalPayrollJson(plain(filter));
  if ((context.payrollDirtyScopes ||= new Set()).has(key)) return;
  context.payrollDirtyScopes.add(key);
  const Model = mongoose.model("EmployeePayroll"), scoped = hrFilter(context.scope, filter), at = new Date();
  const dirty = await Model.find(scoped).select("_id version").limit(21).session(session).lean();
  if (!dirty.length) return;
  if (dirty.some(row => !Number.isSafeInteger(row.version) || row.version >= Number.MAX_SAFE_INTEGER - 1)) fail(409, "Draft payroll version requires review");
  await Model.collection.updateMany(scoped, { $set: { calculationInvalidation: { reason: "source_changed", at, operationId: context.operationId }, updatedAt: at, updatedBy: new mongoose.Types.ObjectId(context.scope.userId) }, $inc: { version: 1 } }, { session });
  const queue = context.payrollDraftRefresh ||= new Set(); for (const row of dirty) if (queue.size < 20) queue.add(String(row._id));
}
export async function refreshChangedPayrollDrafts(context) {
  if (!context.payrollDraftRefresh?.size) return;
  context.refreshingPayrollDrafts = true;
  try {
    const drafts = await mongoose.model("EmployeePayroll").find(hrFilter(context.scope, { _id: { $in: [...context.payrollDraftRefresh] }, status: "draft", calculationVersion: PAYROLL_ENGINE_VERSION })).select("+calculationInputs").sort({ payrollPeriod: 1 }).session(context.session);
    for (const draft of drafts) {
      const previousVersion = draft.version;
      await saveCalculatedDraft(draft, context.scope, context.session, context.timezone);
      await mongoose.model("EmployeeAuditLog").create([{ actor: context.scope.userId, action: "payroll.autoRecalculate", entityType: "EmployeePayroll", entityId: draft._id, operationId: context.operationId, previousVersion, nextVersion: draft.version, changedFields: ["payroll"] }], { session: context.session });
    }
  } finally { context.refreshingPayrollDrafts = false; }
}
// Slips and reports consume this same result; no downstream formula or copied
// prior-month dues. Payment settlement is added from the immutable cash ledger.
export function frozenPayrollCalculation(document) {
  if (document.calculationVersion !== PAYROLL_ENGINE_VERSION) return { legacySnapshot: true, totals: payrollAmounts(document), ready: !document.calculationInvalidation, state: document.calculationInvalidation ? "review_required" : "legacy", breakdown: [] };
  return verifyFrozenPayroll(document);
}
